import { managedNpmNodeEntry, spawnRuntime, windowsExecutable } from "../runtime-command.ts";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import * as net from "node:net";
import { delimiter, dirname, extname, join, sep } from "node:path";
import { createInterface } from "node:readline";
import type {
  ConnectorPlatform,
  ConnectorSecretPayload,
  ConnectorSidecarSource,
  ConnectorSidecarStatus,
  PlatformEndpointConfig,
} from "../connectors/types.ts";
import { CAPABILITY_PREFLIGHT_RPC_CODE, CapabilityPreflightError } from "./capability-mcp-plan.ts";
import { redactSecretText } from "../micro-tool-runner.ts";
import { wrapCommandWithOsSandbox, type OsSandboxNetworkPolicy, type WrappedSandboxSpawn } from "../os-sandbox.ts";
import { extendedEnv, resolveExecutable } from "../runtime-adapter.ts";
import type {
  KeylinePluginManifest,
  KeylinePluginPermission,
  KeylinePluginSidecarSpec,
  PluginLocale,
  PluginRuntimeEvent,
} from "./types.ts";

export const PLUGIN_PROTOCOL_VERSION = 1;
const MAX_RPC_LINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const INITIALIZE_TIMEOUT_MS = 12_000;
const STOP_GRACE_MS = 3_000;
const SAFE_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const FORBIDDEN_SIDECAR_COMMANDS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "csh", "tcsh", "ksh",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
  "sudo", "su", "doas", "osascript", "eval", "exec",
]);

export function safeRelativePackagePath(raw: string): boolean {
  if (!raw || raw.length > 240 || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    return false;
  }
  const parts = raw.split("/");
  if (parts.length > 10) return false;
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && /^[a-zA-Z0-9._-]+$/.test(seg));
}

export function resolveNetworkPolicy(permissions: readonly KeylinePluginPermission[]): OsSandboxNetworkPolicy {
  if (permissions.includes("net:all")) return "allow";
  if (permissions.includes("net:localhost")) return "localhost_only";
  return "deny";
}

export function shouldBypassOsSandbox(permissions: readonly KeylinePluginPermission[]): boolean {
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

export function sidecarManagedToolsDir(dataDir: string): string {
  return join(dataDir, "sidecar-tools");
}

export function sidecarManagedBinDir(dataDir: string): string {
  return join(sidecarManagedToolsDir(dataDir), "node_modules", ".bin");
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

export function collectSecretValues(secrets?: Record<string, unknown>): Set<string> {
  const set = new Set<string>();
  if (!secrets) return set;
  for (const val of Object.values(secrets)) {
    if (typeof val === "string" && val.trim().length >= 6) {
      set.add(val.trim());
    }
  }
  return set;
}

export function buildSanitizedPluginEnv(params: {
  slug: string;
  platform?: ConnectorPlatform;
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
  if (params.platform) env.KEYLINE_PLUGIN_PLATFORM = params.platform;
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

export function resolveExecutableEntry(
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

export interface ResolvedSidecarExecutable {
  found: boolean;
  command: string;
  argsPrefix: string[];
  source?: ConnectorSidecarSource;
  resolvedPath?: string;
}

export function resolveSidecarExecutable(
  packageDir: string,
  dataDir: string,
  rawCommand: string,
  nodePath: string,
): ResolvedSidecarExecutable {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    throw new Error("托管 Sidecar 缺少 command 字段。");
  }
  if (trimmed.includes("/")) {
    if (!safeRelativePackagePath(trimmed)) {
      throw new Error(`托管 Sidecar 相对路径非法：${trimmed}`);
    }
    try {
      const entry = resolveExecutableEntry(packageDir, trimmed, nodePath);
      return {
        found: true,
        command: entry.command,
        argsPrefix: entry.args,
        source: "bundled",
        resolvedPath: entry.args[0] ?? entry.command,
      };
    } catch {
      return { found: false, command: trimmed, argsPrefix: [] };
    }
  }
  const base = trimmed.toLowerCase().replace(/\.(cmd|bat|exe)$/i, "");
  if (!SAFE_COMMAND_NAME_RE.test(trimmed) || FORBIDDEN_SIDECAR_COMMANDS.has(base)) {
    throw new Error(`安全策略拒绝托管 Sidecar 命令：${trimmed}`);
  }
  const managedBin = sidecarManagedBinDir(dataDir);
  const stem = join(managedBin, trimmed);
  const candidate = process.platform === "win32"
    ? windowsExecutable(stem, isExecutableFile)
    : isExecutableFile(stem) ? stem : undefined;
  if (candidate) {
    const entry = managedNpmNodeEntry(candidate);
    return {
      found: true,
      command: entry ? nodePath : candidate,
      argsPrefix: entry ? [entry] : [],
      source: "managed",
      resolvedPath: candidate,
    };
  }
  const onHost = resolveExecutable(trimmed);
  if (onHost) {
    return { found: true, command: onHost, argsPrefix: [], source: "host", resolvedPath: onHost };
  }
  return { found: false, command: trimmed, argsPrefix: [] };
}

export async function probeUnixSocket(socketPath: string, timeoutMs = 600): Promise<boolean> {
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

export async function probeHttpHealth(url: string, timeoutMs = 1_500, loopbackOnly = false): Promise<boolean> {
  try {
    if (!/^https?:\/\/\S+$/i.test(url)) return false;
    const parsed = new URL(url);
    if (loopbackOnly && !["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(url, { method: "GET", signal: ctrl.signal });
      return res.status >= 200 && res.status < 500;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

export function resolveSidecarSocketPathFor(
  spec: KeylinePluginSidecarSpec | undefined,
  slug: string,
  dataDir: string,
  packageDir: string,
): string | undefined {
  const raw = spec?.socketPath;
  if (!raw) return undefined;
  const expanded = expandPluginTemplate(raw, { dataDir, packageDir });
  // macOS sockaddr_un.sun_path is strictly limited to 104 bytes; fall back to a
  // deterministic short socket path in /tmp keyed by SHA-256(slug + dataDir).
  if (process.platform !== "win32" && Buffer.byteLength(expanded, "utf8") > 88) {
    const hash = createHash("sha256").update(`${slug}\0${dataDir}`).digest("hex").slice(0, 14);
    return join("/tmp", `kl-p-${hash}.sock`);
  }
  return expanded;
}

export interface ManagedSidecarSupervisorOptions {
  spec: KeylinePluginSidecarSpec;
  permissions: readonly KeylinePluginPermission[];
  slug: string;
  platform?: ConnectorPlatform;
  packageDir: string;
  dataDir: string;
  nodePath?: string;
  disableSandbox?: boolean;
  locale?: PluginLocale;
  knownSecrets?: Set<string>;
  onLog?: (level: string, message: string) => void;
}

/**
 * Unified supervisor for optional managed or detached sidecar processes across
 * all Keyline plugins (both connector sidecars like `wx serve` and workspace
 * daemons like `keyline-pty-daemon`).
 */
export class ManagedSidecarSupervisor {
  private readonly spec: KeylinePluginSidecarSpec;
  private readonly permissions: readonly KeylinePluginPermission[];
  private readonly slug: string;
  private readonly platform?: ConnectorPlatform;
  private readonly packageDir: string;
  private readonly dataDir: string;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private readonly knownSecrets: Set<string>;
  private locale: PluginLocale;
  private readonly onLog?: (level: string, message: string) => void;

  private child: ChildProcess | null = null;
  private sandbox: WrappedSandboxSpawn | null = null;
  private startingPromise: Promise<{ started: boolean; alreadyRunning: boolean; socketPath?: string; resolvedPath?: string }> | null = null;
  private active = false;
  private startedAt?: number;
  private restartCount = 0;
  private lastError?: string;
  private restartTimer?: NodeJS.Timeout;
  private lastConfig?: PlatformEndpointConfig;
  private adoptedExternal = false;

  constructor(options: ManagedSidecarSupervisorOptions) {
    this.spec = options.spec;
    this.permissions = options.permissions;
    this.slug = options.slug;
    this.platform = options.platform;
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.locale = options.locale ?? "zh-CN";
    this.knownSecrets = options.knownSecrets ?? new Set<string>();
    this.onLog = options.onLog;
  }

  setLocale(locale: PluginLocale): void {
    this.locale = locale;
  }

  resolveSocketPath(): string | undefined {
    return resolveSidecarSocketPathFor(this.spec, this.slug, this.dataDir, this.packageDir);
  }

  getPid(): number | undefined {
    const proc = this.child;
    return proc && !proc.killed && proc.exitCode === null && proc.signalCode === null ? proc.pid : undefined;
  }

  shouldRunForConfig(config?: PlatformEndpointConfig): boolean {
    if (!this.permissions.includes("process:sidecar")) return false;
    if (this.spec.toggleConfigKey) {
      const val = config?.[this.spec.toggleConfigKey];
      if (typeof val === "boolean") return val;
      return this.spec.autoStart !== false;
    }
    return this.spec.autoStart !== false;
  }

  async isAlive(config?: PlatformEndpointConfig): Promise<boolean> {
    const sockPath = this.resolveSocketPath();
    if (sockPath && await probeUnixSocket(sockPath)) {
      return true;
    }
    if (this.spec.healthcheckUrl) {
      const url = expandPluginTemplate(this.spec.healthcheckUrl, {
        dataDir: this.dataDir,
        packageDir: this.packageDir,
        sidecarSocket: sockPath,
        config: config ?? this.lastConfig,
      }).trim();
      if (url && await probeHttpHealth(url, 1_500, !this.platform)) return true;
    }
    return this.getPid() !== undefined || this.adoptedExternal;
  }

  getStatus(): ConnectorSidecarStatus {
    const probe = resolveSidecarExecutable(this.packageDir, this.dataDir, this.spec.command, this.nodePath);
    const pid = this.getPid();
    return {
      configured: true,
      running: Boolean(pid) || this.adoptedExternal,
      installed: probe.found,
      ...(probe.source ? { source: probe.source } : {}),
      ...(probe.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
      canAutoInstall: Boolean(this.spec.install && !(process.platform === "win32" && this.spec.install.manager === "homebrew")),
      ...(this.spec.install ? {
        installManager: this.spec.install.manager,
        installPackage: this.spec.install.packageName,
        ...(this.spec.install.description ? { installDescription: this.spec.install.description } : {}),
      } : {}),
      ...(pid ? { pid } : {}),
      command: this.spec.command,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      restartCount: this.restartCount,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async ensureStarted(config?: PlatformEndpointConfig): Promise<{ started: boolean; alreadyRunning: boolean; socketPath?: string; resolvedPath?: string }> {
    if (config !== undefined && !this.shouldRunForConfig(config)) {
      return { started: false, alreadyRunning: false };
    }
    if (!this.permissions.includes("process:sidecar")) {
      throw new Error(`插件「${this.slug}」未声明 process:sidecar 权限。`);
    }
    this.lastConfig = config ?? this.lastConfig;
    const sockPath = this.resolveSocketPath();
    if (this.getPid() !== undefined) {
      return { started: true, alreadyRunning: true, ...(sockPath ? { socketPath: sockPath } : {}) };
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }
    this.startingPromise = (async () => {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

      if (sockPath && await probeUnixSocket(sockPath)) {
        this.active = true;
        this.adoptedExternal = true;
        this.startedAt = this.startedAt ?? Date.now();
        this.lastError = undefined;
        return { started: true, alreadyRunning: true, socketPath: sockPath };
      }

      const healthUrl = this.spec.healthcheckUrl
        ? expandPluginTemplate(this.spec.healthcheckUrl, {
          dataDir: this.dataDir,
          packageDir: this.packageDir,
          sidecarSocket: sockPath,
          config: this.lastConfig,
        }).trim()
        : "";

      if (healthUrl && await probeHttpHealth(healthUrl, 1_500, !this.platform)) {
        this.active = true;
        this.adoptedExternal = true;
        this.startedAt = this.startedAt ?? Date.now();
        this.lastError = undefined;
        this.onLog?.("info", `Sidecar healthcheck already reachable at ${healthUrl}; attaching to existing service.`);
        return { started: true, alreadyRunning: true, ...(sockPath ? { socketPath: sockPath } : {}) };
      }

      this.adoptedExternal = false;
      this.active = true;
      const resolvedPath = await this.spawnOnce(this.lastConfig, sockPath, healthUrl);
      return {
        started: true,
        alreadyRunning: false,
        ...(sockPath ? { socketPath: sockPath } : {}),
        ...(resolvedPath ? { resolvedPath } : {}),
      };
    })().finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  private async spawnOnce(
    config: PlatformEndpointConfig | undefined,
    sockPath: string | undefined,
    healthUrl: string,
  ): Promise<string | undefined> {
    if (!this.active) return undefined;
    const resolved = resolveSidecarExecutable(this.packageDir, this.dataDir, this.spec.command, this.nodePath);
    if (!resolved.found || !resolved.resolvedPath) {
      const installHint = this.spec.install
        ? `请先点击「一键安装 ${this.spec.command}（${this.spec.install.packageName}）」，或关闭自动托管改用 Attach 模式连接已有服务。`
        : "请先安装对应 CLI 后重试，或关闭自动托管改用 Attach 模式连接已有服务。";
      const friendly = `未在本机找到托管服务命令「${this.spec.command}」，${installHint}`;
      this.lastError = friendly;
      throw new Error(friendly);
    }
    const vars = { dataDir: this.dataDir, packageDir: this.packageDir, sidecarSocket: sockPath, config };
    const expandedArgs = [
      ...resolved.argsPrefix,
      ...(this.spec.args ?? []).map((arg) => expandPluginTemplate(arg, vars)),
    ];
    const expandedEnv: Record<string, string> = {
      KEYLINE_LOCALE: this.locale,
      KEYLINE_PLUGIN_HOST_PID: String(process.pid),
      ...(sockPath ? { KEYLINE_SIDECAR_SOCKET: sockPath } : {}),
    };
    if (this.spec.env) {
      for (const [k, v] of Object.entries(this.spec.env)) {
        expandedEnv[k] = expandPluginTemplate(v, vars);
      }
    }
    const env = buildSanitizedPluginEnv({
      slug: this.slug,
      platform: this.platform,
      packageDir: this.packageDir,
      dataDir: this.dataDir,
      extraEnv: expandedEnv,
    });

    const isDetached = Boolean(this.spec.detached);
    const bypassSandbox = this.disableSandbox || isDetached || shouldBypassOsSandbox(this.permissions);
    const sandbox = wrapCommandWithOsSandbox(resolved.command, expandedArgs, {
      enabled: !bypassSandbox,
      safetyMode: this.permissions.includes("fs:data") ? "workspace_write" : "readonly",
      protectSensitivePaths: true,
      allowedWriteDirs: this.permissions.includes("fs:data") ? [this.dataDir] : [],
      networkPolicy: resolveNetworkPolicy(this.permissions),
    });

    const child = spawnRuntime(sandbox.command, sandbox.args, {
      cwd: this.dataDir,
      env,
      shell: false,
      detached: isDetached,
      stdio: isDetached ? "ignore" : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.sandbox = sandbox;
    this.startedAt = Date.now();
    this.lastError = undefined;

    let earlyExitError: Error | null = null;
    let lastStderrSnippet = "";
    if (isDetached) {
      child.unref();
    } else {
      child.stderr?.on("data", (chunk: Buffer) => {
        const msg = redactSecretText(chunk.toString("utf8").trim(), this.knownSecrets);
        if (msg) {
          lastStderrSnippet = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 240) ?? lastStderrSnippet;
          this.onLog?.("stderr", `[sidecar] ${msg.slice(0, 500)}`);
        }
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        const msg = redactSecretText(chunk.toString("utf8").trim(), this.knownSecrets);
        if (msg) {
          this.onLog?.("info", `[sidecar] ${msg.slice(0, 500)}`);
        }
      });
    }

    child.on("error", (err) => {
      const errCode = (err as NodeJS.ErrnoException).code;
      const friendly = errCode === "ENOENT"
        ? `未在本机找到托管服务命令「${this.spec.command}」，请先安装对应 CLI 后重试，或关闭自动托管改用 Attach 模式连接已有服务。`
        : redactSecretText(err.message, this.knownSecrets);
      this.lastError = friendly;
      earlyExitError = new Error(friendly);
      this.onLog?.("error", `[sidecar] spawn error: ${friendly}`);
    });

    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      sandbox.cleanup();
      if (this.sandbox === sandbox) this.sandbox = null;
      if (!this.active || isDetached) return;
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? -1}`;
      this.lastError = lastStderrSnippet
        ? `托管服务异常退出（${reason}）：${lastStderrSnippet}`
        : `托管服务异常退出（${reason}）`;
      earlyExitError = new Error(this.lastError);
      if (this.spec.restartPolicy !== "never") {
        this.restartCount += 1;
        const delayMs = Math.min(30_000, 1_000 * Math.pow(2, Math.min(this.restartCount - 1, 5)));
        this.restartTimer = setTimeout(() => {
          this.restartTimer = undefined;
          if (!this.active) return;
          void this.spawnOnce(this.lastConfig, sockPath, healthUrl).catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
          });
        }, delayMs);
        this.restartTimer.unref?.();
      }
    });

    const startupTimeout = Math.max(1_000, Math.min(this.spec.startupTimeoutMs ?? 10_000, 30_000));
    if (sockPath) {
      const deadline = Date.now() + startupTimeout;
      while (Date.now() < deadline) {
        if (!this.active) return resolved.resolvedPath;
        if (earlyExitError) throw earlyExitError;
        if (await probeUnixSocket(sockPath, 250)) return resolved.resolvedPath;
        await new Promise((r) => setTimeout(r, 120));
      }
      if (earlyExitError) throw earlyExitError;
      throw new Error(`Sidecar 启动超时（>${startupTimeout}ms）。`);
    }
    if (healthUrl) {
      const deadline = Date.now() + startupTimeout;
      while (Date.now() < deadline) {
        if (!this.active) return resolved.resolvedPath;
        if (earlyExitError) throw earlyExitError;
        if (await probeHttpHealth(healthUrl, 300, !this.platform)) return resolved.resolvedPath;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (earlyExitError) throw earlyExitError;
      throw new Error(`托管服务（${this.spec.command}）在 ${Math.round(startupTimeout / 1000)}s 内未通过健康检查：${healthUrl}`);
    }
    await new Promise((r) => setTimeout(r, 160));
    if (earlyExitError) throw earlyExitError;
    if (!isDetached && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error("Sidecar stopped before initialization.");
    }
    return resolved.resolvedPath;
  }

  async stop(options?: { preserveDetachedSidecar?: boolean }): Promise<void> {
    this.active = false;
    this.adoptedExternal = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const isDetached = Boolean(this.spec.detached);
    const child = this.child;
    const sandbox = this.sandbox;
    if (options?.preserveDetachedSidecar && isDetached) {
      return;
    }
    this.child = null;
    this.sandbox = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      sandbox?.cleanup();
      return;
    }
    await new Promise<void>((resolveStop) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        clearTimeout(deadline);
        sandbox?.cleanup();
        resolveStop();
      };
      child.once("close", done);
      child.once("exit", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already stopped */ }
      }, Math.min(STOP_GRACE_MS, 1_500));
      const deadline = setTimeout(done, STOP_GRACE_MS + 1_000);
      killTimer.unref?.();
      deadline.unref?.();
    });
  }
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type PluginProtocolMode = "unified" | "legacy-connector";
export type PluginNotificationHandler = (method: string, params: Record<string, unknown>) => Promise<void> | void;

export interface PluginProcessHostOptions {
  manifest: KeylinePluginManifest;
  packageDir: string;
  dataDir: string;
  platform?: ConnectorPlatform;
  protocolMode?: PluginProtocolMode;
  cwdMode?: "dataDir" | "packageDir";
  autoStartSidecar?: boolean;
  idleTimeoutMs?: number;
  nodePath?: string;
  disableSandbox?: boolean;
  locale?: PluginLocale;
  onEvent?: (event: PluginRuntimeEvent) => void;
  onLog?: (slug: string, level: string, message: string) => void;
  onHostRequest?: (slug: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  onNotification?: PluginNotificationHandler;
}

/**
 * Unified out-of-process stdio JSON-RPC 2.0 plugin host.
 *
 * Powers every executable Keyline plugin (connectors, workspace extensions,
 * execution backends, background runtimes, island widgets, legacy tool bridges)
 * with consistent OS sandboxing, secret redaction, bidirectional Host RPC,
 * lease-based idle reaping, and unified sidecar supervision.
 */
export class PluginProcessHost {
  readonly manifest: KeylinePluginManifest;
  readonly packageDir: string;
  readonly dataDir: string;
  private readonly platform?: ConnectorPlatform;
  private readonly protocolMode: PluginProtocolMode;
  private readonly cwdMode: "dataDir" | "packageDir";
  private readonly autoStartSidecar: boolean;
  private readonly idleTimeoutMs?: number;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private locale: PluginLocale;
  private readonly onEvent?: (event: PluginRuntimeEvent) => void;
  private readonly onLog?: (slug: string, level: string, message: string) => void;
  private readonly onHostRequest?: (slug: string, method: string, params: Record<string, unknown>) => Promise<unknown>;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private procSandbox: WrappedSandboxSpawn | null = null;
  private procClosed: Promise<void> = Promise.resolve();
  private sidecar?: ManagedSidecarSupervisor;
  private startPromise: Promise<void> | null = null;
  private initialized = false;
  private stopping = false;
  private nextId = 1;
  private lastError?: string;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly knownSecrets = new Set<string>();
  private readonly notificationListeners = new Set<PluginNotificationHandler>();
  private readonly exitListeners = new Set<(err: Error) => void>();
  private readonly leases = new Set<string>();
  private idleTimer?: ReturnType<typeof setTimeout>;

  constructor(options: PluginProcessHostOptions) {
    this.manifest = options.manifest;
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    this.platform = options.platform;
    this.protocolMode = options.protocolMode ?? "unified";
    this.cwdMode = options.cwdMode ?? "dataDir";
    this.autoStartSidecar = options.autoStartSidecar ?? true;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.locale = options.locale ?? "zh-CN";
    this.onEvent = options.onEvent;
    this.onLog = options.onLog;
    this.onHostRequest = options.onHostRequest;
    if (options.onNotification) this.notificationListeners.add(options.onNotification);
    if (this.manifest.runtime.sidecar) {
      this.sidecar = new ManagedSidecarSupervisor({
        spec: this.manifest.runtime.sidecar,
        permissions: this.manifest.runtime.permissions,
        slug: this.manifest.slug,
        platform: this.platform,
        packageDir: this.packageDir,
        dataDir: this.dataDir,
        nodePath: this.nodePath,
        disableSandbox: this.disableSandbox,
        locale: this.locale,
        knownSecrets: this.knownSecrets,
        onLog: (level, message) => this.onLog?.(this.manifest.slug, level, message),
      });
    }
  }

  getLocale(): PluginLocale {
    return this.locale;
  }

  setLocale(locale: PluginLocale): void {
    this.locale = locale;
    this.sidecar?.setLocale(locale);
    if (this.isRunning()) {
      this.notify("plugin.localeChanged", { locale });
    }
  }

  registerSecrets(secrets?: ConnectorSecretPayload | Record<string, unknown>): void {
    for (const value of collectSecretValues(secrets)) {
      this.knownSecrets.add(value);
    }
  }

  redact(text: string): string {
    return redactSecretText(text, this.knownSecrets);
  }

  addNotificationListener(listener: PluginNotificationHandler): () => void {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  removeNotificationListener(listener: PluginNotificationHandler): void {
    this.notificationListeners.delete(listener);
  }

  onExit(listener: (err: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  acquireLease(id: string): void {
    this.leases.add(id);
    this.clearIdleTimer();
  }

  releaseLease(id: string): void {
    this.leases.delete(id);
    this.scheduleIdleStopIfEligible();
  }

  hasActiveLeases(): boolean {
    return this.leases.size > 0;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleStopIfEligible(): void {
    this.clearIdleTimer();
    if (!this.idleTimeoutMs || this.idleTimeoutMs <= 0) return;
    if (this.manifest.runtime.startOnEnable) return;
    if (this.leases.size > 0 || this.pending.size > 0 || !this.isRunning()) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.leases.size === 0 && this.pending.size === 0 && this.isRunning()) {
        void this.stop({ preserveDetachedSidecar: true }).catch(() => {});
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  isRunning(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && this.initialized);
  }

  isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  resolveSidecarSocketPath(): string | undefined {
    return resolveSidecarSocketPathFor(this.manifest.runtime.sidecar, this.manifest.slug, this.dataDir, this.packageDir);
  }

  async isSidecarAlive(): Promise<boolean> {
    return this.sidecar ? this.sidecar.isAlive() : false;
  }

  getSidecarPid(): number | undefined {
    return this.sidecar?.getPid();
  }

  getSidecarStatus(): ConnectorSidecarStatus | undefined {
    return this.sidecar?.getStatus();
  }

  async ensureSidecarStarted(config?: PlatformEndpointConfig): Promise<{ started: boolean; alreadyRunning: boolean; socketPath?: string; resolvedPath?: string }> {
    if (!this.sidecar) return { started: false, alreadyRunning: false };
    if (this.stopping) throw new Error("Plugin stopped while starting its sidecar.");
    return this.sidecar.ensureStarted(config);
  }

  async ensureStarted(): Promise<void> {
    this.clearIdleTimer();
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
    if (this.autoStartSidecar && sidecarSpec && sidecarSpec.autoStart !== false) {
      try {
        await this.ensureSidecarStarted();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(this.manifest.slug, "warn", `Sidecar 自动启动未就绪：${msg}`);
        if (this.manifest.runtime.startOnEnable) throw err;
      }
    }

    if (this.stopping) throw new Error("Plugin stopped while starting.");
    const resolvedEntry = resolveExecutableEntry(this.packageDir, this.manifest.runtime.entry, this.nodePath);
    const sockPath = this.resolveSidecarSocketPath();
    const env = buildSanitizedPluginEnv({
      slug: this.manifest.slug,
      platform: this.platform,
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
      cwd: this.cwdMode === "packageDir" ? this.packageDir : this.dataDir,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.proc = child;
    this.procSandbox = wrapped;
    this.initialized = false;
    this.procClosed = new Promise<void>((resolve) => {
      child.once("close", () => {
        wrapped.cleanup();
        if (this.procSandbox === wrapped) this.procSandbox = null;
        resolve();
      });
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (rawLine) => {
      if (!rawLine || !rawLine.trim()) return;
      if (Buffer.byteLength(rawLine, "utf8") > MAX_RPC_LINE_BYTES) {
        this.onLog?.(this.manifest.slug, "error", "插件返回的单帧消息超出 20 MiB 限制，已忽略。");
        return;
      }
      this.handleStdoutLine(rawLine);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const msg = this.redact(chunk.toString("utf8").trim());
      if (msg) this.onLog?.(this.manifest.slug, "stderr", msg.slice(0, 800));
    });

    const notifyExit = (err: Error) => {
      for (const listener of [...this.exitListeners]) {
        try { listener(err); } catch { /* ignore */ }
      }
    };

    child.once("error", (err) => {
      const msg = `插件进程错误：${this.redact(err.message)}`;
      this.lastError = msg;
      const error = new Error(msg);
      this.failAllPending(error);
      notifyExit(error);
    });

    child.once("exit", (code, signal) => {
      const wasRunning = this.proc === child;
      if (wasRunning) {
        this.proc = null;
        this.initialized = false;
      }
      this.clearIdleTimer();
      const err = !this.stopping
        ? new Error(`插件进程意外退出（code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}）`)
        : new Error("插件已停止。");
      if (!this.stopping) this.lastError = err.message;
      this.failAllPending(err);
      notifyExit(err);
    });

    try {
      const initMethod = this.protocolMode === "legacy-connector" ? "initialize" : "plugin.initialize";
      await this.sendRpcInternal(initMethod, {
        protocolVersion: PLUGIN_PROTOCOL_VERSION,
        schemaVersion: this.manifest.schemaVersion,
        slug: this.manifest.slug,
        ...(this.platform ? { platform: this.platform } : {}),
        packageDir: this.packageDir,
        dataDir: this.dataDir,
        permissions: this.manifest.runtime.permissions,
        locale: this.locale,
        ...(sockPath ? { sidecarSocketPath: sockPath } : {}),
      }, INITIALIZE_TIMEOUT_MS);
      this.initialized = true;
      this.scheduleIdleStopIfEligible();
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
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      if (this.protocolMode === "legacy-connector") {
        this.onLog?.(this.manifest.slug, "warn", `忽略扩展非 JSON stdout 输出：${this.redact(line.slice(0, 200))}`);
      }
      return;
    }

    // Response to host -> plugin request
    if (typeof msg.id === "number" && !("method" in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: unknown; code?: unknown };
        const message = typeof errObj.message === "string" ? errObj.message : "插件调用失败";
        if (errObj.code === CAPABILITY_PREFLIGHT_RPC_CODE) {
          pending.reject(new CapabilityPreflightError(this.redact(message)));
        } else {
          pending.reject(new Error(this.redact(message)));
        }
      } else {
        pending.resolve(msg.result);
      }
      this.scheduleIdleStopIfEligible();
      return;
    }

    // Request from plugin -> host (with numeric or string JSON-RPC 2.0 id)
    if ((typeof msg.id === "number" || typeof msg.id === "string") && typeof msg.method === "string") {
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
          this.writeFrame({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: this.redact(message) } });
        });
      return;
    }

    // Notification from plugin -> host (no id)
    if (typeof msg.method === "string") {
      const params = (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params))
        ? (msg.params as Record<string, unknown>)
        : {};
      if (msg.method === "plugin.log" || msg.method === "log") {
        const level = typeof params.level === "string" ? params.level : "info";
        const text = typeof params.message === "string" ? this.redact(params.message).slice(0, 1000) : "";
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
      for (const listener of [...this.notificationListeners]) {
        void Promise.resolve(listener(msg.method, params)).catch((err) => {
          this.onLog?.(this.manifest.slug, "error", `处理插件通知 ${msg.method} 失败：${this.redact(err instanceof Error ? err.message : String(err))}`);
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

  notify(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  private sendRpcInternal<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const child = this.proc;
    if (!child || child.killed || child.exitCode !== null || !child.stdin.writable) {
      return Promise.reject(new Error(`插件「${this.manifest.slug}」未运行。`));
    }
    this.clearIdleTimer();
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.scheduleIdleStopIfEligible();
        reject(new Error(`插件「${this.manifest.slug}」方法 ${method} 超时（>${timeoutMs}ms）。`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      child.stdin.write(line, "utf8", (err) => {
        if (err) {
          const item = this.pending.get(id);
          if (item) {
            clearTimeout(item.timer);
            this.pending.delete(id);
          }
          this.scheduleIdleStopIfEligible();
          reject(new Error(`写入插件 stdin 失败：${this.redact(err.message)}`));
        }
      });
    });
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    return this.sendRpcInternal<T>(method, params, timeoutMs);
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
    this.clearIdleTimer();
    const child = this.proc;
    const closedPromise = this.procClosed;
    this.initialized = false;

    if (child && !child.killed && child.exitCode === null) {
      if (this.protocolMode === "unified") {
        try {
          this.writeFrame({
            jsonrpc: "2.0",
            id: this.nextId++,
            method: "plugin.shutdown",
            params: { preserveDetachedSidecar: Boolean(options?.preserveDetachedSidecar) },
          });
        } catch { /* ignore */ }
      } else {
        try { child.stdin.end(); } catch { /* ignore */ }
      }
      this.proc = null;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          clearTimeout(hardTimer);
          resolve();
        };
        void closedPromise.then(finish);
        const termDelay = this.protocolMode === "unified" ? Math.min(STOP_GRACE_MS, 1_000) : 0;
        const termTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGTERM"); } catch { /* ignore */ }
          }
        }, termDelay);
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          }
        }, termDelay + 1_200);
        const hardTimer = setTimeout(finish, termDelay + 2_500);
        termTimer.unref?.();
        killTimer.unref?.();
        hardTimer.unref?.();
      });
    } else if (this.procSandbox) {
      this.procSandbox.cleanup();
      this.procSandbox = null;
    }

    this.failAllPending(new Error("插件已停止。"));
    if (this.sidecar) {
      await this.sidecar.stop({ preserveDetachedSidecar: options?.preserveDetachedSidecar });
    }
  }
}
