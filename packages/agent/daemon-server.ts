import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { dirname, join } from "node:path";
import { type DaemonManifest, errorMessage } from "./protocol.ts";
import { type DaemonEventRoute, normalizeCallerRole, type RpcCallerMeta } from "./rpc-acl.ts";

export const DAEMON_MANIFEST_FILENAME = "agent-daemon.json";
export const DAEMON_SOCKET_FILENAME = "agent-daemon.sock";
export const DAEMON_PROTOCOL_VERSION = 1;

const MAX_RPC_LINE_BYTES = 48 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_HOST_RECONNECT_GRACE_MS = 15_000;

export interface AgentDaemonServerOptions {
  dataDir: string;
  socketPath?: string;
  runtimeHash: string;
  version: string;
  hostReconnectGraceMs?: number;
  handleRpc: (
    method: string,
    args: Record<string, unknown>,
    meta?: RpcCallerMeta,
  ) => Promise<unknown> | unknown;
  onHostConnected?: (info: {
    reattached: boolean;
    reconnectCount: number;
    hostInfo?: Record<string, unknown>;
  }) => void;
  onHostDisconnected?: () => void;
  /**
   * Runs while the daemon is draining (accepting no new RPCs/connections) with the
   * active UI host socket and `callHost()` still alive — used to flush pending
   * Keychain persistence before sending the `daemon_shutdown` ACK.
   */
  onBeforeShutdown?: (opts: { preserveAsyncCommands: boolean; reason: string }) => Promise<void> | void;
  onShutdownRequested?: (opts: { preserveAsyncCommands: boolean; reason: string }) => Promise<void> | void;
}

interface PendingHostCall {
  id: string;
  method: string;
  args: object;
  retryable: boolean;
  dispatched: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  graceTimer?: ReturnType<typeof setTimeout>;
}

interface ConnectedClient {
  socket: net.Socket;
  role: "host" | "control";
  authenticated: boolean;
  helloTimer?: ReturnType<typeof setTimeout>;
  buffer: Buffer;
}

function tokensEqual(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isRetryableHostCallMethod(method: string): boolean {
  if (method.startsWith("browser_")) return false;
  return (
    method.startsWith("connector.")
    || method.startsWith("tool.secret_")
    || method.startsWith("app.")
  );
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
    try {
      chmodSync(tmpPath, 0o600);
    } catch { /* best-effort */ }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Detached Unix Domain Socket server that decouples `AgentEngine` from the Tauri UI shell.
 *
 * - UI-only restarts detach and reconnect to this daemon without interrupting active runs,
 *   async commands, connectors, or MCP bridges.
 * - While the UI host is momentarily restarting (~1-2s), retryable `hostCall` requests
 *   (e.g. Keychain secret lookups & desktop notifications) queue cleanly and flush on reconnect.
 */
export class AgentDaemonServer {
  private readonly options: AgentDaemonServerOptions;
  private socketPath: string;
  private listenPort?: number;
  private readonly tcpMode: boolean;
  private readonly manifestPath: string;
  private readonly token: string;
  private readonly hostReconnectGraceMs: number;
  private server: net.Server | null = null;
  private startedAt = 0;
  private closed = false;
  private draining = false;
  private shuttingDown = false;
  private beforeShutdownPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private activeHost: ConnectedClient | null = null;
  private hostInfo: Record<string, unknown> | null = null;
  private hostConnectCount = 0;
  private readonly clients = new Set<ConnectedClient>();
  private readonly pendingHostCalls = new Map<string, PendingHostCall>();

  constructor(options: AgentDaemonServerOptions) {
    this.options = options;
    this.tcpMode = options.socketPath === "tcp"
      || (!options.socketPath && process.platform === "win32");
    this.socketPath = this.tcpMode
      ? "tcp://127.0.0.1:0"
      : (options.socketPath ?? join(options.dataDir, DAEMON_SOCKET_FILENAME));
    this.manifestPath = join(options.dataDir, DAEMON_MANIFEST_FILENAME);
    this.token = randomBytes(32).toString("hex");
    this.hostReconnectGraceMs = Math.max(
      200,
      options.hostReconnectGraceMs ?? DEFAULT_HOST_RECONNECT_GRACE_MS,
    );
  }

  getInfo(): {
    pid: number;
    socketPath: string;
    manifestPath: string;
    runtimeHash: string;
    version: string;
    startedAt: number;
    hostConnected: boolean;
    hostConnectCount: number;
  } {
    return {
      pid: process.pid,
      socketPath: this.socketPath,
      manifestPath: this.manifestPath,
      runtimeHash: this.options.runtimeHash,
      version: this.options.version,
      startedAt: this.startedAt,
      hostConnected: Boolean(this.activeHost && !this.activeHost.socket.destroyed),
      hostConnectCount: this.hostConnectCount,
    };
  }

  async start(): Promise<DaemonManifest> {
    if (this.server) {
      return {
        pid: process.pid,
        socketPath: this.socketPath,
        token: this.token,
        runtimeHash: this.options.runtimeHash,
        version: this.options.version,
        startedAt: this.startedAt,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
      };
    }

    mkdirSync(this.options.dataDir, { recursive: true, mode: 0o700 });
    this.cleanupStaleSocketIfSafe();

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.handleConnection(socket);
      });
      const onErr = (err: Error) => {
        server.close();
        reject(err);
      };
      server.once("error", onErr);
      if (this.tcpMode) {
        server.listen(0, "127.0.0.1", () => {
          server.off("error", onErr);
          const addr = server.address();
          const port = addr && typeof addr === "object" ? addr.port : 0;
          if (!port) {
            server.close();
            reject(new Error("无法绑定本地回环端口。"));
            return;
          }
          this.listenPort = port;
          this.socketPath = `tcp://127.0.0.1:${port}`;
          this.server = server;
          this.startedAt = Date.now();
          resolve();
        });
      } else {
        server.listen(this.socketPath, () => {
          server.off("error", onErr);
          try {
            chmodSync(this.socketPath, 0o600);
          } catch { /* best-effort */ }
          this.server = server;
          this.startedAt = Date.now();
          resolve();
        });
      }
    });

    const manifest: DaemonManifest = {
      pid: process.pid,
      socketPath: this.socketPath,
      ...(this.listenPort ? { port: this.listenPort } : {}),
      token: this.token,
      runtimeHash: this.options.runtimeHash,
      version: this.options.version,
      startedAt: this.startedAt,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
    };
    writeFileAtomicPrivate(this.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    return manifest;
  }

  private cleanupStaleSocketIfSafe(): void {
    if (existsSync(this.manifestPath)) {
      try {
        const existing = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Partial<DaemonManifest>;
        if (typeof existing.pid === "number" && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
          throw new Error(`另一个 Keyline Agent Daemon 仍在运行（PID ${existing.pid}）。`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("仍在运行")) throw err;
        // Malformed manifest: safe to overwrite.
      }
    }
    if (!this.tcpMode) {
      try {
        if (existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
      } catch { /* ignore */ }
    }
  }

  getHostInfo(): Record<string, unknown> | null {
    return this.hostInfo;
  }

  emitEvent(event: string, payload: unknown, route?: DaemonEventRoute): void {
    if (this.closed) return;
    const host = this.activeHost;
    if (!host || host.socket.destroyed) return;
    this.writePacket(host.socket, route ? { event, payload, route } : { event, payload });
  }

  callHost(method: string, args: object): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("Agent 守护进程正在关闭。"));
    }
    const retryable = isRetryableHostCallMethod(method);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const entry: PendingHostCall = {
        id,
        method,
        args,
        retryable,
        dispatched: false,
        resolve,
        reject,
      };
      this.pendingHostCalls.set(id, entry);

      const host = this.activeHost;
      if (host && !host.socket.destroyed) {
        entry.dispatched = true;
        this.writePacket(host.socket, { hostCall: id, method, args });
        return;
      }

      if (!retryable) {
        this.pendingHostCalls.delete(id);
        reject(new Error("Keyline 界面外壳暂时未连接，请待界面恢复后重试。"));
        return;
      }

      this.armHostCallGraceTimer(entry);
    });
  }

  private armHostCallGraceTimer(entry: PendingHostCall): void {
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      const current = this.pendingHostCalls.get(entry.id);
      if (!current || current.dispatched) return;
      this.pendingHostCalls.delete(entry.id);
      current.reject(new Error("等待 Keyline 界面外壳重连超时。"));
    }, this.hostReconnectGraceMs);
    entry.graceTimer.unref?.();
  }

  private flushQueuedHostCalls(): void {
    const host = this.activeHost;
    if (!host || host.socket.destroyed) return;
    for (const entry of this.pendingHostCalls.values()) {
      if (entry.dispatched) continue;
      if (entry.graceTimer) {
        clearTimeout(entry.graceTimer);
        entry.graceTimer = undefined;
      }
      entry.dispatched = true;
      this.writePacket(host.socket, {
        hostCall: entry.id,
        method: entry.method,
        args: entry.args,
      });
    }
  }

  private handleConnection(socket: net.Socket): void {
    if (this.closed || this.draining) {
      socket.destroy();
      return;
    }

    const client: ConnectedClient = {
      socket,
      role: "host",
      authenticated: false,
      buffer: Buffer.alloc(0),
    };
    this.clients.add(client);

    client.helloTimer = setTimeout(() => {
      if (!client.authenticated) {
        this.writePacket(socket, { type: "error", error: "Authentication timeout." });
        socket.destroy();
      }
    }, HELLO_TIMEOUT_MS);
    client.helloTimer.unref?.();

    socket.on("data", (chunk: Buffer) => {
      this.onClientData(client, chunk);
    });

    socket.on("error", () => {
      // Handled in close listener.
    });

    socket.on("close", () => {
      this.onClientClosed(client);
    });
  }

  private onClientData(client: ConnectedClient, chunk: Buffer): void {
    if (this.closed) return;
    client.buffer = client.buffer.length === 0 ? chunk : Buffer.concat([client.buffer, chunk]);

    let newlineIndex = client.buffer.indexOf(0x0a);
    while (newlineIndex !== -1) {
      const lineBuf = client.buffer.subarray(0, newlineIndex);
      client.buffer = client.buffer.subarray(newlineIndex + 1);
      if (lineBuf.byteLength > MAX_RPC_LINE_BYTES) {
        client.socket.destroy();
        return;
      }
      const line = lineBuf.toString("utf8").trim();
      if (line.length > 0) {
        this.handleLine(client, line);
      }
      if (client.socket.destroyed) return;
      newlineIndex = client.buffer.indexOf(0x0a);
    }

    if (client.buffer.byteLength > MAX_RPC_LINE_BYTES) {
      client.socket.destroy();
    }
  }

  private handleLine(client: ConnectedClient, line: string): void {
    let packet: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        client.socket.destroy();
        return;
      }
      packet = parsed as Record<string, unknown>;
    } catch {
      client.socket.destroy();
      return;
    }

    if (!client.authenticated) {
      if (packet.type !== "hello" || typeof packet.token !== "string" || !tokensEqual(packet.token, this.token)) {
        this.writePacket(client.socket, { type: "error", error: "Unauthorized daemon client." });
        client.socket.destroy();
        return;
      }
      if (client.helloTimer) {
        clearTimeout(client.helloTimer);
        client.helloTimer = undefined;
      }
      client.authenticated = true;
      client.role = packet.clientRole === "control" ? "control" : "host";

      let reattached = false;
      if (client.role === "host") {
        const previousHost = this.activeHost;
        if (previousHost && !previousHost.socket.destroyed) {
          this.interruptHostCalls();
          previousHost.socket.end();
        }
        this.activeHost = client;
        if (packet.hostInfo && typeof packet.hostInfo === "object" && !Array.isArray(packet.hostInfo)) {
          this.hostInfo = packet.hostInfo as Record<string, unknown>;
        }
        this.hostConnectCount += 1;
        reattached = this.hostConnectCount > 1;
      }

      this.writePacket(client.socket, {
        type: "welcome",
        pid: process.pid,
        runtimeHash: this.options.runtimeHash,
        version: this.options.version,
        startedAt: this.startedAt,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        reattached,
      });

      if (client.role === "host") {
        this.flushQueuedHostCalls();
        try {
          this.options.onHostConnected?.({
            reattached,
            reconnectCount: this.hostConnectCount,
            ...(this.hostInfo ? { hostInfo: this.hostInfo } : {}),
          });
        } catch { /* non-fatal */ }
      }
      return;
    }

    // Host reply to an in-flight daemon -> host call
    if (typeof packet.hostReply === "string") {
      if (this.activeHost !== client) return;
      const pending = this.pendingHostCalls.get(packet.hostReply);
      if (!pending) return;
      this.pendingHostCalls.delete(packet.hostReply);
      if (pending.graceTimer) clearTimeout(pending.graceTimer);
      if (packet.ok === true) pending.resolve(packet.result);
      else pending.reject(new Error(errorMessage(packet.error)));
      return;
    }

    const { id, method } = packet;
    if ((typeof id !== "string" && typeof id !== "number") || typeof method !== "string") return;

    const args = packet.args && typeof packet.args === "object" && !Array.isArray(packet.args)
      ? (packet.args as Record<string, unknown>)
      : {};
    const rawMeta = packet.meta && typeof packet.meta === "object" && !Array.isArray(packet.meta)
      ? (packet.meta as Record<string, unknown>)
      : undefined;
    const callerMeta: RpcCallerMeta | undefined = rawMeta
      ? {
        ...(rawMeta.callerRole !== undefined ? { callerRole: normalizeCallerRole(rawMeta.callerRole) } : {}),
        ...(typeof rawMeta.callerWindow === "string" ? { callerWindow: rawMeta.callerWindow } : {}),
      }
      : undefined;

    if (method === "daemon_ping" || method === "daemon_shutdown") {
      if (callerMeta?.callerRole && callerMeta.callerRole !== "host") {
        this.writePacket(client.socket, {
          id,
          ok: false,
          error: `当前窗口（${callerMeta.callerRole}）无权调用内部守护进程接口（${method}）。`,
        });
        return;
      }
    }

    if (method === "daemon_ping") {
      this.writePacket(client.socket, {
        id,
        ok: true,
        result: this.getInfo(),
      });
      return;
    }

    if (this.draining) {
      this.writePacket(client.socket, {
        id,
        ok: false,
        error: "Agent 守护进程正在关闭。",
      });
      return;
    }

    if (method === "daemon_shutdown") {
      const preserveAsyncCommands = args.preserveAsyncCommands === true;
      const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "rpc_shutdown";
      this.draining = true;
      void this.runBeforeShutdown({ preserveAsyncCommands, reason }).finally(() => {
        this.writePacket(client.socket, {
          id,
          ok: true,
          result: { ok: true, shuttingDown: true, pid: process.pid },
        });
        void this.shutdown({ preserveAsyncCommands, reason });
      });
      return;
    }

    const startedAt = Date.now();
    try {
      const result = this.options.handleRpc(method, args, callerMeta);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void (result as Promise<unknown>).then(
          (resolved) => {
            const elapsed = Date.now() - startedAt;
            if (elapsed >= 8_000) {
              process.stderr.write(`[keyline-agent-daemon] slow async RPC: method=${method} durationMs=${elapsed}\n`);
            }
            this.writePacket(client.socket, { id, ok: true, result: resolved });
          },
          (error: unknown) => {
            const safeArgs = args as { connection?: { apiKey?: string } };
            this.writePacket(client.socket, {
              id,
              ok: false,
              error: errorMessage(error, safeArgs?.connection?.apiKey),
            });
          },
        );
        return;
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 2_000) {
        process.stderr.write(`[keyline-agent-daemon] slow sync RPC: method=${method} durationMs=${elapsed}\n`);
      }
      this.writePacket(client.socket, { id, ok: true, result });
    } catch (error) {
      const safeArgs = args as { connection?: { apiKey?: string } };
      this.writePacket(client.socket, {
        id,
        ok: false,
        error: errorMessage(error, safeArgs?.connection?.apiKey),
      });
    }
  }

  private onClientClosed(client: ConnectedClient): void {
    if (client.helloTimer) {
      clearTimeout(client.helloTimer);
      client.helloTimer = undefined;
    }
    this.clients.delete(client);

    if (this.activeHost !== client) return;
    this.activeHost = null;
    this.interruptHostCalls();

    try {
      this.options.onHostDisconnected?.();
    } catch { /* non-fatal */ }
  }

  private interruptHostCalls(): void {
    // Re-queue retryable in-flight host calls so a hot-swapping UI shell picks them right up.
    for (const [id, pending] of [...this.pendingHostCalls.entries()]) {
      if (this.closed || !pending.retryable) {
        this.pendingHostCalls.delete(id);
        if (pending.graceTimer) clearTimeout(pending.graceTimer);
        pending.reject(new Error("Keyline 界面外壳已断开连接。"));
      } else {
        pending.dispatched = false;
        this.armHostCallGraceTimer(pending);
      }
    }
  }

  private writePacket(socket: net.Socket, value: object): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(JSON.stringify(value) + "\n");
    } catch {
      // Socket write errors will be handled by error/close events.
    }
  }

  private runBeforeShutdown(opts: { preserveAsyncCommands: boolean; reason: string }): Promise<void> {
    if (this.beforeShutdownPromise) return this.beforeShutdownPromise;
    const hook = this.options.onBeforeShutdown;
    if (!hook) {
      this.beforeShutdownPromise = Promise.resolve();
      return this.beforeShutdownPromise;
    }
    this.beforeShutdownPromise = Promise.race([
      Promise.resolve()
        .then(() => hook(opts))
        .catch(() => { /* best-effort */ }),
      new Promise<void>((resolve) => {
        const guard = setTimeout(resolve, 2_000);
        guard.unref?.();
      }),
    ]);
    return this.beforeShutdownPromise;
  }

  async shutdown(opts?: { preserveAsyncCommands?: boolean; reason?: string }): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.draining = true;
    const resolvedOpts = {
      preserveAsyncCommands: opts?.preserveAsyncCommands === true,
      reason: opts?.reason ?? "shutdown",
    };

    this.shutdownPromise = (async () => {
      // Allow pending Keychain / host calls to complete while the host IPC channel is still open.
      await this.runBeforeShutdown(resolvedOpts);

      this.closed = true;

      for (const pending of this.pendingHostCalls.values()) {
        if (pending.graceTimer) clearTimeout(pending.graceTimer);
        pending.reject(new Error("Agent 守护进程正在关闭。"));
      }
      this.pendingHostCalls.clear();

      try {
        await this.options.onShutdownRequested?.(resolvedOpts);
      } catch { /* best-effort */ }

      for (const client of [...this.clients]) {
        try { client.socket.end(); } catch { /* ignore */ }
        try { client.socket.destroy(); } catch { /* ignore */ }
      }
      this.clients.clear();
      this.activeHost = null;

      const srv = this.server;
      this.server = null;
      if (srv) {
        await new Promise<void>((resolve) => {
          const guard = setTimeout(resolve, 500);
          guard.unref?.();
          srv.close(() => {
            clearTimeout(guard);
            resolve();
          });
        });
      }

      this.cleanupOwnedFiles();
    })();
    return this.shutdownPromise;
  }

  private cleanupOwnedFiles(): void {
    try {
      if (existsSync(this.manifestPath)) {
        const parsed = JSON.parse(readFileSync(this.manifestPath, "utf8")) as { pid?: number };
        if (parsed.pid === process.pid) {
          rmSync(this.manifestPath, { force: true });
          if (!this.tcpMode && existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
        }
      } else if (!this.tcpMode && existsSync(this.socketPath)) {
        rmSync(this.socketPath, { force: true });
      }
    } catch { /* ignore */ }
  }
}
