import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import * as net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeCommand } from "./runtime-command.ts";
import { errorMessage, type RuntimeBrokerManifest } from "./protocol.ts";
import {
  RUNTIME_BROKER_MANIFEST_FILENAME,
  RUNTIME_BROKER_PROTOCOL_VERSION,
  RUNTIME_BROKER_VERSION,
  resolveRuntimeBrokerSocketPath,
  type RuntimeBrokerEvent,
  type RuntimeBrokerProcessInfo,
} from "./runtime-broker-server.ts";

const RPC_TIMEOUT_MS = 10_000;
const SPAWN_READY_TIMEOUT_MS = 6_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function readBrokerManifest(dataDir: string): RuntimeBrokerManifest | null {
  const path = join(dataDir, RUNTIME_BROKER_MANIFEST_FILENAME);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RuntimeBrokerManifest>;
    if (
      typeof raw.pid === "number"
      && typeof raw.socketPath === "string"
      && typeof raw.token === "string"
      && typeof raw.mcpProxyPort === "number"
      && typeof raw.protocolVersion === "number"
    ) {
      return raw as RuntimeBrokerManifest;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveBrokerEntrypointSource(): { path: string; isTypeScript: boolean } | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates: Array<{ path: string; isTypeScript: boolean }> = [
    { path: join(here, "runtime-broker.mjs"), isTypeScript: false },
    { path: join(here, "runtime-broker-entry.ts"), isTypeScript: true },
    { path: join(process.cwd(), "src-tauri", "runtime-dist", "runtime-broker.mjs"), isTypeScript: false },
    { path: join(process.cwd(), "packages", "agent", "runtime-broker-entry.ts"), isTypeScript: true },
  ];
  for (const cand of candidates) {
    if (existsSync(cand.path)) return cand;
  }
  return null;
}

export function isBundledKeylineNodeExecutable(execPath: string): boolean {
  const leaf = execPath.trim().split(/[\\/]/).pop() ?? "";
  return /^keyline-node(?:\.exe)?$/i.test(leaf);
}

function stageBrokerArtifacts(dataDir: string): { nodePath: string; scriptPath: string; isTypeScript: boolean } {
  const src = resolveBrokerEntrypointSource();
  if (!src) {
    throw new Error("找不到 Runtime Broker 入口脚本。");
  }
  if (src.isTypeScript) {
    // Dev / unit test direct TypeScript execution: run directly without copying TS graph.
    return { nodePath: process.execPath, scriptPath: src.path, isTypeScript: true };
  }

  // Production / staged runtime: copy broker script (and clone keyline-node if applicable) into
  // `<dataDir>/runtime-broker/` so `prune_old_runtime_dirs` can never delete files backing a live broker.
  const brokerDir = join(dataDir, "runtime-broker");
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  const destScript = join(brokerDir, "runtime-broker.mjs");
  const tmpScript = `${destScript}.tmp.${process.pid}.${randomUUID().slice(0, 6)}`;
  copyFileSync(src.path, tmpScript);
  try { chmodSync(tmpScript, 0o600); } catch { /* ignore */ }
  renameSync(tmpScript, destScript);

  let nodePath = process.execPath;
  if (isBundledKeylineNodeExecutable(process.execPath)) {
    const destName = process.platform === "win32" ? "keyline-node.exe" : "keyline-node";
    const destNode = join(brokerDir, destName);
    const srcStat = statSync(process.execPath);
    const needCopy = !existsSync(destNode) || statSync(destNode).size !== srcStat.size;
    if (needCopy) {
      const tmpNode = `${destNode}.tmp.${process.pid}.${randomUUID().slice(0, 6)}`;
      let copied = false;
      if (process.platform === "darwin") {
        const res = spawnSync("/bin/cp", ["-c", process.execPath, tmpNode], { stdio: "ignore" });
        copied = res.status === 0;
      }
      if (!copied) {
        copyFileSync(process.execPath, tmpNode);
      }
      try { chmodSync(tmpNode, 0o755); } catch { /* ignore */ }
      try {
        renameSync(tmpNode, destNode);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        try { rmSync(tmpNode, { force: true }); } catch { /* ignore */ }
        if (!(process.platform === "win32" && existsSync(destNode) && (code === "EPERM" || code === "EBUSY" || code === "EACCES"))) {
          throw err;
        }
      }
    }
    nodePath = destNode;
  }
  return { nodePath, scriptPath: destScript, isTypeScript: false };
}

export interface BrokerProcessListeners {
  onStdoutLine?: (line: string, seq: number) => void;
  onStderrLine?: (line: string, seq: number) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null, seq: number) => void;
  onError?: (error: string, seq: number) => void;
}

/**
 * Handle to a child process hosted inside `RuntimeBrokerServer`.
 * Tracks `lastSeq` automatically and supports clean detachment (for zero-loss planned restarts)
 * vs killing (for user stop / timeout / fatal error).
 */
export class BrokerProcessHandle {
  readonly procId: string;
  readonly pid?: number;
  private readonly client: RuntimeBrokerClient;
  private listeners: BrokerProcessListeners = {};
  private listenersBound = false;
  private earlyEvents: RuntimeBrokerEvent[] = [];
  private lastSeq: number;
  private alive: boolean;
  private detached = false;
  private exited = false;

  constructor(
    client: RuntimeBrokerClient,
    info: RuntimeBrokerProcessInfo,
    initialSeq = 0,
    forReattach = false,
  ) {
    this.client = client;
    this.procId = info.procId;
    this.pid = info.pid;
    this.alive = forReattach ? true : info.alive;
    this.exited = forReattach ? false : !info.alive;
    this.lastSeq = initialSeq;
  }

  isAlive(): boolean {
    return this.alive && !this.exited;
  }

  isDetached(): boolean {
    return this.detached;
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  setListeners(listeners: BrokerProcessListeners): void {
    this.listeners = listeners;
    const hasAny = Boolean(
      listeners.onStdoutLine
      || listeners.onStderrLine
      || listeners.onExit
      || listeners.onError,
    );
    if (hasAny) {
      this.listenersBound = true;
      if (this.earlyEvents.length > 0) {
        const queued = this.earlyEvents;
        this.earlyEvents = [];
        for (const ev of queued) {
          this.dispatchEvent(ev);
        }
      }
    }
  }

  /** Called internally by `RuntimeBrokerClient` when a live or replayed event arrives. */
  dispatchEvent(ev: RuntimeBrokerEvent): void {
    if (this.detached) return;
    if (ev.seq <= this.lastSeq) return;
    if (!this.listenersBound) {
      if (!this.earlyEvents.some((queued) => queued.seq === ev.seq)) {
        this.earlyEvents.push(ev);
      }
      return;
    }
    this.lastSeq = ev.seq;
    switch (ev.kind) {
      case "stdout":
        if (typeof ev.line === "string") {
          this.listeners.onStdoutLine?.(ev.line, ev.seq);
        }
        break;
      case "stderr":
        if (typeof ev.line === "string") {
          this.listeners.onStderrLine?.(ev.line, ev.seq);
        }
        break;
      case "error":
        this.alive = false;
        this.exited = true;
        this.listeners.onError?.(ev.error ?? "托管进程执行异常。", ev.seq);
        break;
      case "exit":
        this.alive = false;
        this.exited = true;
        this.listeners.onExit?.(ev.code ?? null, ev.signal ?? null, ev.seq);
        break;
    }
  }

  write(data: string, end = false): void {
    if (this.detached || this.exited) return;
    void this.client.call("proc.write", { procId: this.procId, data, ...(end ? { end: true } : {}) }).catch(() => {});
  }

  writeLine(line: string): void {
    this.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  endStdin(): void {
    if (this.detached || this.exited) return;
    void this.client.call("proc.end_stdin", { procId: this.procId }).catch(() => {});
  }

  kill(): void {
    if (this.detached) return;
    this.alive = false;
    void this.client.call("proc.kill", { procId: this.procId }).catch(() => {});
  }

  /** Detach locally without terminating the remote child process (used during planned restart). */
  detachForRestart(): number {
    this.detached = true;
    this.client.unregisterHandle(this.procId, this);
    return this.lastSeq;
  }

  release(): void {
    this.client.unregisterHandle(this.procId, this);
    if (!this.detached && this.exited) {
      void this.client.call("proc.release", { procId: this.procId }).catch(() => {});
    }
  }
}

export interface RuntimeBrokerClientOptions {
  dataDir: string;
  socketPath?: string;
  idleOrphanExitMs?: number;
  mcpReconnectGraceMs?: number;
  onDisconnected?: () => void;
}

export class RuntimeBrokerClient {
  private readonly options: RuntimeBrokerClientOptions;
  private socket: net.Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private connected = false;
  private mcpProxyPort = 0;
  private brokerPid = 0;
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly handles = new Map<string, BrokerProcessHandle>();
  private readonly attachingBuffers = new Map<string, RuntimeBrokerEvent[]>();
  private connectPromise: Promise<boolean> | null = null;
  private closed = false;

  constructor(options: RuntimeBrokerClientOptions) {
    this.options = options;
  }

  isConnected(): boolean {
    return this.connected && Boolean(this.socket && !this.socket.destroyed);
  }

  getMcpProxyUrl(): string | null {
    if (!this.isConnected() || !this.mcpProxyPort) return null;
    return `http://127.0.0.1:${this.mcpProxyPort}/mcp`;
  }

  getBrokerPid(): number {
    return this.brokerPid;
  }

  unregisterHandle(procId: string, handle: BrokerProcessHandle): void {
    if (this.handles.get(procId) === handle) {
      this.handles.delete(procId);
    }
  }

  /** Connects to an already-running compatible broker, or spawns a new detached broker daemon. */
  async ensureConnected(): Promise<boolean> {
    if (this.closed) return false;
    if (this.isConnected()) return true;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.connectOrSpawnInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  /** Connects ONLY if a compatible broker is already running (used on boot before spawning). */
  async connectExistingOnly(): Promise<boolean> {
    if (this.closed) return false;
    if (this.isConnected()) return true;
    const manifest = readBrokerManifest(this.options.dataDir);
    if (!manifest || manifest.protocolVersion !== RUNTIME_BROKER_PROTOCOL_VERSION || !isProcessAlive(manifest.pid)) {
      return false;
    }
    return this.tryConnectManifest(manifest);
  }

  private async connectOrSpawnInternal(): Promise<boolean> {
    const existing = readBrokerManifest(this.options.dataDir);
    if (
      existing
      && existing.protocolVersion === RUNTIME_BROKER_PROTOCOL_VERSION
      && isProcessAlive(existing.pid)
    ) {
      if (await this.tryConnectManifest(existing)) {
        return true;
      }
    }

    // Spawn a fresh detached Runtime Broker process.
    let staged: { nodePath: string; scriptPath: string; isTypeScript: boolean };
    try {
      staged = stageBrokerArtifacts(this.options.dataDir);
    } catch {
      return false;
    }

    const socketPath = this.options.socketPath ?? resolveRuntimeBrokerSocketPath(this.options.dataDir);
    const major = Number(process.versions.node.split(".")[0] || "22");
    const nodeArgs: string[] = [];
    if (staged.isTypeScript && major < 24) {
      nodeArgs.push("--experimental-transform-types");
    }
    nodeArgs.push(
      staged.scriptPath,
      "--data-dir",
      this.options.dataDir,
      "--socket",
      socketPath,
      "--broker-version",
      RUNTIME_BROKER_VERSION,
    );
    if (this.options.idleOrphanExitMs) {
      nodeArgs.push("--idle-exit-ms", String(this.options.idleOrphanExitMs));
    }
    if (this.options.mcpReconnectGraceMs) {
      nodeArgs.push("--mcp-grace-ms", String(this.options.mcpReconnectGraceMs));
    }

    mkdirSync(this.options.dataDir, { recursive: true, mode: 0o700 });
    let logFd: number | undefined;
    try {
      logFd = openSync(join(this.options.dataDir, "runtime-broker.log"), "a", 0o600);
    } catch {
      logFd = undefined;
    }

    let childPid = 0;
    try {
      const child = spawn(staged.nodePath, nodeArgs, {
        cwd: this.options.dataDir,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "ignore", logFd ?? "ignore"],
      });
      childPid = child.pid ?? 0;
      child.unref();
    } catch {
      if (logFd !== undefined) {
        try { closeSync(logFd); } catch { /* ignore */ }
      }
      return false;
    }
    if (logFd !== undefined) {
      try { closeSync(logFd); } catch { /* ignore */ }
    }
    if (!childPid) return false;

    const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
    while (Date.now() < deadline && !this.closed) {
      const manifest = readBrokerManifest(this.options.dataDir);
      if (
        manifest
        && manifest.pid === childPid
        && manifest.protocolVersion === RUNTIME_BROKER_PROTOCOL_VERSION
      ) {
        if (await this.tryConnectManifest(manifest)) {
          return true;
        }
      }
      if (!isProcessAlive(childPid)) return false;
      await new Promise((r) => setTimeout(r, 35));
    }
    return false;
  }

  private tryConnectManifest(manifest: RuntimeBrokerManifest): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const sock = net.createConnection(manifest.socketPath);
      sock.setNoDelay(true);
      let settled = false;
      let buf: Buffer = Buffer.alloc(0);

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          try { sock.destroy(); } catch { /* ignore */ }
        }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), 3_000);
      timer.unref?.();

      sock.once("error", () => finish(false));
      sock.once("close", () => finish(false));
      sock.once("connect", () => {
        sock.write(JSON.stringify({ type: "hello", token: manifest.token }) + "\n");
      });

      const onHandshakeData = (chunk: Buffer) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        const rest = buf.subarray(nl + 1);
        sock.off("data", onHandshakeData);
        try {
          const welcome = JSON.parse(line) as Record<string, unknown>;
          if (welcome.type !== "welcome" || typeof welcome.mcpProxyPort !== "number") {
            finish(false);
            return;
          }
          this.attachLiveSocket(sock, manifest.pid, welcome.mcpProxyPort, rest);
          finish(true);
        } catch {
          finish(false);
        }
      };
      sock.on("data", onHandshakeData);
    });
  }

  private attachLiveSocket(sock: net.Socket, pid: number, mcpProxyPort: number, initialBuf: Buffer): void {
    this.socket = sock;
    this.brokerPid = pid;
    this.mcpProxyPort = mcpProxyPort;
    this.connected = true;
    this.buffer = initialBuf;

    sock.on("data", (chunk: Buffer) => {
      this.onSocketData(chunk);
    });
    sock.on("error", () => {
      this.onSocketClosed(sock);
    });
    sock.on("close", () => {
      this.onSocketClosed(sock);
    });
    if (this.buffer.length > 0) {
      this.drainBuffer();
    }
  }

  private onSocketClosed(sock: net.Socket): void {
    if (this.socket !== sock) return;
    this.socket = null;
    this.connected = false;
    for (const pending of this.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Runtime Broker 连接已断开。"));
    }
    this.pendingRpc.clear();
    this.options.onDisconnected?.();
  }

  private onSocketData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drainBuffer();
  }

  private drainBuffer(): void {
    let nl = this.buffer.indexOf(0x0a);
    while (nl !== -1) {
      const line = this.buffer.subarray(0, nl).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (line) {
        this.onSocketLine(line);
      }
      nl = this.buffer.indexOf(0x0a);
    }
  }

  private onSocketLine(line: string): void {
    let packet: Record<string, unknown>;
    try {
      packet = JSON.parse(line) as Record<string, unknown>;
      if (!packet || typeof packet !== "object") return;
    } catch {
      return;
    }

    if (packet.event === "proc.event" && typeof packet.procId === "string" && packet.payload && typeof packet.payload === "object") {
      const ev = packet.payload as RuntimeBrokerEvent;
      const handle = this.handles.get(packet.procId);
      if (handle) {
        handle.dispatchEvent(ev);
      } else {
        const staging = this.attachingBuffers.get(packet.procId);
        if (staging) staging.push(ev);
      }
      return;
    }

    if (typeof packet.id === "number") {
      const pending = this.pendingRpc.get(packet.id);
      if (!pending) return;
      this.pendingRpc.delete(packet.id);
      clearTimeout(pending.timer);
      if (packet.ok === true) {
        pending.resolve(packet.result);
      } else {
        pending.reject(new Error(errorMessage(packet.error)));
      }
    }
  }

  call<T = unknown>(method: string, args: Record<string, unknown> = {}, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.isConnected() || !this.socket) {
        reject(new Error("Runtime Broker 未连接。"));
        return;
      }
      const id = this.nextRpcId++;
      const timer = setTimeout(() => {
        if (!this.pendingRpc.delete(id)) return;
        reject(new Error(`Runtime Broker RPC 超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });
      try {
        this.socket.write(JSON.stringify({ id, method, args }) + "\n");
      } catch (err) {
        this.pendingRpc.delete(id);
        clearTimeout(timer);
        reject(new Error(errorMessage(err)));
      }
    });
  }

  async registerMcpUpstream(upstreamUrl: string): Promise<string | null> {
    if (!this.isConnected()) return null;
    await this.call("mcp.register_upstream", { url: upstreamUrl });
    return this.getMcpProxyUrl();
  }

  async spawnProcess(params: {
    executable: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    runId?: string;
    procId?: string;
  }): Promise<BrokerProcessHandle> {
    const requestedProcId = params.procId?.trim() || `bproc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const staging: RuntimeBrokerEvent[] = [];
    this.attachingBuffers.set(requestedProcId, staging);
    try {
      const launch = runtimeCommand(params.executable, params.args);
      const info = await this.call<RuntimeBrokerProcessInfo>("proc.spawn", {
        executable: launch.executable,
        args: launch.args,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        cwd: params.cwd,
        env: params.env,
        ...(params.runId ? { runId: params.runId } : {}),
        procId: requestedProcId,
      });
      const handle = new BrokerProcessHandle(this, info, 0, false);
      this.handles.set(info.procId, handle);
      this.attachingBuffers.delete(requestedProcId);
      if (staging.length > 0) {
        // Flush any ultra-fast startup stdout/stderr lines emitted before the spawn RPC reply returned.
        queueMicrotask(() => {
          for (const ev of staging) handle.dispatchEvent(ev);
        });
      }
      return handle;
    } catch (err) {
      this.attachingBuffers.delete(requestedProcId);
      throw err;
    }
  }

  async attachProcess(
    procId: string,
    afterSeq: number,
    listeners: BrokerProcessListeners,
  ): Promise<{ handle: BrokerProcessHandle; info: RuntimeBrokerProcessInfo; replayedEvents: RuntimeBrokerEvent[] }> {
    const staging: RuntimeBrokerEvent[] = [];
    this.attachingBuffers.set(procId, staging);
    try {
      const res = await this.call<{ info: RuntimeBrokerProcessInfo; events: RuntimeBrokerEvent[] }>(
        "proc.attach",
        { procId, afterSeq },
      );
      const handle = new BrokerProcessHandle(this, res.info, afterSeq, true);
      handle.setListeners(listeners);
      this.handles.set(procId, handle);
      this.attachingBuffers.delete(procId);

      // Merge replay + any live events that arrived in the same socket chunk right after the attach reply.
      const mergedBySeq = new Map<number, RuntimeBrokerEvent>();
      for (const ev of res.events ?? []) {
        if (ev.seq > afterSeq) mergedBySeq.set(ev.seq, ev);
      }
      for (const ev of staging) {
        if (ev.seq > afterSeq) mergedBySeq.set(ev.seq, ev);
      }
      const ordered = [...mergedBySeq.values()].sort((a, b) => a.seq - b.seq);
      return {
        handle,
        info: res.info,
        replayedEvents: ordered,
      };
    } catch (err) {
      this.attachingBuffers.delete(procId);
      throw err;
    }
  }

  async inspectProcess(procId: string): Promise<RuntimeBrokerProcessInfo | null> {
    if (!this.isConnected()) return null;
    const res = await this.call<{ info: RuntimeBrokerProcessInfo | null }>("proc.inspect", { procId });
    return res.info ?? null;
  }

  async listProcesses(): Promise<RuntimeBrokerProcessInfo[]> {
    if (!this.isConnected()) return [];
    const res = await this.call<{ processes: RuntimeBrokerProcessInfo[] }>("proc.list");
    return res.processes ?? [];
  }

  async killProcess(procId: string): Promise<void> {
    if (!this.isConnected()) return;
    await this.call("proc.kill", { procId });
  }

  async releaseProcess(procId: string, opts?: { killIfAlive?: boolean }): Promise<void> {
    if (!this.isConnected()) return;
    await this.call("proc.release", { procId, ...(opts?.killIfAlive ? { killIfAlive: true } : {}) });
  }

  /** Signals broker that the engine is doing a planned restart: keep all processes & queue MCP. */
  prepareForRestartSync(): void {
    if (!this.isConnected() || !this.socket) return;
    const id = this.nextRpcId++;
    try {
      this.socket.write(JSON.stringify({ id, method: "engine.prepare_restart", args: {} }) + "\n");
    } catch { /* ignore */ }
  }

  disconnectForRestart(): void {
    this.closed = true;
    this.handles.clear();
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.end(); } catch { /* ignore */ }
    }
    this.socket = null;
    this.connected = false;
  }

  async shutdownAll(): Promise<void> {
    this.closed = true;
    this.handles.clear();
    if (this.isConnected()) {
      try {
        await this.call("broker.shutdown_all", { killProcesses: true }, 2_000);
      } catch { /* ignore */ }
    }
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.destroy(); } catch { /* ignore */ }
    }
    this.socket = null;
    this.connected = false;
  }
}
