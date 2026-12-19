import { spawnRuntime } from "../runtime-command.ts";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import * as net from "node:net";
import { delimiter, dirname, extname, join, sep } from "node:path";
import { createInterface } from "node:readline";
import {
  FORBIDDEN_SIDECAR_COMMANDS,
  resolveSidecarExecutable,
  sidecarManagedBinDir,
} from "../connectors/external-connector-adapter.ts";
import { redactSecretText } from "../micro-tool-runner.ts";
import { wrapCommandWithOsSandbox, type OsSandboxNetworkPolicy, type WrappedSandboxSpawn } from "../os-sandbox.ts";
import { extendedEnv } from "../runtime-adapter.ts";
import type {
  KeylinePluginManifest,
  KeylinePluginPermission,
  KeylinePluginSidecarSpec,
  PluginLocale,
  PluginRuntimeEvent,
} from "./types.ts";

const PLUGIN_PROTOCOL_VERSION = 1;
const MAX_RPC_LINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const INITIALIZE_TIMEOUT_MS = 12_000;
const STOP_GRACE_MS = 3_000;

function safeRelativePackagePath(raw: string): boolean {
  if (!raw || raw.length > 240 || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    return false;
  }
  const parts = raw.split("/");
  if (parts.length > 10) return false;
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && /^[a-zA-Z0-9._-]+$/.test(seg));
}

function resolveNetworkPolicy(permissions: readonly KeylinePluginPermission[]): OsSandboxNetworkPolicy {
  if (permissions.includes("net:all")) return "allow";
  if (permissions.includes("net:localhost")) return "localhost_only";
  return "deny";
}

function shouldBypassOsSandbox(permissions: readonly KeylinePluginPermission[]): boolean {
  // Plugins explicitly approved for workspace hooks, execution backends (Docker/SSH/Apple Container),
  // project-wide execution, or interactive PTY spawning need unobstructed access to user projects,
  // unix sockets, and host dev toolchains; they are gated as elevated plugins on install.
  return (
    permissions.includes("pty:spawn")
    || permissions.includes("workspace:hooks")
    || permissions.includes("workspace:backend")
    || permissions.includes("fs:project")
    || permissions.includes("process:exec")
  );
}

export function expandPluginTemplate(
  template: string,
  vars: { dataDir: string; packageDir: string; sidecarSocket?: string; config?: Record<string, unknown> },
): string {
  return template.replace(/\$\{(KEYLINE_PLUGIN_DATA_DIR|KEYLINE_PLUGIN_DIR|KEYLINE_SIDECAR_SOCKET|config\.[a-zA-Z0-9_.-]+)\}/g, (_match, expr: string) => {
    if (expr === "KEYLINE_PLUGIN_DATA_DIR") return vars.dataDir;
    if (expr === "KEYLINE_PLUGIN_DIR") return vars.packageDir;
    if (expr === "KEYLINE_SIDECAR_SOCKET") return vars.sidecarSocket ?? "";
    if (expr.startsWith("config.")) {
      const key = expr.slice("config.".length);
      const val = vars.config?.[key];
      if (val === undefined || val === null) return "";
      return String(val);
    }
    return "";
  });
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function buildSanitizedPluginEnv(params: {
  slug: string;
  packageDir: string;
  dataDir: string;
  extraEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const allowedKeys = [
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TERM",
    "SSH_AUTH_SOCK",
    "DOCKER_HOST",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  const managedBin = sidecarManagedBinDir(params.dataDir);
  const hostPath = extendedEnv().PATH || process.env.PATH || "";
  const pathParts = [managedBin, ...hostPath.split(delimiter).filter(Boolean), dirname(process.execPath)];
  env.PATH = [...new Set(pathParts)].join(delimiter);

  env.KEYLINE_PLUGIN_SLUG = params.slug;
  env.KEYLINE_PLUGIN_DIR = params.packageDir;
  env.KEYLINE_PLUGIN_DATA_DIR = params.dataDir;
  env.KEYLINE_PLUGIN_PROTOCOL_VERSION = String(PLUGIN_PROTOCOL_VERSION);

  if (params.extraEnv) {
    for (const [k, v] of Object.entries(params.extraEnv)) {
      if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) {
        env[k] = v;
      }
    }
  }
  return env;
}

function resolveExecutableEntry(
  packageDir: string,
  entryRelPath: string,
  nodePath: string,
): { command: string; args: string[] } {
  if (!safeRelativePackagePath(entryRelPath)) {
    throw new Error(`插件入口路径非法：${entryRelPath}`);
  }
  const canonicalPkg = realpathSync(packageDir);
  const fullPath = join(canonicalPkg, entryRelPath);
  if (!existsSync(fullPath)) {
    throw new Error(`插件入口文件不存在：${entryRelPath}`);
  }
  const stat = lstatSync(fullPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`插件入口必须是普通文件：${entryRelPath}`);
  }
  const resolved = realpathSync(fullPath);
  if (resolved !== canonicalPkg && !resolved.startsWith(canonicalPkg + sep)) {
    throw new Error(`插件入口越界：${entryRelPath}`);
  }
  const ext = extname(resolved).toLowerCase();
  if (ext === ".mjs" || ext === ".js" || ext === ".cjs") {
    return { command: nodePath, args: [resolved] };
  }
  if (ext === ".py") {
    return { command: process.platform === "win32" ? "python" : "python3", args: [resolved] };
  }
  if (!isExecutableFile(resolved)) {
    throw new Error(`插件入口不具备可执行权限：${entryRelPath}`);
  }
  return { command: resolved, args: [] };
}

async function probeUnixSocket(socketPath: string, timeoutMs = 600): Promise<boolean> {
  if (!socketPath || !existsSync(socketPath)) return false;
  return await new Promise<boolean>((resolve) => {
    const client = net.createConnection({ path: socketPath });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try { client.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    client.once("connect", () => {
      clearTimeout(timer);
      done(true);
    });
    client.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

async function probeHttpHealth(url: string, timeoutMs = 1_500): Promise<boolean> {
  try {
    const parsed = new URL(url);
    if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      return res.ok || res.status === 401 || res.status === 403;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PluginProcessHostOptions {
  manifest: KeylinePluginManifest;
  packageDir: string;
  dataDir: string;
  nodePath?: string;
  disableSandbox?: boolean;
  locale?: PluginLocale;
  onEvent?: (event: PluginRuntimeEvent) => void;
  onLog?: (slug: string, level: string, message: string) => void;
  onHostRequest?: (slug: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
}

export class PluginProcessHost {
  readonly manifest: KeylinePluginManifest;
  readonly packageDir: string;
  readonly dataDir: string;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private locale: PluginLocale;
  private readonly onEvent?: (event: PluginRuntimeEvent) => void;
  private readonly onLog?: (slug: string, level: string, message: string) => void;
  private readonly onHostRequest?: (slug: string, method: string, params: Record<string, unknown>) => Promise<unknown>;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private sidecarProc: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private initialized = false;
  private stopping = false;
  private nextId = 1;
  private lastError?: string;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly knownSecrets = new Set<string>();

  constructor(options: PluginProcessHostOptions) {
    this.manifest = options.manifest;
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.locale = options.locale ?? "zh-CN";
    this.onEvent = options.onEvent;
    this.onLog = options.onLog;
    this.onHostRequest = options.onHostRequest;
  }

  getLocale(): PluginLocale {
    return this.locale;
  }

  setLocale(locale: PluginLocale): void {
    this.locale = locale;
    if (this.isRunning()) {
      this.writeFrame({
        jsonrpc: "2.0",
        method: "plugin.localeChanged",
        params: { locale },
      });
    }
  }

  isRunning(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && this.initialized);
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  resolveSidecarSocketPath(): string | undefined {
    const raw = this.manifest.runtime.sidecar?.socketPath;
    if (!raw) return undefined;
    const expanded = expandPluginTemplate(raw, {
      dataDir: this.dataDir,
      packageDir: this.packageDir,
    });
    // macOS sockaddr_un.sun_path is strictly limited to 104 bytes; fall back to a
    // deterministic short socket path in /tmp keyed by SHA-256(slug + dataDir).
    if (process.platform !== "win32" && Buffer.byteLength(expanded, "utf8") > 88) {
      const hash = createHash("sha256").update(`${this.manifest.slug}\0${this.dataDir}`).digest("hex").slice(0, 14);
      return join("/tmp", `kl-p-${hash}.sock`);
    }
    return expanded;
  }

  async isSidecarAlive(): Promise<boolean> {
    const spec = this.manifest.runtime.sidecar;
    if (!spec) return false;
    const sockPath = this.resolveSidecarSocketPath();
    if (sockPath && await probeUnixSocket(sockPath)) {
      return true;
    }
    if (spec.healthcheckUrl) {
      const url = expandPluginTemplate(spec.healthcheckUrl, {
        dataDir: this.dataDir,
        packageDir: this.packageDir,
      });
      if (await probeHttpHealth(url)) return true;
    }
    return this.getSidecarPid() !== undefined;
  }

  getSidecarPid(): number | undefined {
    const proc = this.sidecarProc;
    return proc && !proc.killed && proc.exitCode === null && proc.signalCode === null ? proc.pid : undefined;
  }

  async ensureSidecarStarted(): Promise<{ started: boolean; alreadyRunning: boolean; socketPath?: string; resolvedPath?: string }> {
    const spec = this.manifest.runtime.sidecar;
    if (!spec) return { started: false, alreadyRunning: false };

    const sockPath = this.resolveSidecarSocketPath();
    if (await this.isSidecarAlive()) {
      return { started: true, alreadyRunning: true, ...(sockPath ? { socketPath: sockPath } : {}) };
    }

    if (!this.manifest.runtime.permissions.includes("process:sidecar")) {
      throw new Error(`插件「${this.manifest.name}」未声明 process:sidecar 权限。`);
    }

    const probe = resolveSidecarExecutable(this.packageDir, this.dataDir, spec.command, this.nodePath);
    if (!probe.found || !probe.resolvedPath) {
      throw new Error(`插件「${this.manifest.name}」缺少 Sidecar 可执行文件：${spec.command}`);
    }

    const cmdBase = spec.command.split("/").pop()?.toLowerCase() ?? "";
    if (!spec.command.includes("/") && FORBIDDEN_SIDECAR_COMMANDS.has(cmdBase)) {
      throw new Error(`安全策略拒绝的 Sidecar 命令：${spec.command}`);
    }

    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const vars = { dataDir: this.dataDir, packageDir: this.packageDir, sidecarSocket: sockPath };
    const args = (spec.args ?? []).map((arg) => expandPluginTemplate(arg, vars));
    const extraEnv: Record<string, string> = {};
    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) {
        extraEnv[k] = expandPluginTemplate(v, vars);
      }
    }
    if (sockPath) {
      extraEnv.KEYLINE_SIDECAR_SOCKET = sockPath;
    }
    extraEnv.KEYLINE_LOCALE = this.locale;
    extraEnv.KEYLINE_PLUGIN_HOST_PID = String(process.pid);
    const env = buildSanitizedPluginEnv({
      slug: this.manifest.slug,
      packageDir: this.packageDir,
      dataDir: this.dataDir,
      extraEnv,
    });

    if (this.stopping) throw new Error("Plugin stopped while starting its sidecar.");
    const isDetached = Boolean(spec.detached);
    const child = spawnRuntime(probe.command, [...probe.argsPrefix, ...args], {
      cwd: this.dataDir,
      env,
      detached: isDetached,
      stdio: isDetached ? "ignore" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.sidecarProc = child;
    let launchError: Error | undefined;
    child.once("error", (error) => { launchError = error; });
    child.stdout?.resume();

    if (isDetached) {
      child.unref();
    } else {
      child.stderr?.on("data", (buf: Buffer) => {
        const line = redactSecretText(buf.toString("utf8").trim(), this.knownSecrets);
        if (line) this.onLog?.(this.manifest.slug, "debug", `[sidecar] ${line.slice(0, 400)}`);
      });
    }

    const timeoutMs = spec.startupTimeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if ((child.exitCode !== null || child.signalCode !== null) && !isDetached) {
        throw new Error(`Sidecar 启动后立即退出（code=${child.exitCode}）。`);
      }
      if (sockPath) {
        if (await probeUnixSocket(sockPath, 250)) {
          return { started: true, alreadyRunning: false, socketPath: sockPath, resolvedPath: probe.resolvedPath };
        }
      } else if (spec.healthcheckUrl) {
        const url = expandPluginTemplate(spec.healthcheckUrl, vars);
        if (await probeHttpHealth(url, 300)) {
          return { started: true, alreadyRunning: false, resolvedPath: probe.resolvedPath };
        }
      } else {
        // No explicit probe configured: wait briefly and verify process did not immediately crash.
        await new Promise((r) => setTimeout(r, 150));
        if (launchError) throw launchError;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error("Sidecar stopped before initialization.");
        }
        return { started: true, alreadyRunning: false, resolvedPath: probe.resolvedPath };
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    throw new Error(`Sidecar 启动超时（>${timeoutMs}ms）。`);
  }

  async ensureStarted(): Promise<void> {
    if (this.isRunning()) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.spawnAndInitialize().catch((error) => {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnAndInitialize(): Promise<void> {
    this.stopping = false;
    this.lastError = undefined;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    const sidecarSpec = this.manifest.runtime.sidecar;
    if (sidecarSpec && sidecarSpec.autoStart !== false) {
      try {
        await this.ensureSidecarStarted();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(this.manifest.slug, "warn", `Sidecar 自动启动未就绪：${msg}`);
        if (this.manifest.runtime.startOnEnable) throw err;
        // Let the plugin bridge itself report degraded/installable status rather than crashing boot.
      }
    }

    if (this.stopping) throw new Error("Plugin stopped while starting.");
    const resolvedEntry = resolveExecutableEntry(this.packageDir, this.manifest.runtime.entry, this.nodePath);
    const sockPath = this.resolveSidecarSocketPath();
    const env = buildSanitizedPluginEnv({
      slug: this.manifest.slug,
      packageDir: this.packageDir,
      dataDir: this.dataDir,
      extraEnv: {
        KEYLINE_LOCALE: this.locale,
        ...(sockPath ? { KEYLINE_SIDECAR_SOCKET: sockPath } : {}),
      },
    });

    const bypassSandbox = this.disableSandbox || shouldBypassOsSandbox(this.manifest.runtime.permissions);
    const wrapped: WrappedSandboxSpawn = wrapCommandWithOsSandbox(
      resolvedEntry.command,
      resolvedEntry.args,
      {
        enabled: !bypassSandbox,
        safetyMode: this.manifest.runtime.permissions.includes("fs:data") ? "workspace_write" : "readonly",
        protectSensitivePaths: true,
        allowedWriteDirs: this.manifest.runtime.permissions.includes("fs:data") ? [this.dataDir] : [],
        networkPolicy: resolveNetworkPolicy(this.manifest.runtime.permissions),
      },
    );

    const child = spawnRuntime(wrapped.command, wrapped.args, {
      cwd: this.dataDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.proc = child;
    this.initialized = false;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (rawLine) => {
      if (!rawLine || Buffer.byteLength(rawLine, "utf8") > MAX_RPC_LINE_BYTES) return;
      this.handleStdoutLine(rawLine);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const msg = redactSecretText(chunk.toString("utf8").trim(), this.knownSecrets);
      if (msg) this.onLog?.(this.manifest.slug, "debug", msg.slice(0, 600));
    });

    child.once("error", (err) => {
      this.lastError = err.message;
      this.failAllPending(new Error(`插件进程错误：${err.message}`));
    });

    child.once("exit", (code, signal) => {
      const wasRunning = this.proc === child;
      if (wasRunning) {
        this.proc = null;
        this.initialized = false;
      }
      if (!this.stopping) {
        this.lastError = `插件进程意外退出（code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}）`;
        this.failAllPending(new Error(this.lastError));
      } else {
        this.failAllPending(new Error("插件已停止。"));
      }
    });

    try {
      await this.sendRpcInternal("plugin.initialize", {
        protocolVersion: PLUGIN_PROTOCOL_VERSION,
        slug: this.manifest.slug,
        packageDir: this.packageDir,
        dataDir: this.dataDir,
        permissions: this.manifest.runtime.permissions,
        locale: this.locale,
        ...(sockPath ? { sidecarSocketPath: sockPath } : {}),
      }, INITIALIZE_TIMEOUT_MS);
      this.initialized = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      await this.stop({ preserveDetachedSidecar: true });
      throw err;
    }
  }

  private handleStdoutLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    // Response to host -> plugin request
    if (typeof msg.id === "number" && !("method" in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: unknown; code?: unknown };
        const message = typeof errObj.message === "string" ? errObj.message : "插件调用失败";
        pending.reject(new Error(redactSecretText(message, this.knownSecrets)));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Request from plugin -> host (with id)
    if (typeof msg.id === "number" && typeof msg.method === "string") {
      const reqId = msg.id;
      const method = msg.method;
      const params = (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params))
        ? (msg.params as Record<string, unknown>)
        : {};
      if (!this.onHostRequest) {
        this.writeFrame({ jsonrpc: "2.0", id: reqId, error: { code: -32601, message: `Unsupported host method: ${method}` } });
        return;
      }
      void Promise.resolve(this.onHostRequest(this.manifest.slug, method, params))
        .then((result) => {
          this.writeFrame({ jsonrpc: "2.0", id: reqId, result: result ?? null });
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          this.writeFrame({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message } });
        });
      return;
    }

    // Notification from plugin -> host (no id)
    if (typeof msg.method === "string") {
      const params = (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params))
        ? (msg.params as Record<string, unknown>)
        : {};
      if (msg.method === "plugin.log") {
        const level = typeof params.level === "string" ? params.level : "info";
        const text = typeof params.message === "string" ? redactSecretText(params.message, this.knownSecrets) : "";
        if (text) this.onLog?.(this.manifest.slug, level, text);
        return;
      }
      if (msg.method === "plugin.event") {
        const eventName = typeof params.event === "string" ? params.event : "message";
        this.onEvent?.({
          pluginSlug: this.manifest.slug,
          event: eventName,
          payload: params.payload ?? null,
          timestamp: Date.now(),
        });
      }
    }
  }

  private writeFrame(payload: Record<string, unknown>): void {
    const child = this.proc;
    if (!child || child.killed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    } catch {
      // Ignore broken pipe during shutdown
    }
  }

  private sendRpcInternal<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const child = this.proc;
    if (!child || child.killed || child.exitCode !== null) {
      return Promise.reject(new Error(`插件「${this.manifest.slug}」未运行。`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`插件「${this.manifest.slug}」方法 ${method} 超时（>${timeoutMs}ms）。`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.writeFrame({ jsonrpc: "2.0", id, method, params });
    });
  }

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    await this.ensureStarted();
    return this.sendRpcInternal<T>(method, params, timeoutMs);
  }

  private failAllPending(error: Error): void {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(error);
      this.pending.delete(id);
    }
  }

  async stop(options?: { preserveDetachedSidecar?: boolean }): Promise<void> {
    this.stopping = true;
    const child = this.proc;
    this.initialized = false;

    if (child && !child.killed && child.exitCode === null) {
      try {
        this.writeFrame({ jsonrpc: "2.0", id: this.nextId++, method: "plugin.shutdown", params: { preserveDetachedSidecar: Boolean(options?.preserveDetachedSidecar) } });
      } catch { /* ignore */ }
      this.proc = null;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        child.once("exit", finish);
        const timer = setTimeout(() => {
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
          const force = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
            finish();
          }, 800);
          force.unref?.();
        }, Math.min(STOP_GRACE_MS, 1_000));
        timer.unref?.();
      });
    }

    this.failAllPending(new Error("插件已停止。"));

    const sidecar = this.sidecarProc;
    const isDetached = Boolean(this.manifest.runtime.sidecar?.detached);
    if (sidecar && !(options?.preserveDetachedSidecar && isDetached)) {
      this.sidecarProc = null;
      if (!sidecar.killed && sidecar.exitCode === null && sidecar.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try { sidecar.kill("SIGKILL"); } catch { /* already stopped */ }
          }, 800);
          const deadline = setTimeout(() => finish(), 1_600);
          const finish = () => {
            clearTimeout(timer);
            clearTimeout(deadline);
            sidecar.off("close", finish);
            resolve();
          };
          sidecar.once("close", finish);
          try {
            if (!sidecar.kill("SIGTERM")) finish();
          } catch {
            finish();
          }
        });
      }
    }
  }
}
