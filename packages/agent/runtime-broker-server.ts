import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { errorMessage, type RuntimeBrokerManifest } from "./protocol.ts";

export const RUNTIME_BROKER_MANIFEST_FILENAME = "runtime-broker.json";
export const RUNTIME_BROKER_SOCKET_FILENAME = "runtime-broker.sock";
export const RUNTIME_BROKER_PROTOCOL_VERSION = 1;
export const RUNTIME_BROKER_VERSION = "1.0.0";

const MAX_RPC_LINE_BYTES = 32 * 1024 * 1024;
const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_MCP_RECONNECT_GRACE_MS = 30_000;
const DEFAULT_IDLE_ORPHAN_EXIT_MS = 60_000;
const DEFAULT_EXITED_PROC_RETENTION_MS = 180_000;
const DEFAULT_UNATTACHED_PROC_REAP_MS = 5 * 60 * 1000;
const MAX_BUFFERED_EVENTS_PER_PROC = 8_000;
const MAX_BUFFERED_BYTES_PER_PROC = 16 * 1024 * 1024;

export interface RuntimeBrokerEvent {
  seq: number;
  at: number;
  kind: "stdout" | "stderr" | "exit" | "error";
  line?: string;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
}

export interface RuntimeBrokerProcessInfo {
  procId: string;
  runId?: string;
  pid?: number;
  cwd: string;
  alive: boolean;
  stdinOpen: boolean;
  startedAt: number;
  exitedAt?: number;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  error?: string;
  lastSeq: number;
  droppedEvents: number;
}

export interface RuntimeBrokerServerOptions {
  dataDir: string;
  socketPath?: string;
  brokerVersion?: string;
  mcpReconnectGraceMs?: number;
  idleOrphanExitMs?: number;
  exitedProcRetentionMs?: number;
  unattachedProcReapMs?: number;
  onShutdownComplete?: () => void;
}

interface HostedProcess {
  procId: string;
  runId?: string;
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  stdoutLines: ReadlineInterface;
  stderrLines: ReadlineInterface;
  startedAt: number;
  exitedAt?: number;
  alive: boolean;
  stdinOpen: boolean;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  error?: string;
  nextSeq: number;
  bufferedBytes: number;
  droppedEvents: number;
  events: RuntimeBrokerEvent[];
  attachedClient: BrokerClientConn | null;
  retentionTimer?: ReturnType<typeof setTimeout>;
  unattachedReapTimer?: ReturnType<typeof setTimeout>;
}

interface BrokerClientConn {
  socket: net.Socket;
  authenticated: boolean;
  helloTimer?: ReturnType<typeof setTimeout>;
  buffer: Buffer;
  attachedProcIds: Set<string>;
}

interface QueuedMcpRequest {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
  res: ServerResponse;
  disconnected: AbortController;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function tokensEqual(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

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

function writeFileAtomicPrivate(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function resolveRuntimeBrokerSocketPath(dataDir: string): string {
  const direct = join(dataDir, RUNTIME_BROKER_SOCKET_FILENAME);
  if (Buffer.byteLength(direct, "utf8") <= 96) {
    return direct;
  }
  const shortHash = createHash("sha256").update(dataDir).digest("hex").slice(0, 16);
  const dir = join(tmpdir(), `keyline-broker-${shortHash}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, "b.sock");
}

function killChildProcessGroup(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const signalTarget = (sig: NodeJS.Signals) => {
    if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fallback to direct child signal
      }
    }
    try {
      child.kill(sig);
    } catch { /* ignore */ }
  };
  signalTarget("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      signalTarget("SIGKILL");
    }
  }, 1_500);
  timer.unref?.();
}

/**
 * Lightweight, business-logic-free persistent process & MCP proxy daemon.
 *
 * Keeps external AI runtime child processes (`agy acp`, `codex app-server`, `claude`, CLI)
 * and their local HTTP MCP endpoint alive across full `AgentEngine` daemon restarts:
 * - Buffers stdout/stderr/exit events per process with monotonic `seq` cursors so a newly
 *   booted `AgentEngine` can reattach without missing a single line or expiring approvals.
 * - Exposes a stable localhost MCP proxy port that queues incoming MCP HTTP requests during
 *   the ~1-2s engine swap window and flushes them as soon as the new engine registers upstream.
 */
export class RuntimeBrokerServer {
  private readonly options: RuntimeBrokerServerOptions;
  private readonly socketPath: string;
  private readonly manifestPath: string;
  private readonly token: string;
  private readonly brokerVersion: string;
  private readonly mcpReconnectGraceMs: number;
  private readonly idleOrphanExitMs: number;
  private readonly exitedProcRetentionMs: number;
  private readonly unattachedProcReapMs: number;

  private udsServer: net.Server | null = null;
  private mcpProxyServer: HttpServer | null = null;
  private mcpProxyPort = 0;
  private upstreamMcpUrl: string | null = null;
  private restartGraceActive = false;
  private startedAt = 0;
  private closed = false;
  private shuttingDown = false;

  private activeEngine: BrokerClientConn | null = null;
  private readonly clients = new Set<BrokerClientConn>();
  private readonly processes = new Map<string, HostedProcess>();
  private readonly queuedMcpRequests = new Map<string, QueuedMcpRequest>();
  private idleOrphanTimer?: ReturnType<typeof setTimeout>;

  constructor(options: RuntimeBrokerServerOptions) {
    this.options = options;
    this.socketPath = options.socketPath ?? resolveRuntimeBrokerSocketPath(options.dataDir);
    this.manifestPath = join(options.dataDir, RUNTIME_BROKER_MANIFEST_FILENAME);
    this.token = randomBytes(32).toString("hex");
    this.brokerVersion = options.brokerVersion ?? RUNTIME_BROKER_VERSION;
    this.mcpReconnectGraceMs = Math.max(500, options.mcpReconnectGraceMs ?? DEFAULT_MCP_RECONNECT_GRACE_MS);
    this.idleOrphanExitMs = Math.max(1_000, options.idleOrphanExitMs ?? DEFAULT_IDLE_ORPHAN_EXIT_MS);
    this.exitedProcRetentionMs = Math.max(5_000, options.exitedProcRetentionMs ?? DEFAULT_EXITED_PROC_RETENTION_MS);
    this.unattachedProcReapMs = Math.max(1_000, options.unattachedProcReapMs ?? DEFAULT_UNATTACHED_PROC_REAP_MS);
  }

  getInfo(): RuntimeBrokerManifest & { activeProcesses: number; engineConnected: boolean } {
    let activeProcesses = 0;
    for (const p of this.processes.values()) {
      if (p.alive) activeProcesses += 1;
    }
    return {
      pid: process.pid,
      socketPath: this.socketPath,
      token: this.token,
      mcpProxyPort: this.mcpProxyPort,
      protocolVersion: RUNTIME_BROKER_PROTOCOL_VERSION,
      brokerVersion: this.brokerVersion,
      startedAt: this.startedAt,
      activeProcesses,
      engineConnected: Boolean(this.activeEngine && !this.activeEngine.socket.destroyed),
    };
  }

  async start(): Promise<RuntimeBrokerManifest> {
    if (this.udsServer && this.mcpProxyServer) {
      return {
        pid: process.pid,
        socketPath: this.socketPath,
        token: this.token,
        mcpProxyPort: this.mcpProxyPort,
        protocolVersion: RUNTIME_BROKER_PROTOCOL_VERSION,
        brokerVersion: this.brokerVersion,
        startedAt: this.startedAt,
      };
    }

    mkdirSync(this.options.dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    this.cleanupStaleSocketIfSafe();

    // 1. Start local HTTP MCP proxy first so we know mcpProxyPort before publishing manifest.
    await new Promise<void>((resolveHttp, rejectHttp) => {
      const srv = createHttpServer((req, res) => {
        void this.handleMcpProxyRequest(req, res);
      });
      // Disable Node 22's default 300s requestTimeout for long-running proxied MCP tool calls.
      srv.requestTimeout = 0;
      srv.headersTimeout = 0;
      srv.once("error", rejectHttp);
      srv.listen(0, "127.0.0.1", () => {
        srv.off("error", rejectHttp);
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close();
          rejectHttp(new Error("无法绑定 Runtime Broker MCP 代理端口。"));
          return;
        }
        this.mcpProxyServer = srv;
        this.mcpProxyPort = addr.port;
        resolveHttp();
      });
    });

    // 2. Start UDS control server.
    try {
      await new Promise<void>((resolveUds, rejectUds) => {
        const srv = net.createServer((socket) => {
          this.handleConnection(socket);
        });
        srv.once("error", rejectUds);
        srv.listen(this.socketPath, () => {
          srv.off("error", rejectUds);
          try { chmodSync(this.socketPath, 0o600); } catch { /* best-effort */ }
          this.udsServer = srv;
          this.startedAt = Date.now();
          resolveUds();
        });
      });
    } catch (err) {
      await this.closeMcpProxyServer();
      throw err;
    }

    const manifest: RuntimeBrokerManifest = {
      pid: process.pid,
      socketPath: this.socketPath,
      token: this.token,
      mcpProxyPort: this.mcpProxyPort,
      protocolVersion: RUNTIME_BROKER_PROTOCOL_VERSION,
      brokerVersion: this.brokerVersion,
      startedAt: this.startedAt,
    };
    writeFileAtomicPrivate(this.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    this.refreshIdleOrphanTimer();
    return manifest;
  }

  private cleanupStaleSocketIfSafe(): void {
    if (existsSync(this.manifestPath)) {
      try {
        const existing = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Partial<RuntimeBrokerManifest>;
        if (typeof existing.pid === "number" && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
          throw new Error(`另一个 Keyline Runtime Broker 仍在运行（PID ${existing.pid}）。`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("仍在运行")) throw err;
      }
    }
    try {
      if (existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
    } catch { /* ignore */ }
  }

  private hasAliveProcesses(): boolean {
    for (const p of this.processes.values()) {
      if (p.alive) return true;
    }
    return false;
  }

  private refreshIdleOrphanTimer(): void {
    if (this.idleOrphanTimer) {
      clearTimeout(this.idleOrphanTimer);
      this.idleOrphanTimer = undefined;
    }
    if (this.closed || this.shuttingDown) return;
    const engineAlive = Boolean(this.activeEngine && !this.activeEngine.socket.destroyed);
    if (engineAlive || this.hasAliveProcesses()) return;
    const delay = this.restartGraceActive
      ? Math.max(this.idleOrphanExitMs, this.mcpReconnectGraceMs + 15_000)
      : this.idleOrphanExitMs;
    this.idleOrphanTimer = setTimeout(() => {
      this.idleOrphanTimer = undefined;
      if (this.closed || this.shuttingDown) return;
      const stillEngine = Boolean(this.activeEngine && !this.activeEngine.socket.destroyed);
      if (stillEngine || this.hasAliveProcesses()) return;
      void this.shutdown({ killProcesses: false });
    }, delay);
    this.idleOrphanTimer.unref?.();
  }

  private handleConnection(socket: net.Socket): void {
    if (this.closed || this.shuttingDown) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    const client: BrokerClientConn = {
      socket,
      authenticated: false,
      buffer: Buffer.alloc(0),
      attachedProcIds: new Set(),
    };
    this.clients.add(client);

    client.helloTimer = setTimeout(() => {
      if (!client.authenticated && !socket.destroyed) {
        this.writePacket(socket, { type: "error", error: "Broker handshake timeout." });
        socket.destroy();
      }
    }, HELLO_TIMEOUT_MS);
    client.helloTimer.unref?.();

    socket.on("data", (chunk: Buffer) => {
      this.onClientData(client, chunk);
    });
    socket.on("error", () => {
      this.onClientClosed(client);
    });
    socket.on("close", () => {
      this.onClientClosed(client);
    });
  }

  private onClientClosed(client: BrokerClientConn): void {
    if (client.helloTimer) {
      clearTimeout(client.helloTimer);
      client.helloTimer = undefined;
    }
    if (!this.clients.has(client)) return;
    this.clients.delete(client);

    for (const procId of client.attachedProcIds) {
      const proc = this.processes.get(procId);
      if (proc && proc.attachedClient === client) {
        proc.attachedClient = null;
        this.scheduleUnattachedReap(proc);
      }
    }
    client.attachedProcIds.clear();

    if (this.activeEngine === client) {
      this.activeEngine = null;
      this.upstreamMcpUrl = null;
      this.refreshIdleOrphanTimer();
    }
  }

  private onClientData(client: BrokerClientConn, chunk: Buffer): void {
    client.buffer = client.buffer.length === 0 ? chunk : Buffer.concat([client.buffer, chunk]);
    if (client.buffer.length > MAX_RPC_LINE_BYTES) {
      this.writePacket(client.socket, { type: "error", error: "Broker frame exceeded maximum size." });
      client.socket.destroy();
      return;
    }

    let nl = client.buffer.indexOf(0x0a);
    while (nl !== -1) {
      const line = client.buffer.subarray(0, nl).toString("utf8").trim();
      client.buffer = client.buffer.subarray(nl + 1);
      if (line) {
        this.onClientLine(client, line);
      }
      nl = client.buffer.indexOf(0x0a);
    }
  }

  private onClientLine(client: BrokerClientConn, line: string): void {
    let packet: Record<string, unknown>;
    try {
      packet = JSON.parse(line) as Record<string, unknown>;
      if (!packet || typeof packet !== "object") return;
    } catch {
      this.writePacket(client.socket, { type: "error", error: "Malformed JSON frame." });
      client.socket.destroy();
      return;
    }

    if (!client.authenticated) {
      const token = typeof packet.token === "string" ? packet.token : "";
      if (packet.type !== "hello" || !token || !tokensEqual(token, this.token)) {
        this.writePacket(client.socket, { type: "error", error: "Unauthorized broker connection." });
        client.socket.destroy();
        return;
      }
      client.authenticated = true;
      if (client.helloTimer) {
        clearTimeout(client.helloTimer);
        client.helloTimer = undefined;
      }
      const prev = this.activeEngine;
      this.activeEngine = client;
      this.restartGraceActive = false;
      if (prev && prev !== client) {
        for (const procId of prev.attachedProcIds) {
          const proc = this.processes.get(procId);
          if (proc && proc.attachedClient === prev) {
            proc.attachedClient = null;
            this.scheduleUnattachedReap(proc);
          }
        }
        prev.attachedProcIds.clear();
        try { prev.socket.destroy(); } catch { /* ignore */ }
      }
      this.refreshIdleOrphanTimer();
      this.writePacket(client.socket, {
        type: "welcome",
        pid: process.pid,
        mcpProxyPort: this.mcpProxyPort,
        protocolVersion: RUNTIME_BROKER_PROTOCOL_VERSION,
        brokerVersion: this.brokerVersion,
        activeProcesses: [...this.processes.values()].map((p) => this.serializeProcInfo(p)),
      });
      return;
    }

    const { id, method } = packet;
    if ((typeof id !== "string" && typeof id !== "number") || typeof method !== "string") return;
    const args = packet.args && typeof packet.args === "object"
      ? packet.args as Record<string, unknown>
      : {};
    void this.handleRpc(client, id, method, args);
  }

  private async handleRpc(
    client: BrokerClientConn,
    id: string | number,
    method: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    try {
      const result = await this.dispatchRpc(client, method, args);
      this.writePacket(client.socket, { id, ok: true, result });
    } catch (err) {
      this.writePacket(client.socket, { id, ok: false, error: errorMessage(err) });
    }
  }

  private async dispatchRpc(
    client: BrokerClientConn,
    method: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "broker.ping":
        return this.getInfo();

      case "mcp.register_upstream": {
        const url = typeof args.url === "string" ? args.url.trim() : "";
        if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/i.test(url)) {
          throw new Error("无效的本地 MCP 上游地址。");
        }
        this.upstreamMcpUrl = url;
        this.restartGraceActive = false;
        this.flushQueuedMcpRequests();
        return { ok: true, mcpProxyPort: this.mcpProxyPort };
      }

      case "engine.prepare_restart": {
        this.restartGraceActive = true;
        this.upstreamMcpUrl = null;
        for (const procId of client.attachedProcIds) {
          const proc = this.processes.get(procId);
          if (proc && proc.attachedClient === client) {
            proc.attachedClient = null;
          }
        }
        client.attachedProcIds.clear();
        this.refreshIdleOrphanTimer();
        return {
          ok: true,
          preservedProcesses: [...this.processes.values()]
            .filter((p) => p.alive)
            .map((p) => this.serializeProcInfo(p)),
        };
      }

      case "proc.spawn":
        return this.spawnProcess(client, args);

      case "proc.write": {
        const procId = String(args.procId ?? "");
        const proc = this.processes.get(procId);
        if (!proc || !proc.alive || !proc.stdinOpen || !proc.child.stdin.writable) {
          throw new Error("托管子进程不可写或已退出。");
        }
        const data = typeof args.data === "string" ? args.data : "";
        if (data) {
          proc.child.stdin.write(data, "utf8");
        }
        if (args.end === true) {
          proc.stdinOpen = false;
          try { proc.child.stdin.end(); } catch { /* ignore */ }
        }
        return { ok: true };
      }

      case "proc.end_stdin": {
        const procId = String(args.procId ?? "");
        const proc = this.processes.get(procId);
        if (proc && proc.stdinOpen) {
          proc.stdinOpen = false;
          try { proc.child.stdin.end(); } catch { /* ignore */ }
        }
        return { ok: true };
      }

      case "proc.kill": {
        const procId = String(args.procId ?? "");
        const proc = this.processes.get(procId);
        if (proc) {
          if (proc.stdinOpen) {
            proc.stdinOpen = false;
            try { proc.child.stdin.end(); } catch { /* ignore */ }
          }
          killChildProcessGroup(proc.child);
        }
        return { ok: true };
      }

      case "proc.attach": {
        const procId = String(args.procId ?? "");
        const afterSeq = typeof args.afterSeq === "number" && Number.isFinite(args.afterSeq) ? args.afterSeq : 0;
        const proc = this.processes.get(procId);
        if (!proc) {
          throw new Error(`找不到托管进程：${procId}`);
        }
        if (proc.attachedClient && proc.attachedClient !== client) {
          proc.attachedClient.attachedProcIds.delete(procId);
        }
        proc.attachedClient = client;
        this.clearUnattachedReap(proc);
        client.attachedProcIds.add(procId);
        const replay = proc.events.filter((ev) => ev.seq > afterSeq);
        return {
          info: this.serializeProcInfo(proc),
          events: replay,
        };
      }

      case "proc.detach": {
        const procId = String(args.procId ?? "");
        const proc = this.processes.get(procId);
        if (proc && proc.attachedClient === client) {
          proc.attachedClient = null;
          this.scheduleUnattachedReap(proc);
        }
        client.attachedProcIds.delete(procId);
        return { ok: true };
      }

      case "proc.inspect": {
        const procId = String(args.procId ?? "");
        const proc = this.processes.get(procId);
        return { info: proc ? this.serializeProcInfo(proc) : null };
      }

      case "proc.list":
        return { processes: [...this.processes.values()].map((p) => this.serializeProcInfo(p)) };

      case "proc.release": {
        const procId = String(args.procId ?? "");
        const proc = this.processes.get(procId);
        if (proc) {
          if (proc.alive && args.killIfAlive === true) {
            if (proc.stdinOpen) {
              proc.stdinOpen = false;
              try { proc.child.stdin.end(); } catch { /* ignore */ }
            }
            killChildProcessGroup(proc.child);
          }
          if (!proc.alive) {
            this.cleanupProcessRecord(proc);
          }
        }
        return { ok: true };
      }

      case "broker.shutdown_all": {
        setImmediate(() => {
          void this.shutdown({ killProcesses: args.killProcesses !== false });
        });
        return { ok: true };
      }

      default:
        throw new Error(`未知 Broker 方法：${method}`);
    }
  }

  private spawnProcess(client: BrokerClientConn, args: Record<string, unknown>): RuntimeBrokerProcessInfo {
    const executable = typeof args.executable === "string" ? args.executable.trim() : "";
    if (!executable) throw new Error("必须指定可执行文件路径。");
    const launchArgs = Array.isArray(args.args)
      ? args.args.filter((item): item is string => typeof item === "string")
      : [];
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : process.cwd();
    const rawEnv = args.env && typeof args.env === "object"
      ? args.env as Record<string, unknown>
      : undefined;
    const env: NodeJS.ProcessEnv = rawEnv
      ? Object.fromEntries(
          Object.entries(rawEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : { ...process.env };
    const runId = typeof args.runId === "string" && args.runId.trim() ? args.runId.trim() : undefined;
    const procId = typeof args.procId === "string" && args.procId.trim()
      ? args.procId.trim()
      : `bproc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const windowsVerbatimArguments = args.windowsVerbatimArguments === true;
    const child = spawn(executable, launchArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    const proc: HostedProcess = {
      procId,
      ...(runId ? { runId } : {}),
      cwd,
      child,
      stdoutLines,
      stderrLines,
      startedAt: Date.now(),
      alive: true,
      stdinOpen: true,
      nextSeq: 1,
      bufferedBytes: 0,
      droppedEvents: 0,
      events: [],
      attachedClient: client,
    };
    this.processes.set(procId, proc);
    client.attachedProcIds.add(procId);

    const recordAndEmit = (partialEvent: Omit<RuntimeBrokerEvent, "seq" | "at">) => {
      const ev: RuntimeBrokerEvent = {
        seq: proc.nextSeq++,
        at: Date.now(),
        ...partialEvent,
      };
      const evBytes = Buffer.byteLength(ev.line ?? ev.error ?? "", "utf8") + 64;
      proc.events.push(ev);
      proc.bufferedBytes += evBytes;
      while (
        proc.events.length > MAX_BUFFERED_EVENTS_PER_PROC
        || (proc.bufferedBytes > MAX_BUFFERED_BYTES_PER_PROC && proc.events.length > 32)
      ) {
        const shifted = proc.events.shift();
        if (!shifted) break;
        proc.bufferedBytes = Math.max(0, proc.bufferedBytes - (Buffer.byteLength(shifted.line ?? shifted.error ?? "", "utf8") + 64));
        proc.droppedEvents += 1;
      }
      if (proc.attachedClient && !proc.attachedClient.socket.destroyed) {
        this.writePacket(proc.attachedClient.socket, {
          event: "proc.event",
          procId: proc.procId,
          payload: ev,
        });
      }
    };

    stdoutLines.on("line", (line) => {
      recordAndEmit({ kind: "stdout", line });
    });
    stderrLines.on("line", (line) => {
      recordAndEmit({ kind: "stderr", line });
    });
    child.on("error", (err) => {
      const msg = errorMessage(err);
      proc.error = msg;
      proc.alive = false;
      proc.stdinOpen = false;
      proc.exitedAt = Date.now();
      this.clearUnattachedReap(proc);
      recordAndEmit({ kind: "error", error: msg });
      this.scheduleExitedRetention(proc);
      this.refreshIdleOrphanTimer();
    });
    child.on("close", (code, signal) => {
      proc.alive = false;
      proc.stdinOpen = false;
      proc.exitCode = code;
      proc.exitSignal = signal;
      proc.exitedAt = Date.now();
      this.clearUnattachedReap(proc);
      try { stdoutLines.close(); } catch { /* ignore */ }
      try { stderrLines.close(); } catch { /* ignore */ }
      recordAndEmit({ kind: "exit", code, signal });
      this.scheduleExitedRetention(proc);
      this.refreshIdleOrphanTimer();
    });

    this.refreshIdleOrphanTimer();
    return this.serializeProcInfo(proc);
  }

  private scheduleUnattachedReap(proc: HostedProcess): void {
    this.clearUnattachedReap(proc);
    if (!proc.alive || proc.attachedClient || this.closed || this.shuttingDown) return;
    const delay = this.restartGraceActive
      ? Math.max(this.unattachedProcReapMs, this.mcpReconnectGraceMs + 30_000)
      : this.unattachedProcReapMs;
    proc.unattachedReapTimer = setTimeout(() => {
      proc.unattachedReapTimer = undefined;
      if (!proc.alive || proc.attachedClient || this.closed || this.shuttingDown) return;
      if (proc.stdinOpen) {
        proc.stdinOpen = false;
        try { proc.child.stdin.end(); } catch { /* ignore */ }
      }
      killChildProcessGroup(proc.child);
    }, delay);
    proc.unattachedReapTimer.unref?.();
  }

  private clearUnattachedReap(proc: HostedProcess): void {
    if (proc.unattachedReapTimer) {
      clearTimeout(proc.unattachedReapTimer);
      proc.unattachedReapTimer = undefined;
    }
  }

  private scheduleExitedRetention(proc: HostedProcess): void {
    if (proc.retentionTimer) clearTimeout(proc.retentionTimer);
    proc.retentionTimer = setTimeout(() => {
      proc.retentionTimer = undefined;
      if (!proc.alive) {
        this.cleanupProcessRecord(proc);
      }
    }, this.exitedProcRetentionMs);
    proc.retentionTimer.unref?.();
  }

  private cleanupProcessRecord(proc: HostedProcess): void {
    this.clearUnattachedReap(proc);
    if (proc.retentionTimer) {
      clearTimeout(proc.retentionTimer);
      proc.retentionTimer = undefined;
    }
    if (proc.attachedClient) {
      proc.attachedClient.attachedProcIds.delete(proc.procId);
      proc.attachedClient = null;
    }
    try { proc.stdoutLines.close(); } catch { /* ignore */ }
    try { proc.stderrLines.close(); } catch { /* ignore */ }
    this.processes.delete(proc.procId);
  }

  private serializeProcInfo(proc: HostedProcess): RuntimeBrokerProcessInfo {
    return {
      procId: proc.procId,
      ...(proc.runId ? { runId: proc.runId } : {}),
      ...(typeof proc.child.pid === "number" ? { pid: proc.child.pid } : {}),
      cwd: proc.cwd,
      alive: proc.alive,
      stdinOpen: proc.stdinOpen,
      startedAt: proc.startedAt,
      ...(proc.exitedAt !== undefined ? { exitedAt: proc.exitedAt } : {}),
      ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
      ...(proc.exitSignal !== undefined ? { exitSignal: proc.exitSignal } : {}),
      ...(proc.error ? { error: proc.error } : {}),
      lastSeq: proc.nextSeq - 1,
      droppedEvents: proc.droppedEvents,
    };
  }

  private async handleMcpProxyRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || (req.url && req.url !== "/mcp")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_MCP_BODY_BYTES) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          return;
        }
        chunks.push(buf);
      }
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid request stream" }));
      return;
    }
    const body = Buffer.concat(chunks);
    const headers: Record<string, string> = {};
    if (typeof req.headers.authorization === "string") headers.authorization = req.headers.authorization;
    if (typeof req.headers["content-type"] === "string") headers["content-type"] = req.headers["content-type"];
    if (typeof req.headers.accept === "string") headers.accept = req.headers.accept;

    const entry: QueuedMcpRequest = {
      id: randomUUID(),
      method: req.method,
      path: req.url || "/mcp",
      headers,
      body,
      res,
      disconnected: new AbortController(),
      settled: false,
    };
    res.on("close", () => {
      if (!entry.settled) {
        entry.settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        this.queuedMcpRequests.delete(entry.id);
        // Only this downstream call lost its client. Mark it settled first so
        // aborting its upstream request cannot enqueue a retry on restart.
        if (!res.writableEnded) entry.disconnected.abort();
      }
    });

    if (this.upstreamMcpUrl && !this.restartGraceActive) {
      this.forwardMcpRequest(entry, this.upstreamMcpUrl, true);
      return;
    }
    this.enqueueMcpRequest(entry);
  }

  private enqueueMcpRequest(entry: QueuedMcpRequest): void {
    if (entry.settled) return;
    this.queuedMcpRequests.set(entry.id, entry);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.settled) return;
      entry.settled = true;
      this.queuedMcpRequests.delete(entry.id);
      if (!entry.res.writableEnded) {
        entry.res.writeHead(503, { "content-type": "application/json" });
        entry.res.end(JSON.stringify({ error: "Keyline Agent Engine 正在重启，等待超时。" }));
      }
    }, this.mcpReconnectGraceMs);
    entry.timer.unref?.();
  }

  private flushQueuedMcpRequests(): void {
    const upstream = this.upstreamMcpUrl;
    if (!upstream) return;
    const queued = [...this.queuedMcpRequests.values()];
    this.queuedMcpRequests.clear();
    for (const entry of queued) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      if (entry.settled) continue;
      this.forwardMcpRequest(entry, upstream, false);
    }
  }

  private forwardMcpRequest(entry: QueuedMcpRequest, upstreamUrl: string, retryOnTransientDisconnect: boolean): void {
    if (entry.settled) return;
    let parsed: URL;
    try {
      parsed = new URL(upstreamUrl);
    } catch {
      entry.settled = true;
      if (!entry.res.writableEnded) {
        entry.res.writeHead(502, { "content-type": "application/json" });
        entry.res.end(JSON.stringify({ error: "Invalid upstream MCP URL" }));
      }
      return;
    }

    const upstreamReq = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: entry.method,
        signal: entry.disconnected.signal,
        headers: {
          ...entry.headers,
          "content-length": String(entry.body.byteLength),
        },
      },
      (upstreamRes) => {
        const resChunks: Buffer[] = [];
        upstreamRes.on("data", (chunk: Buffer) => {
          resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        upstreamRes.on("end", () => {
          if (entry.settled) return;
          entry.settled = true;
          const outBody = Buffer.concat(resChunks);
          const status = upstreamRes.statusCode ?? 200;
          const contentType = upstreamRes.headers["content-type"] ?? "application/json";
          if (!entry.res.writableEnded) {
            entry.res.writeHead(status, { "content-type": contentType });
            entry.res.end(outBody);
          }
        });
        upstreamRes.on("error", () => {
          if (entry.settled) return;
          if (retryOnTransientDisconnect && (!this.upstreamMcpUrl || this.restartGraceActive)) {
            this.enqueueMcpRequest(entry);
            return;
          }
          entry.settled = true;
          if (!entry.res.writableEnded) {
            entry.res.writeHead(502, { "content-type": "application/json" });
            entry.res.end(JSON.stringify({ error: "Upstream MCP response interrupted" }));
          }
        });
      },
    );

    upstreamReq.on("error", () => {
      if (entry.settled) return;
      if (retryOnTransientDisconnect) {
        // Upstream engine may have just closed for planned restart: hold request for the new engine.
        this.enqueueMcpRequest(entry);
        return;
      }
      entry.settled = true;
      if (!entry.res.writableEnded) {
        entry.res.writeHead(502, { "content-type": "application/json" });
        entry.res.end(JSON.stringify({ error: "Upstream MCP unreachable" }));
      }
    });

    upstreamReq.end(entry.body);
  }

  private writePacket(socket: net.Socket, payload: object): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(JSON.stringify(payload) + "\n");
    } catch { /* ignore */ }
  }

  private async closeMcpProxyServer(): Promise<void> {
    const srv = this.mcpProxyServer;
    this.mcpProxyServer = null;
    this.mcpProxyPort = 0;
    for (const entry of this.queuedMcpRequests.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (!entry.settled && !entry.res.writableEnded) {
        entry.settled = true;
        entry.res.writeHead(503, { "content-type": "application/json" });
        entry.res.end(JSON.stringify({ error: "Runtime Broker shutting down" }));
      }
    }
    this.queuedMcpRequests.clear();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  async shutdown(opts?: { killProcesses?: boolean }): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.closed = true;
    if (this.idleOrphanTimer) {
      clearTimeout(this.idleOrphanTimer);
      this.idleOrphanTimer = undefined;
    }

    const killProcesses = opts?.killProcesses !== false;
    for (const proc of [...this.processes.values()]) {
      if (killProcesses && proc.alive) {
        killChildProcessGroup(proc.child);
      }
      this.cleanupProcessRecord(proc);
    }

    for (const client of [...this.clients]) {
      if (client.helloTimer) clearTimeout(client.helloTimer);
      try { client.socket.destroy(); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.activeEngine = null;

    await this.closeMcpProxyServer();

    const uds = this.udsServer;
    this.udsServer = null;
    if (uds) {
      await new Promise<void>((resolve) => uds.close(() => resolve()));
    }

    try {
      if (existsSync(this.manifestPath)) {
        const current = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Partial<RuntimeBrokerManifest>;
        if (current.pid === process.pid) {
          rmSync(this.manifestPath, { force: true });
        }
      }
    } catch { /* ignore */ }
    try {
      if (existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
    } catch { /* ignore */ }

    this.options.onShutdownComplete?.();
  }
}
