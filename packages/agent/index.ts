import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { AgentDaemonServer } from "./daemon-server.ts";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import { AgentEngine } from "./engine.ts";
import { createHeadlessHostAdapter } from "./headless-host.ts";
import { DatabaseMigrationError, DatabaseSchemaTooNewError } from "./migrations/index.ts";
import { errorMessage, type AbnormalExitReason } from "./protocol.ts";
import { normalizeCallerRole, type RpcCallerMeta } from "./rpc-acl.ts";
import { AgentStore, type AgentStoreOptions } from "./store.ts";
import type { KeylineCloudService } from "./keyline-cloud.ts";
import { moduleExtensionRegistry } from "./plugins/plugin-extensions.ts";
import { updateBackupSyncConfig } from "./workspace-sync.ts";

// macOS development builds only. This operation has no prompt, URL, command,
// model, profile path or callback supplied by the caller.
declare const KEYLINE_DEV_REHEARSAL: boolean;
const profileImport = typeof KEYLINE_DEV_REHEARSAL !== "undefined" && KEYLINE_DEV_REHEARSAL &&
  new URL(import.meta.url).search === "?local-issue-workspace";

export async function runLocalIssue(
  aiCloud: KeylineCloudService,
  pluginDir: string,
  update: (progress: object) => void,
) {
  if (typeof KEYLINE_DEV_REHEARSAL !== "undefined" && KEYLINE_DEV_REHEARSAL && profileImport) {
    const { runNativeIssue } = await import("./dev-issue-rehearsal.ts");
    return runNativeIssue(aiCloud, pluginDir, update);
  }
  throw new Error("仅限开发版的临时工作区。");
}

let rehearsal: { state: string; progress?: object; result?: unknown; error?: string } = {state:"idle"};
function localRehearsal(engine: AgentEngine, args: Record<string,unknown>) {
  if (Object.keys(args).length !== 1 || (args.action !== "start" && args.action !== "status")) throw new Error("参数无效。");
  if (args.action === "status" || rehearsal.state === "running") return rehearsal;
  const plugin = engine.plugins.listPlugins().find(p => (p.slug === "keyline-github" || p.slug === "keyline-provider-github") && p.enabled);
  if (!plugin) throw new Error("请先启用已核验的 GitHub 插件。");
  if (!engine.cloudService.getAiAccountId()) throw new Error("请先登录 Keyline。");
  // The shipped runner is a single, unsplit ESM bundle. A separate module
  // instance keeps its provider table, session cache and cancellation registry
  // distinct. Only the normal authenticated cloud service is shared.
  const entry = new URL("?local-issue-workspace", import.meta.url);
  rehearsal = {state:"running"};
  void import(entry.href).then(async (workspace: typeof import("./index.ts")) => {
    if (workspace.moduleProviders === moduleExtensionRegistry) throw new Error("无法隔离插件运行环境。");
    rehearsal.result = await workspace.runLocalIssue(engine.cloudService,plugin.packageDir,
      progress => { rehearsal.progress = progress; });
    rehearsal.state = "completed";
  }).catch(error => {
    rehearsal.state = "failed";
    rehearsal.error = errorMessage(error).slice(0,400);
  });
  return rehearsal;
}
export const moduleProviders = moduleExtensionRegistry;

const STARTUP_ERROR_FILENAME = "daemon-startup-error.json";

function clearStartupErrorFile(dataDir: string): void {
  try {
    rmSync(join(dataDir, STARTUP_ERROR_FILENAME), { force: true });
  } catch {
    // Ignore cleanup failure
  }
}

function writeStartupErrorFile(dataDir: string, err: unknown): void {
  try {
    const payload: Record<string, unknown> = {
      code:
        err instanceof DatabaseSchemaTooNewError
          ? err.code
          : err instanceof DatabaseMigrationError
            ? err.code
            : "AGENT_STARTUP_ERROR",
      message: errorMessage(err),
      createdAt: Date.now(),
    };
    if (err instanceof DatabaseSchemaTooNewError) {
      payload.dbVersion = err.dbVersion;
      payload.supportedVersion = err.supportedVersion;
      payload.currentAppVersion = err.currentAppVersion;
      if (err.dbAppVersion) payload.dbAppVersion = err.dbAppVersion;
    } else if (err instanceof DatabaseMigrationError) {
      if (err.migrationVersion !== undefined) payload.migrationVersion = err.migrationVersion;
      if (err.migrationName) payload.migrationName = err.migrationName;
      if (err.backupPath) payload.backupPath = err.backupPath;
    }
    writeFileSync(join(dataDir, STARTUP_ERROR_FILENAME), JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Ignore diagnostic file write failure
  }
}

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return undefined;
  const val = process.argv[idx + 1];
  return typeof val === "string" && val.length > 0 && !val.startsWith("--") ? val : undefined;
}

function defaultHeadlessDataDir(): string {
  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "Keyline", "agent");
  }
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Keyline", "agent");
  }
  return join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "keyline", "agent");
}

const headlessMode = process.argv.includes("--headless") || process.env.KEYLINE_HEADLESS === "1";
const daemonMode = !headlessMode && process.argv.includes("--daemon");
const rawDirectory = readArg("--data-dir") ?? (headlessMode ? (process.env.KEYLINE_DATA_DIR?.trim() || defaultHeadlessDataDir()) : "");
const directory = rawDirectory ? (headlessMode ? resolve(rawDirectory) : rawDirectory) : "";
if (!directory || !isAbsolute(directory)) throw new Error("Agent requires an absolute private data directory.");

const headlessCloudUrl = readArg("--cloud-url") ?? process.env.KEYLINE_CLOUD_SERVER_URL?.trim();
const headlessDeviceName = readArg("--device-name") ?? process.env.KEYLINE_DEVICE_NAME?.trim();
const headlessHandoffCode = readArg("--handoff-code") ?? process.env.KEYLINE_HANDOFF_CODE?.trim();
const headlessRemoteAdmin = headlessMode && (
  process.argv.includes("--remote-admin")
  || process.env.KEYLINE_REMOTE_ADMIN === "1"
  || process.env.KEYLINE_REMOTE_ADMIN === "true"
);
const headlessEnableSocket = headlessMode && (
  process.argv.includes("--daemon")
  || process.argv.includes("--socket")
);

const runtimeHash = readArg("--runtime-hash");
const daemonSocketPath = readArg("--socket");
const rawAbnormalReason = readArg("--abnormal-exit-reason");
const abnormalExitReason: AbnormalExitReason | "none" = rawAbnormalReason === "app_crash" || rawAbnormalReason === "worker_crash"
  ? rawAbnormalReason
  : "none";
const launchSessionId = readArg("--launch-session-id");
const previousSessionId = readArg("--previous-session-id");
const rawPrevStartedAt = readArg("--previous-session-started-at");
const parsedPrevStartedAt = rawPrevStartedAt ? Number(rawPrevStartedAt) : NaN;
const storeOptions: AgentStoreOptions = {
  abnormalExitReason,
  ...(launchSessionId ? { launchSessionId } : {}),
  ...(previousSessionId ? { previousSessionId } : {}),
  ...(Number.isFinite(parsedPrevStartedAt) && parsedPrevStartedAt > 0 ? { previousSessionStartedAt: parsedPrevStartedAt } : {}),
};

if (!profileImport) process.on("unhandledRejection", (reason) => {
  try {
    process.stderr.write(`[keyline-agent] unhandledRejection: ${errorMessage(reason)}\n`);
  } catch { /* ignore */ }
});

if (profileImport) {
  // No second daemon, stdio loop, credentials or external connection.
} else if (headlessMode) {
  let agent: AgentEngine | null = null;
  let daemon: AgentDaemonServer | null = null;
  let shuttingDown = false;
  let store: AgentStore;
  // LocalCliServer unrefs its socket so desktop child processes can exit cleanly;
  // in standalone headless mode, keep the event loop alive until an explicit shutdown signal.
  const keepaliveTimer = setInterval(() => {}, 60_000);
  try {
    store = new AgentStore(directory, storeOptions);
  } catch (err) {
    writeStartupErrorFile(directory, err);
    try {
      process.stderr.write(`[keyline-headless] failed to open AgentStore: ${errorMessage(err)}\n`);
    } catch { /* ignore */ }
    process.exit(1);
  }
  clearStartupErrorFile(directory);

  if (headlessDeviceName) {
    process.env.KEYLINE_DEVICE_NAME = headlessDeviceName;
    try {
      updateBackupSyncConfig(store, { deviceName: headlessDeviceName.slice(0, 48) });
    } catch { /* non-fatal */ }
  }
  if (headlessCloudUrl) {
    try {
      updateBackupSyncConfig(store, { cloudServerUrl: headlessCloudUrl });
    } catch { /* non-fatal */ }
  }

  const shutdownHeadless = async (reason: string, preserveAsyncCommands = false) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(keepaliveTimer);
    process.stderr.write(`[keyline-headless] shutting down (${reason})...\n`);
    try {
      if (daemon) {
        await daemon.shutdown({ preserveAsyncCommands, reason });
      } else {
        agent?.close({ preserveAsyncCommands });
        store.close();
      }
    } catch {
      try { agent?.close({ preserveAsyncCommands }); } catch { /* ignore */ }
      try { store.close(); } catch { /* ignore */ }
    }
    process.exit(0);
  };

  const headlessHost = createHeadlessHostAdapter({
    dataDir: directory,
    version: KEYLINE_APP_VERSION,
    onNotify: (notice) => {
      const title = typeof notice.title === "string" ? notice.title : "notification";
      const urgency = typeof notice.urgency === "string" ? ` [${notice.urgency}]` : "";
      process.stdout.write(`[keyline-headless] notify${urgency}: ${title}\n`);
    },
    onRequestExit: ({ preserveAsyncCommands }) => {
      void shutdownHeadless("app.request_exit", preserveAsyncCommands);
    },
  });

  if (headlessEnableSocket) {
    daemon = new AgentDaemonServer({
      dataDir: directory,
      ...(daemonSocketPath ? { socketPath: daemonSocketPath } : {}),
      runtimeHash: runtimeHash ?? "headless",
      version: KEYLINE_APP_VERSION,
      handleRpc: (method, args, meta) => {
        if (!agent) throw new Error("Agent 引擎尚未就绪。");
        return agent.handleDesktopRpc(method, args, meta);
      },
      onShutdownRequested: async ({ preserveAsyncCommands }) => {
        try { agent?.close({ preserveAsyncCommands }); } catch { /* ignore */ }
        try { store.close(); } catch { /* ignore */ }
      },
    });
  }

  agent = new AgentEngine(
    store,
    headlessHost.hostCall,
    (payload) => daemon?.emitEvent("agent-event", payload),
    (event, payload, route) => daemon?.emitEvent(event, payload, route),
    {
      runtimeHash: runtimeHash ?? undefined,
      daemonMode: true,
      headless: true,
      headlessRemoteAdmin,
    },
  );
  agent.setHostRuntimeInfo(headlessHost.hostRuntimeInfo as unknown as Record<string, unknown>);

  process.once("SIGTERM", () => { void shutdownHeadless("signal:SIGTERM", false); });
  process.once("SIGINT", () => { void shutdownHeadless("signal:SIGINT", false); });

  const startHeadless = async () => {
    if (daemon) {
      await daemon.start();
    }
    if (headlessCloudUrl) {
      await agent!.cloudService.setServerUrl(headlessCloudUrl).catch(() => {});
    }
    await agent!.cloudService.init().catch((err) => {
      process.stderr.write(`[keyline-headless] cloud init warning: ${errorMessage(err)}\n`);
    });
    if (headlessHandoffCode && !agent!.cloudService.isSignedIn()) {
      try {
        const paired = await agent!.cloudService.redeemHandoffCode({
          code: headlessHandoffCode,
          ...(headlessCloudUrl ? { serverUrl: headlessCloudUrl } : {}),
        });
        updateBackupSyncConfig(store, { cloudServerUrl: paired.serverUrl });
        process.stdout.write(
          `[keyline-headless] paired with cloud account ${paired.user?.email || paired.user?.id || "ok"} as ${paired.deviceName} (${paired.deviceId})\n`,
        );
      } catch (err) {
        process.stderr.write(`[keyline-headless] handoff pairing failed: ${errorMessage(err)}\n`);
      }
    }
    const status = agent!.cloudService.getStatusSnapshot();
    process.stdout.write(
      `[keyline-headless] ready v${KEYLINE_APP_VERSION} pid=${process.pid} dataDir=${directory} device=${status.deviceName} (${status.deviceId}) cloud=${status.signedIn ? `${status.user?.email || status.user?.id} (${status.wsStatus})` : "not-signed-in"} remoteAdmin=${headlessRemoteAdmin}\n`,
    );
  };

  void startHeadless().catch((err) => {
    writeStartupErrorFile(directory, err);
    try {
      process.stderr.write(`[keyline-headless] failed to start: ${errorMessage(err)}\n`);
    } catch { /* ignore */ }
    try { agent?.close(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    process.exit(1);
  });
} else if (daemonMode) {
  let agent: AgentEngine | null = null;
  let daemon: AgentDaemonServer | null = null;
  let store: AgentStore;
  try {
    store = new AgentStore(directory, storeOptions);
  } catch (err) {
    writeStartupErrorFile(directory, err);
    try {
      process.stderr.write(`[keyline-agent-daemon] failed to open AgentStore: ${errorMessage(err)}\n`);
    } catch { /* ignore */ }
    process.exit(1);
  }
  clearStartupErrorFile(directory);

  daemon = new AgentDaemonServer({
    dataDir: directory,
    ...(daemonSocketPath ? { socketPath: daemonSocketPath } : {}),
    runtimeHash: runtimeHash ?? "unknown",
    version: KEYLINE_APP_VERSION,
    handleRpc: (method, args, meta) => {
      if (!agent) throw new Error("Agent 引擎尚未就绪。");
      return agent.handleDesktopRpc(method, args, meta);
    },
    onHostConnected: ({ hostInfo }) => {
      if (hostInfo) agent?.setHostRuntimeInfo(hostInfo);
      agent?.onHostReconnected();
    },
    onBeforeShutdown: async () => {
      try {
        await agent?.flushPendingCloudSessionPersistence(1_500);
      } catch { /* ignore */ }
    },
    onShutdownRequested: async ({ preserveAsyncCommands }) => {
      try {
        agent?.close({ preserveAsyncCommands });
      } catch { /* ignore */ }
      try {
        store.close();
      } catch { /* ignore */ }
    },
  });

  agent = new AgentEngine(
    store,
    (method, args) => daemon!.callHost(method, args),
    (payload) => daemon!.emitEvent("agent-event", payload),
    (event, payload, route) => daemon!.emitEvent(event, payload, route),
    {
      runtimeHash: runtimeHash ?? undefined,
      daemonMode: true,
      ...(typeof KEYLINE_DEV_REHEARSAL !== "undefined" && KEYLINE_DEV_REHEARSAL &&
        process.env.KEYLINE_INSTANCE_ID === "dev.keyline.launcher.dev"
          ? { localRehearsal: { method: "dev_issue_rehearsal", startOrRead: localRehearsal } } : {}),
    },
  );

  const handleSignal = (signal: string) => {
    void daemon?.shutdown({ preserveAsyncCommands: false, reason: `signal:${signal}` })
      .finally(() => process.exit(0));
  };
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  process.once("SIGINT", () => handleSignal("SIGINT"));

  daemon.start().catch((err) => {
    writeStartupErrorFile(directory, err);
    try {
      process.stderr.write(`[keyline-agent-daemon] failed to start: ${errorMessage(err)}\n`);
    } catch { /* ignore */ }
    try { agent?.close(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    process.exit(1);
  });
} else {
  const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let closed = false;

  function write(value: object) {
    if (!closed) process.stdout.write(JSON.stringify(value) + "\n");
  }

  const store = new AgentStore(directory, storeOptions);
  const agent = new AgentEngine(
    store,
    (method, args) => new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("Agent 主进程已经断开。"));
        return;
      }
      const hostCall = randomUUID();
      inFlight.set(hostCall, { resolve, reject });
      write({ hostCall, method, args });
    }),
    (payload) => write({ event: "agent-event", payload }),
    (event, payload, route) => write(route ? { event, payload, route } : { event, payload }),
    {
      runtimeHash: runtimeHash ?? undefined,
      daemonMode: false,
    },
  );

  function receive(line: string) {
    let packet: Record<string, unknown>;
    try {
      if (Buffer.byteLength(line) > 48 * 1024 * 1024) throw new Error("Agent frame is too large.");
      packet = JSON.parse(line) as Record<string, unknown>;
      if (!packet || typeof packet !== "object") return;
    } catch {
      stdin.close();
      process.exitCode = 1;
      return;
    }
    if (typeof packet.hostReply === "string") {
      const pending = inFlight.get(packet.hostReply);
      if (!pending) return;
      inFlight.delete(packet.hostReply);
      if (packet.ok === true) pending.resolve(packet.result);
      else pending.reject(new Error(errorMessage(packet.error)));
      return;
    }
    const { id, method } = packet;
    if ((typeof id !== "string" && typeof id !== "number") || typeof method !== "string") return;
    try {
      const args = packet.args && typeof packet.args === "object" ? packet.args as Record<string, unknown> : {};
      const rawMeta = packet.meta && typeof packet.meta === "object" && !Array.isArray(packet.meta)
        ? (packet.meta as Record<string, unknown>)
        : undefined;
      const callerMeta: RpcCallerMeta | undefined = rawMeta
        ? {
          ...(rawMeta.callerRole !== undefined ? { callerRole: normalizeCallerRole(rawMeta.callerRole) } : {}),
          ...(typeof rawMeta.callerWindow === "string" ? { callerWindow: rawMeta.callerWindow } : {}),
        }
        : undefined;
      const result = agent.handleDesktopRpc(method, args, callerMeta);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void (result as Promise<unknown>).then(
          (resolved) => write({ id, ok: true, result: resolved }),
          (error: unknown) => {
            const safeArgs = packet.args as { connection?: { apiKey?: string } } | undefined;
            write({ id, ok: false, error: errorMessage(error, safeArgs?.connection?.apiKey) });
          },
        );
        return;
      }
      write({ id, ok: true, result });
    } catch (error) {
      const args = packet.args as { connection?: { apiKey?: string } } | undefined;
      write({ id, ok: false, error: errorMessage(error, args?.connection?.apiKey) });
    }
  }

  stdin.on("line", receive);
  stdin.on("close", () => {
    closed = true;
    agent.close();
    for (const request of inFlight.values()) request.reject(new Error("Agent 主进程已经断开。"));
    inFlight.clear();
  });
  process.stdout.on("error", () => stdin.close());
}
