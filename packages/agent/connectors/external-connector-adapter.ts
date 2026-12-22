import { managedNpmNodeEntry, spawnRuntime, windowsExecutable } from "../runtime-command.ts";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, extname, join, sep } from "node:path";
import { createInterface } from "node:readline";
import { redactSecretText } from "../micro-tool-runner.ts";
import { resourceId as canonicalResourceId } from "../plugins/resource-id.ts";
import { wrapCommandWithOsSandbox, type OsSandboxNetworkPolicy, type WrappedSandboxSpawn } from "../os-sandbox.ts";
import { extendedEnv, resolveExecutable } from "../runtime-adapter.ts";
import type {
  KeylinePluginManifest,
  KeylinePluginPermission,
  KeylinePluginSidecarSpec,
  PluginLocale,
} from "../plugins/types.ts";
import type {
  ConnectorCapabilities,
  ConnectorCardActionEvent,
  ConnectorEndpointStatus,
  ConnectorPlatform,
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorPluginQrBeginInput,
  ConnectorPluginQrBeginResult,
  ConnectorPluginQrPollResult,
  ConnectorSecretPayload,
  ConnectorSidecarSource,
  ConnectorSidecarStatus,
  ConnectorSourceKind,
  ConnectorVerifyResult,
  DiscoveredExternalChat,
  DownloadedAttachment,
  ExternalConnectorPlatform,
  FetchedExternalMessage,
  InboundAttachment,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
  PlatformEndpointConfig,
  PluginConnectorContribution,
} from "./types.ts";

const PROTOCOL_VERSION = 1;
const MAX_LINE_BYTES = 20 * 1024 * 1024; // 20 MiB (supports up to 16 MiB media base64 payloads)
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const INITIALIZE_TIMEOUT_MS = 12_000;
const STOP_GRACE_MS = 3_000;
const SAFE_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const FORBIDDEN_SIDECAR_COMMANDS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "csh", "tcsh", "ksh",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
  "sudo", "su", "doas", "osascript", "eval", "exec",
]);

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

function expandTemplateString(
  template: string,
  vars: { dataDir: string; packageDir: string; config?: PlatformEndpointConfig },
): string {
  return template.replace(/\$\{(KEYLINE_PLUGIN_DATA_DIR|KEYLINE_PLUGIN_DIR|config\.[a-zA-Z0-9_.-]+)\}/g, (_match, expr: string) => {
    if (expr === "KEYLINE_PLUGIN_DATA_DIR") return vars.dataDir;
    if (expr === "KEYLINE_PLUGIN_DIR") return vars.packageDir;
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

function buildSanitizedExtensionEnv(params: {
  slug: string;
  platform: ExternalConnectorPlatform;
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
  env.KEYLINE_PLUGIN_PLATFORM = params.platform;
  env.KEYLINE_PLUGIN_DIR = params.packageDir;
  env.KEYLINE_PLUGIN_DATA_DIR = params.dataDir;
  env.KEYLINE_PLUGIN_PROTOCOL_VERSION = String(PROTOCOL_VERSION);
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
    throw new Error(`连接器扩展入口路径非法：${entryRelPath}`);
  }
  const resolvedRoot = realpathSync(packageDir);
  const candidate = join(resolvedRoot, entryRelPath);
  if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink()) {
    throw new Error(`连接器扩展入口文件不存在或为符号链接：${entryRelPath}`);
  }
  const fullPath = realpathSync(candidate);
  if (!fullPath.startsWith(resolvedRoot + sep) || !lstatSync(fullPath).isFile()) {
    throw new Error(`连接器扩展入口路径越界：${entryRelPath}`);
  }
  const ext = extname(fullPath).toLowerCase();
  if (ext === ".mjs" || ext === ".js" || ext === ".cjs") {
    return { command: nodePath, args: [fullPath] };
  }
  if (ext === ".py") {
    return { command: process.platform === "win32" ? "python" : "python3", args: [fullPath] };
  }
  const mode = lstatSync(fullPath).mode;
  if (process.platform !== "win32" && (mode & 0o111) === 0) {
    throw new Error(`连接器扩展入口二进制缺少可执行权限：${entryRelPath}`);
  }
  return { command: fullPath, args: [] };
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
  // Package-relative executable or script (contains '/')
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
  // 1. Prefer Keyline-managed isolated sidecar tool installation under <dataDir>/sidecar-tools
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
  // 2. Fallback to host login-shell PATH / standard developer bin directories
  const onHost = resolveExecutable(trimmed);
  if (onHost) {
    return { found: true, command: onHost, argsPrefix: [], source: "host", resolvedPath: onHost };
  }
  return { found: false, command: trimmed, argsPrefix: [] };
}

function collectSecretValues(secrets?: ConnectorSecretPayload): Set<string> {
  const set = new Set<string>();
  if (!secrets) return set;
  for (const val of Object.values(secrets)) {
    if (typeof val === "string" && val.trim().length >= 6) {
      set.add(val.trim());
    }
  }
  return set;
}

function sanitizeInboundEvent(
  raw: unknown,
  platform: ExternalConnectorPlatform,
  endpointId: string,
): NormalizedInboundEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const externalEventId = typeof obj.externalEventId === "string" ? obj.externalEventId.trim() : "";
  const externalChatId = typeof obj.externalChatId === "string" ? obj.externalChatId.trim() : "";
  const text = typeof obj.text === "string" ? obj.text : "";
  const attachments = Array.isArray(obj.attachments) ? (obj.attachments as InboundAttachment[]) : undefined;
  if (!externalEventId || !externalChatId || (!text.trim() && (!attachments || attachments.length === 0))) {
    return null;
  }
  const rawSourceKind = String(obj.sourceKind ?? "peer_dm");
  const sourceKind: ConnectorSourceKind =
    rawSourceKind === "owner_dm"
    || rawSourceKind === "peer_dm"
    || rawSourceKind === "group"
    || rawSourceKind === "forum_thread"
    || rawSourceKind === "feed"
      ? rawSourceKind
      : "peer_dm";
  const rawSenderType = obj.senderType;
  const senderType: "user" | "bot" | "app" | undefined =
    rawSenderType === "user" || rawSenderType === "bot" || rawSenderType === "app"
      ? rawSenderType
      : "user";
  const ts = typeof obj.timestamp === "number" && Number.isFinite(obj.timestamp) && obj.timestamp > 0
    ? obj.timestamp
    : Date.now();
  const mentions = Array.isArray(obj.mentions) ? (obj.mentions as NormalizedInboundEvent["mentions"]) : [];

  return {
    ...(sourceKind === "feed" && typeof obj.sourceId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(obj.sourceId)
      ? {
          sourceId: obj.sourceId,
          ...(typeof obj.resourceId === "string" && obj.resourceId.length <= 240 ? { resourceId: obj.resourceId } : {}),
          ...(typeof obj.resourceVersion === "number" && Number.isSafeInteger(obj.resourceVersion)
            ? { resourceVersion: obj.resourceVersion } : {}),
          ...(obj.filters && typeof obj.filters === "object" && !Array.isArray(obj.filters) ? {
            filters: Object.fromEntries(Object.entries(obj.filters).slice(0,32).filter(([key, value]) =>
              /^[A-Za-z0-9._-]{1,64}$/.test(key) && (Array.isArray(value) ? value : [value]).length <= 100 &&
              (Array.isArray(value) ? value : [value]).every(item => typeof item === "string" && item.length <= 512))),
          } : {}),
        } : {}),
    externalEventId: externalEventId.slice(0, 240),
    ...(typeof obj.externalMessageId === "string" && obj.externalMessageId.trim()
      ? { externalMessageId: obj.externalMessageId.trim().slice(0, 240) }
      : { externalMessageId: externalEventId.slice(0, 240) }),
    // Security invariant: force platform and endpointId to prevent spoofing another connector
    platform,
    endpointId,
    sourceKind,
    externalChatId: externalChatId.slice(0, 240),
    ...(typeof obj.externalThreadId === "string" && obj.externalThreadId.trim()
      ? { externalThreadId: obj.externalThreadId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.rootMessageId === "string" && obj.rootMessageId.trim()
      ? { rootMessageId: obj.rootMessageId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.parentMessageId === "string" && obj.parentMessageId.trim()
      ? { parentMessageId: obj.parentMessageId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.externalTitle === "string" && obj.externalTitle.trim()
      ? { externalTitle: obj.externalTitle.trim().slice(0, 200) }
      : {}),
    ...(typeof obj.senderOpenId === "string" && obj.senderOpenId.trim()
      ? { senderOpenId: obj.senderOpenId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.senderCanonicalId === "string" && obj.senderCanonicalId.trim()
      ? { senderCanonicalId: obj.senderCanonicalId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.senderUserId === "string" && obj.senderUserId.trim()
      ? { senderUserId: obj.senderUserId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.senderName === "string" && obj.senderName.trim()
      ? { senderName: obj.senderName.trim().slice(0, 120) }
      : {}),
    ...(senderType ? { senderType } : {}),
    text: text.slice(0, 64_000),
    ...(attachments && attachments.length > 0 ? { attachments: attachments.slice(0, 10) } : {}),
    ...(obj.rawContent !== undefined ? { rawContent: obj.rawContent } : {}),
    mentions,
    mentionsBotSelf: Boolean(obj.mentionsBotSelf),
    mentionsAll: Boolean(obj.mentionsAll),
    ...(obj.replyContext && typeof obj.replyContext === "object" && !Array.isArray(obj.replyContext)
      ? { replyContext: obj.replyContext as Record<string, unknown> }
      : {}),
    ...(typeof obj.sourceUrl === "string" && obj.sourceUrl.trim()
      ? { sourceUrl: obj.sourceUrl.trim().slice(0, 2048) }
      : {}),
    timestamp: ts,
  };
}

/**
 * Supervises an optional long-running managed sidecar process declared by a connector plugin
 * (e.g. `wx serve` for agent-wechat). Enforces OS sandboxing, healthcheck readiness,
 * exponential crash backoff, and clean shutdown on endpoint stop or Keyline exit.
 */
export class ManagedSidecarSupervisor {
  private readonly spec: KeylinePluginSidecarSpec;
  private readonly permissions: readonly KeylinePluginPermission[];
  private readonly slug: string;
  private readonly platform: ExternalConnectorPlatform;
  private readonly packageDir: string;
  private readonly dataDir: string;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private locale: PluginLocale;
  private readonly onLog?: (level: string, message: string) => void;

  private child: ChildProcessWithoutNullStreams | null = null;
  private sandbox: WrappedSandboxSpawn | null = null;
  private startingPromise: Promise<void> | null = null;
  private active = false;
  private startedAt?: number;
  private restartCount = 0;
  private lastError?: string;
  private restartTimer?: NodeJS.Timeout;
  private lastConfig?: PlatformEndpointConfig;
  private adoptedExternal = false;

  constructor(options: {
    spec: KeylinePluginSidecarSpec;
    permissions: readonly KeylinePluginPermission[];
    slug: string;
    platform: ExternalConnectorPlatform;
    packageDir: string;
    dataDir: string;
    nodePath?: string;
    disableSandbox?: boolean;
    locale?: PluginLocale;
    onLog?: (level: string, message: string) => void;
  }) {
    this.spec = options.spec;
    this.permissions = options.permissions;
    this.slug = options.slug;
    this.platform = options.platform;
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.locale = options.locale ?? "zh-CN";
    this.onLog = options.onLog;
  }

  setLocale(locale: PluginLocale): void {
    this.locale = locale;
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

  getStatus(): ConnectorSidecarStatus {
    const probe = resolveSidecarExecutable(this.packageDir, this.dataDir, this.spec.command, this.nodePath);
    return {
      configured: true,
      running: Boolean(this.child && !this.child.killed && this.child.exitCode === null) || this.adoptedExternal,
      installed: probe.found,
      ...(probe.source ? { source: probe.source } : {}),
      ...(probe.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
      canAutoInstall: Boolean(this.spec.install && !(process.platform === "win32" && this.spec.install.manager === "homebrew")),
      ...(this.spec.install ? {
        installManager: this.spec.install.manager,
        installPackage: this.spec.install.packageName,
        ...(this.spec.install.description ? { installDescription: this.spec.install.description } : {}),
      } : {}),
      ...(this.child?.pid ? { pid: this.child.pid } : {}),
      command: this.spec.command,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      restartCount: this.restartCount,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private async probeHealth(url: string): Promise<boolean> {
    if (!/^https?:\/\/\S+$/i.test(url)) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    try {
      const res = await fetch(url, { method: "GET", signal: controller.signal });
      return res.status >= 200 && res.status < 500;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureStarted(config?: PlatformEndpointConfig): Promise<void> {
    if (!this.shouldRunForConfig(config)) {
      return;
    }
    this.lastConfig = config;
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }
    this.startingPromise = (async () => {
      mkdirSync(this.dataDir, { recursive: true });

      const healthUrl = this.spec.healthcheckUrl
        ? expandTemplateString(this.spec.healthcheckUrl, {
          dataDir: this.dataDir,
          packageDir: this.packageDir,
          config,
        }).trim()
        : "";

      // If an instance is already listening on the healthcheck endpoint (e.g. user launched it manually),
      // adopt it cleanly instead of failing with EADDRINUSE.
      if (healthUrl && await this.probeHealth(healthUrl)) {
        this.active = true;
        this.adoptedExternal = true;
        this.startedAt = this.startedAt ?? Date.now();
        this.lastError = undefined;
        this.onLog?.("info", `Sidecar healthcheck already reachable at ${healthUrl}; attaching to existing service.`);
        return;
      }

      this.adoptedExternal = false;
      this.active = true;
      await this.spawnOnce(config, healthUrl);
    })().finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  private async spawnOnce(config: PlatformEndpointConfig | undefined, healthUrl: string): Promise<void> {
    if (!this.active) return;
    const resolved = resolveSidecarExecutable(this.packageDir, this.dataDir, this.spec.command, this.nodePath);
    if (!resolved.found) {
      const installHint = this.spec.install
        ? `请先点击「一键安装 ${this.spec.command}（${this.spec.install.packageName}）」，或关闭自动托管改用 Attach 模式连接已有服务。`
        : "请先安装对应 CLI 后重试，或关闭自动托管改用 Attach 模式连接已有服务。";
      const friendly = `未在本机找到托管服务命令「${this.spec.command}」，${installHint}`;
      this.lastError = friendly;
      throw new Error(friendly);
    }
    const expandedArgs = [
      ...resolved.argsPrefix,
      ...(this.spec.args ?? []).map((arg) =>
        expandTemplateString(arg, { dataDir: this.dataDir, packageDir: this.packageDir, config })),
    ];
    const expandedEnv: Record<string, string> = { KEYLINE_LOCALE: this.locale };
    if (this.spec.env) {
      for (const [k, v] of Object.entries(this.spec.env)) {
        expandedEnv[k] = expandTemplateString(v, { dataDir: this.dataDir, packageDir: this.packageDir, config });
      }
    }

    const env = buildSanitizedExtensionEnv({
      slug: this.slug,
      platform: this.platform,
      packageDir: this.packageDir,
      dataDir: this.dataDir,
      extraEnv: expandedEnv,
    });

    const sandbox = wrapCommandWithOsSandbox(resolved.command, expandedArgs, {
      enabled: !this.disableSandbox,
      safetyMode: this.permissions.includes("fs:data") ? "workspace_write" : "readonly",
      protectSensitivePaths: true,
      allowedWriteDirs: this.permissions.includes("fs:data") ? [this.dataDir] : [],
      networkPolicy: resolveNetworkPolicy(this.permissions),
    });

    const child = spawnRuntime(sandbox.command, sandbox.args, {
      cwd: this.dataDir,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.sandbox = sandbox;
    this.startedAt = Date.now();
    this.lastError = undefined;

    let earlyExitError: Error | null = null;
    let lastStderrSnippet = "";
    child.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) {
        lastStderrSnippet = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 240) ?? lastStderrSnippet;
        this.onLog?.("stderr", `[sidecar] ${msg.slice(0, 500)}`);
      }
    });
    child.stdout.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) {
        this.onLog?.("info", `[sidecar] ${msg.slice(0, 500)}`);
      }
    });

    child.on("error", (err) => {
      const errCode = (err as NodeJS.ErrnoException).code;
      const friendly = errCode === "ENOENT"
        ? `未在本机找到托管服务命令「${this.spec.command}」，请先安装对应 CLI 后重试，或关闭自动托管改用 Attach 模式连接已有服务。`
        : err.message;
      this.lastError = friendly;
      earlyExitError = new Error(friendly);
      this.onLog?.("error", `[sidecar] spawn error: ${friendly}`);
    });

    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }
      sandbox.cleanup();
      if (this.sandbox === sandbox) {
        this.sandbox = null;
      }
      if (!this.active) return;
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
          void this.spawnOnce(this.lastConfig, healthUrl).catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
          });
        }, delayMs);
        this.restartTimer.unref?.();
      }
    });

    const startupTimeout = Math.max(1_000, Math.min(this.spec.startupTimeoutMs ?? 10_000, 30_000));
    if (healthUrl) {
      const deadline = Date.now() + startupTimeout;
      while (Date.now() < deadline) {
        if (!this.active) return;
        if (earlyExitError) throw earlyExitError;
        if (await this.probeHealth(healthUrl)) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (earlyExitError) throw earlyExitError;
      throw new Error(`托管服务（${this.spec.command}）在 ${Math.round(startupTimeout / 1000)}s 内未通过健康检查：${healthUrl}`);
    } else {
      // Wait briefly to detect immediate ENOENT / crash
      await new Promise((r) => setTimeout(r, 180));
      if (earlyExitError) throw earlyExitError;
    }
  }

  async stop(): Promise<void> {
    this.active = false;
    this.adoptedExternal = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const child = this.child;
    this.child = null;
    const sandbox = this.sandbox;
    this.sandbox = null;
    if (!child || child.exitCode !== null) {
      sandbox?.cleanup();
      return;
    }
    await new Promise<void>((resolveStop) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        sandbox?.cleanup();
        resolveStop();
      };
      child.once("exit", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, STOP_GRACE_MS);
      killTimer.unref?.();
    });
  }
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

type NotificationHandler = (method: string, params: Record<string, unknown>) => Promise<void> | void;

/**
 * Single out-of-process stdio JSON-RPC 2.0 worker speaking NDJSON over stdin/stdout.
 */
class StdioJsonRpcWorker {
  private readonly child: ChildProcessWithoutNullStreams;
  readonly whenClosed: Promise<void>;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly secretSet = new Set<string>();
  private readonly onNotification?: NotificationHandler;
  private readonly onLog?: (level: string, message: string) => void;
  private nextId = 1;
  private closed = false;
  private termination?: Promise<void>;
  private exitError: Error | null = null;
  private readonly exitListeners = new Set<(err: Error) => void>();

  constructor(options: {
    manifest: KeylinePluginManifest;
    platform: ExternalConnectorPlatform;
    packageDir: string;
    dataDir: string;
    nodePath: string;
    disableSandbox: boolean;
    locale?: PluginLocale;
    onNotification?: NotificationHandler;
    onLog?: (level: string, message: string) => void;
  }) {
    this.onNotification = options.onNotification;
    this.onLog = options.onLog;
    mkdirSync(options.dataDir, { recursive: true });

    const entry = resolveExecutableEntry(options.packageDir, options.manifest.runtime.entry, options.nodePath);
    const env = buildSanitizedExtensionEnv({
      slug: options.manifest.slug,
      platform: options.platform,
      packageDir: options.packageDir,
      dataDir: options.dataDir,
      extraEnv: { KEYLINE_LOCALE: options.locale ?? "zh-CN" },
    });

    const sandbox = wrapCommandWithOsSandbox(entry.command, entry.args, {
      enabled: !options.disableSandbox,
      safetyMode: options.manifest.runtime.permissions.includes("fs:data") ? "workspace_write" : "readonly",
      protectSensitivePaths: true,
      allowedWriteDirs: options.manifest.runtime.permissions.includes("fs:data") ? [options.dataDir] : [],
      networkPolicy: resolveNetworkPolicy(options.manifest.runtime.permissions),
    });

    this.child = spawnRuntime(sandbox.command, sandbox.args, {
      cwd: options.packageDir,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.whenClosed = new Promise((resolve) => {
      this.child.once("close", () => {
        sandbox.cleanup();
        resolve();
      });
    });

    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line || !line.trim()) return;
      if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
        this.onLog?.("error", "扩展返回的单帧消息超出 20 MiB 限制，已忽略。");
        return;
      }
      let packet: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        packet = parsed as Record<string, unknown>;
      } catch {
        this.onLog?.("warn", `忽略扩展非 JSON stdout 输出：${this.redact(line.slice(0, 200))}`);
        return;
      }

      if (typeof packet.id === "number" && (packet.result !== undefined || packet.error !== undefined)) {
        const pending = this.pending.get(packet.id);
        if (!pending) return;
        this.pending.delete(packet.id);
        clearTimeout(pending.timer);
        if (packet.error && typeof packet.error === "object") {
          const errObj = packet.error as { message?: unknown; code?: unknown };
          const msg = this.redact(String(errObj.message ?? "扩展调用失败"));
          pending.reject(new Error(msg));
        } else {
          pending.resolve(packet.result);
        }
        return;
      }

      if (typeof packet.method === "string") {
        const params = packet.params && typeof packet.params === "object" && !Array.isArray(packet.params)
          ? (packet.params as Record<string, unknown>)
          : {};
        if (packet.method === "log") {
          const level = String(params.level ?? "info");
          const msg = this.redact(String(params.message ?? "")).slice(0, 1000);
          if (msg) this.onLog?.(level, msg);
          return;
        }
        void Promise.resolve(this.onNotification?.(packet.method, params)).catch((err) => {
          this.onLog?.("error", `处理扩展通知 ${packet.method} 失败：${this.redact(err instanceof Error ? err.message : String(err))}`);
        });
      }
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = this.redact(chunk.toString("utf8").trim());
      if (text) this.onLog?.("stderr", text.slice(0, 800));
    });

    const handleTermination = (err: Error) => {
      if (this.closed) return;
      this.closed = true;
      this.exitError = err;
      for (const [id, pending] of this.pending.entries()) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(err);
      }
      for (const listener of this.exitListeners) {
        listener(err);
      }
      this.exitListeners.clear();
    };

    this.child.on("error", (err) => {
      handleTermination(new Error(`连接器扩展进程启动失败：${this.redact(err.message)}`));
    });
    this.child.on("exit", (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code ?? -1}`;
      handleTermination(new Error(`连接器扩展进程已退出（${reason}）`));
    });
  }

  registerSecrets(secrets?: ConnectorSecretPayload) {
    for (const s of collectSecretValues(secrets)) {
      this.secretSet.add(s);
    }
  }

  redact(text: string): string {
    return redactSecretText(text, this.secretSet);
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.killed;
  }

  onExit(listener: (err: Error) => void): () => void {
    if (this.closed) {
      listener(this.exitError ?? new Error("连接器扩展进程已退出"));
      return () => {};
    }
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  call<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<T> {
    if (this.closed || !this.child.stdin.writable) {
      return Promise.reject(this.exitError ?? new Error("连接器扩展进程未运行。"));
    }
    const id = this.nextId;
    this.nextId += 1;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`连接器扩展方法 ${method} 调用超时（${Math.round(timeoutMs / 1000)}s）。`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.child.stdin.write(line, "utf8", (err) => {
        if (err) {
          const pending = this.pending.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
          }
          reject(new Error(`写入连接器扩展 stdin 失败：${this.redact(err.message)}`));
        }
      });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`, "utf8");
    } catch {
      // Ignore broken pipe during shutdown
    }
  }

  async initialize(meta: { slug: string; platform: ExternalConnectorPlatform; packageDir: string; dataDir: string; locale: PluginLocale }): Promise<void> {
    await this.call("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      slug: meta.slug,
      platform: meta.platform,
      packageDir: meta.packageDir,
      dataDir: meta.dataDir,
      locale: meta.locale,
    }, INITIALIZE_TIMEOUT_MS);
  }

  terminate(): Promise<void> {
    this.termination ??= this.stop().catch((error) => {
      this.termination = undefined;
      throw error;
    });
    return this.termination;
  }

  private async stop(): Promise<void> {
    this.closed = true;
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error("连接器扩展已停止。"));
    }
    this.exitListeners.clear();

    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }

    const signal = (name: NodeJS.Signals) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      try { this.child.kill(name); } catch { /* Wait for the close event or timeout. */ }
    };
    signal("SIGTERM");
    const killTimer = setTimeout(() => signal("SIGKILL"), STOP_GRACE_MS);
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      closeTimer = setTimeout(() => reject(new Error("连接器扩展进程未能退出。")), STOP_GRACE_MS * 2);
    });
    try {
      await Promise.race([this.whenClosed, timeout]);
    } finally {
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
    }
  }
}

interface EndpointRuntimeSession {
  worker: StdioJsonRpcWorker;
  sidecar?: ManagedSidecarSupervisor;
}

interface QrSessionWorker {
  worker: StdioJsonRpcWorker;
  sidecar?: ManagedSidecarSupervisor;
  expiresAt: number;
}

export interface ExternalConnectorAdapterOptions {
  manifest: KeylinePluginManifest;
  connector: PluginConnectorContribution;
  platform: ExternalConnectorPlatform;
  packageDir: string;
  dataDir: string;
  nodePath?: string;
  disableSandbox?: boolean;
  locale?: PluginLocale;
  onLog?: (slug: string, level: string, message: string) => void;
}

/**
 * Generic out-of-process ConnectorPlugin adapter.
 * Bridges any `.kplugin` connector contribution speaking NDJSON JSON-RPC 2.0 over stdio
 * (and optional managed sidecar) into Keyline's ConnectorManager.
 */
export class ExternalConnectorPluginAdapter implements ConnectorPlugin {
  readonly platform: ExternalConnectorPlatform;
  label: string;
  readonly capabilities: ConnectorCapabilities;
  readonly remoteCards?: ConnectorPlugin["remoteCards"];

  private readonly manifest: KeylinePluginManifest;
  private readonly connectorId: string;
  private readonly packageDir: string;
  private readonly dataDir: string;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private locale: PluginLocale;
  private readonly onLog?: (slug: string, level: string, message: string) => void;
  private readonly liveSessions = new Map<string, EndpointRuntimeSession>();
  private readonly qrSessions = new Map<string, QrSessionWorker>();
  private readonly sidecarsByEndpoint = new Map<string, ManagedSidecarSupervisor>();
  private readonly workers = new Set<StdioJsonRpcWorker>();
  private disposed = false;

  constructor(options: ExternalConnectorAdapterOptions) {
    this.manifest = options.manifest;
    this.connectorId = options.connector.id ?? "default";
    this.platform = options.platform;
    this.label = options.manifest.name;
    this.capabilities = {
      ...options.connector.capabilities,
      role: options.connector.role,
    };
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.locale = options.locale ?? "zh-CN";
    this.onLog = options.onLog;

    if (this.capabilities.supportsRemoteApproval && this.capabilities.outbound.supportsInteractiveCard) {
      // Give the provider enough to render its native buttons, never the approval detail.
      this.remoteCards = {
        approval: ({ approval, shortCode, state }) => ({
          kind: "approval", approvalId: approval.id, shortCode, state,
          options: (approval.options ?? []).map(({ id, label, tone }) => ({ id, label, tone })),
        }),
      };
    }

    // Bind optional ConnectorPlugin hooks dynamically according to declared capabilities
    if (this.capabilities.ingestion.includes("push_ws")) {
      this.startStream = this.startStreamImpl.bind(this);
    }
    if (this.capabilities.ingestion.includes("pull_poll")) {
      this.poll = this.pollImpl.bind(this);
    } else if (this.eventSources().some(e => e.delivery.includes("webhook"))) {
      // Run the inbox scheduler even for push-only connectors. No poll RPC is sent.
      this.poll = async () => [];
    }
    if (this.capabilities.outbound.canReply || this.capabilities.outbound.canSendProactive) {
      this.send = this.sendImpl.bind(this);
      this.updateMessage = this.updateMessageImpl.bind(this);
    }
    if (this.capabilities.supportsMediaDownload !== false) {
      this.downloadAttachment = this.downloadAttachmentImpl.bind(this);
    }
    if (this.capabilities.supportsChatDiscovery) {
      this.listChats = this.listChatsImpl.bind(this);
      this.getChatTitle = this.getChatTitleImpl.bind(this);
      this.syncChatMembers = this.syncChatMembersImpl.bind(this);
    }
    this.fetchMessage = this.fetchMessageImpl.bind(this);
    if (this.capabilities.outbound.supportsThreads) {
      this.fetchThreadMessages = this.fetchThreadMessagesImpl.bind(this);
    }
    if (this.capabilities.supportsTypingIndicator) {
      this.beginTypingIndicator = this.beginTypingIndicatorImpl.bind(this);
      this.endTypingIndicator = this.endTypingIndicatorImpl.bind(this);
    }
    if (this.capabilities.supportsQrOnboarding) {
      this.beginQrOnboarding = this.beginQrOnboardingImpl.bind(this);
      this.pollQrOnboarding = this.pollQrOnboardingImpl.bind(this);
      this.cancelQrOnboarding = this.cancelQrOnboardingImpl.bind(this);
    }
  }

  startStream?: ConnectorPlugin["startStream"];
  poll?: ConnectorPlugin["poll"];
  send?: ConnectorPlugin["send"];
  updateMessage?: ConnectorPlugin["updateMessage"];
  downloadAttachment?: ConnectorPlugin["downloadAttachment"];
  fetchMessage?: ConnectorPlugin["fetchMessage"];
  fetchThreadMessages?: ConnectorPlugin["fetchThreadMessages"];
  listChats?: ConnectorPlugin["listChats"];
  syncChatMembers?: ConnectorPlugin["syncChatMembers"];
  getChatTitle?: ConnectorPlugin["getChatTitle"];
  beginTypingIndicator?: ConnectorPlugin["beginTypingIndicator"];
  endTypingIndicator?: ConnectorPlugin["endTypingIndicator"];
  beginQrOnboarding?: ConnectorPlugin["beginQrOnboarding"];
  pollQrOnboarding?: ConnectorPlugin["pollQrOnboarding"];
  cancelQrOnboarding?: ConnectorPlugin["cancelQrOnboarding"];

  setLocalizedLabel(label: string): void {
    if (label.trim()) this.label = label.trim();
  }

  setLocale(locale: PluginLocale): void {
    this.locale = locale;
    for (const sup of this.sidecarsByEndpoint.values()) {
      sup.setLocale(locale);
    }
    for (const session of this.liveSessions.values()) {
      if (session.worker.isAlive()) {
        session.worker.notify("plugin.localeChanged", { locale });
      }
    }
    for (const qr of this.qrSessions.values()) {
      if (qr.worker.isAlive()) {
        qr.worker.notify("plugin.localeChanged", { locale });
      }
    }
  }

  private getOrCreateSidecar(endpointKey: string): ManagedSidecarSupervisor | undefined {
    if (this.disposed) throw new Error("连接器扩展已停止。");
    const spec = this.manifest.runtime.sidecar;
    if (!spec || !this.manifest.runtime.permissions.includes("process:sidecar")) {
      return undefined;
    }
    let supervisor = this.sidecarsByEndpoint.get(endpointKey);
    if (!supervisor) {
      supervisor = new ManagedSidecarSupervisor({
        spec,
        permissions: this.manifest.runtime.permissions,
        slug: this.manifest.slug,
        platform: this.platform,
        packageDir: this.packageDir,
        dataDir: this.dataDir,
        nodePath: this.nodePath,
        disableSandbox: this.disableSandbox,
        locale: this.locale,
        onLog: (level, msg) => this.onLog?.(this.manifest.slug, level, msg),
      });
      this.sidecarsByEndpoint.set(endpointKey, supervisor);
    }
    return supervisor;
  }

  private async spawnInitializedWorker(
    secrets?: ConnectorSecretPayload,
    onNotification?: NotificationHandler,
  ): Promise<StdioJsonRpcWorker> {
    if (this.disposed) throw new Error("连接器扩展已停止。");
    const worker = new StdioJsonRpcWorker({
      manifest: this.manifest,
      platform: this.platform,
      packageDir: this.packageDir,
      dataDir: this.dataDir,
      nodePath: this.nodePath,
      disableSandbox: this.disableSandbox,
      locale: this.locale,
      onNotification,
      onLog: (level, msg) => this.onLog?.(this.manifest.slug, level, msg),
    });
    this.workers.add(worker);
    void worker.whenClosed.then(() => { this.workers.delete(worker); });
    worker.registerSecrets(secrets);
    try {
      await worker.initialize({
        slug: this.manifest.slug,
        platform: this.platform,
        packageDir: this.packageDir,
        dataDir: this.dataDir,
        locale: this.locale,
      });
      if (this.disposed) throw new Error("连接器扩展已停止。");
      return worker;
    } catch (err) {
      await worker.terminate();
      throw err;
    }
  }

  private serializeContext(ctx: ConnectorPluginContext): Record<string, unknown> {
    return {
      locale: this.locale,
      endpoint: {
        id: ctx.endpoint.id,
        platform: ctx.endpoint.platform,
        identityKind: ctx.endpoint.identityKind,
        label: ctx.endpoint.label,
        externalAppId: ctx.endpoint.externalAppId,
        externalActorId: ctx.endpoint.externalActorId,
        externalActorName: ctx.endpoint.externalActorName,
        config: ctx.endpoint.config,
      },
      secrets: ctx.secrets,
    };
  }

  private async callOnEndpoint<T>(
    ctx: ConnectorPluginContext,
    method: string,
    extraParams: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    const live = this.liveSessions.get(ctx.endpoint.id);
    if (live?.worker.isAlive()) {
      live.worker.registerSecrets(ctx.secrets);
      return live.worker.call<T>(method, { ...this.serializeContext(ctx), ...extraParams }, timeoutMs);
    }

    const worker = await this.spawnInitializedWorker(ctx.secrets, (notifMethod, params) => {
      if (notifMethod === "cursor.set" && typeof params.key === "string" && typeof params.value === "string") {
        ctx.setCursor(params.key, params.value);
      }
    });
    try {
      const sidecar = this.getOrCreateSidecar(ctx.endpoint.id);
      if (sidecar && sidecar.shouldRunForConfig(ctx.endpoint.config)) {
        await sidecar.ensureStarted(ctx.endpoint.config);
      }
      return await worker.call<T>(method, { ...this.serializeContext(ctx), ...extraParams }, timeoutMs);
    } finally {
      await worker.terminate();
    }
  }

  // Only reachable through a host-approved action. Unlike the generic plugin
  // process, this worker already holds the endpoint's credentials.
  async invokeCapability(ctx: ConnectorPluginContext, params: Record<string, unknown>): Promise<unknown> {
    return this.callOnEndpoint(ctx, "capability.invoke", { ...params, ...this.serializeContext(ctx) }, 30_000);
  }

  private eventSources() {
    const declarations = this.manifest.contributes;
    return (declarations.eventSources ?? []).filter(event => {
      const resource = declarations.resources?.find(r => r.id === event.resource);
      return declarations.accounts?.some(a => a.id === resource?.account && a.connectorId === this.connectorId);
    });
  }

  supportsWebhook(slug: string, sourceId: string): boolean {
    return this.manifest.slug === slug &&
      Boolean(this.eventSources().some((source) =>
        source.id === sourceId && source.delivery.includes("webhook")));
  }

  get usesCapabilityAccounts() { return this.manifest.schemaVersion >= 2; }

  async readWebhookEvent(ctx: ConnectorPluginContext, sourceId: string, resourceId: string, onUnavailable?:()=>void) {
    const source = this.eventSources().find(e => e.id === sourceId);
    if (!source?.delivery.includes("webhook")) throw new Error("未声明的事件来源。");
    const resource = this.manifest.contributes.resources?.find(r => r.id === source.resource);
    if (resource?.idFormat) resourceId = canonicalResourceId(resourceId, resource);
    // Older v2 packages expect the action's declared resource key on event.read.
    const legacyKey = !source.actionId && this.manifest.contributes.actions?.find(a =>
      a.resource === source.resource && a.risk === "read" && a.expose.includes("automation"))?.resourceKey;
    const response = await this.callOnEndpoint<{ event?: unknown; unavailable?: boolean }>(ctx, "event.read", {
      ...(legacyKey ? { [legacyKey]: resourceId } : {}), sourceId, resourceId,
    }, 30_000);
    if (response?.event === null) {
      if (response.unavailable !== false) onUnavailable?.();
      return null;
    }
    const event = sanitizeInboundEvent(response?.event, this.platform, ctx.endpoint.id);
    if (!event || event.sourceKind !== "feed" || (event.sourceId && event.sourceId !== sourceId)
        || (event.resourceId && canonicalResourceId(event.resourceId, resource) !== resourceId)) throw new Error("业务事件的来源或对象不匹配。");
    return { ...event, sourceId, resourceId };
  }

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const raw = await this.callOnEndpoint<Record<string, unknown>>(ctx, "verify", {}, 20_000);
    // Older personal-device manifests express the selected device as accountId.
    // Never accept a worker silently resolving a different logged-in account.
    const requested = ctx.endpoint.config.accountId;
    if (!this.usesCapabilityAccounts && this.capabilities.role === "im_chat" &&
        this.capabilities.identities.includes("user_oauth") && typeof requested === "string" &&
        requested.trim() && raw?.ok && raw.externalAppId !== requested.trim()) {
      return {ok:false, message:"插件返回的账号与所选账号不匹配。"};
    }
    return {
      ok: Boolean(raw?.ok),
      message: typeof raw?.message === "string" && raw.message.trim()
        ? raw.message.trim()
        : (raw?.ok ? `${this.label} 连接校验成功` : `${this.label} 连接校验失败`),
      ...(typeof raw?.externalAppId === "string" && raw.externalAppId.trim() ? { externalAppId: raw.externalAppId.trim() } : {}),
      ...(typeof raw?.externalActorId === "string" && raw.externalActorId.trim() ? { externalActorId: raw.externalActorId.trim() } : {}),
      ...(typeof raw?.externalActorName === "string" && raw.externalActorName.trim() ? { externalActorName: raw.externalActorName.trim() } : {}),
    };
  }

  private async startStreamImpl(
    ctx: ConnectorPluginContext,
    emit: (event: NormalizedInboundEvent) => Promise<void> | void,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const endpointId = ctx.endpoint.id;
    const sidecar = this.getOrCreateSidecar(endpointId);

    const worker = await this.spawnInitializedWorker(ctx.secrets, async (method, params) => {
      if (signal.aborted) return;
      if (method === "inbound.event") {
        const sanitized = sanitizeInboundEvent(params.event ?? params, this.platform, endpointId);
        if (sanitized) {
          await emit(sanitized);
        }
        return;
      }
      if (method === "status.changed") {
        const rawStatus = String(params.status ?? "");
        if (
          rawStatus === "idle"
          || rawStatus === "connecting"
          || rawStatus === "connected"
          || rawStatus === "reconnecting"
          || rawStatus === "error"
          || rawStatus === "disabled"
        ) {
          const detail = typeof params.detail === "string" ? worker.redact(params.detail) : undefined;
          ctx.onStatus?.(rawStatus as ConnectorEndpointStatus, detail);
        }
        return;
      }
      if (method === "chat.discovered") {
        const chatId = typeof params.externalChatId === "string" ? params.externalChatId.trim() : "";
        if (chatId) {
          const rawKind = String(params.sourceKind ?? "group");
          const sourceKind: DiscoveredExternalChat["sourceKind"] =
            rawKind === "owner_dm" || rawKind === "peer_dm" || rawKind === "group" ? rawKind : "group";
          await ctx.onChatDiscovered?.({
            externalChatId: chatId,
            ...(typeof params.title === "string" && params.title.trim() ? { title: params.title.trim() } : {}),
            sourceKind,
            ...(params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
              ? { metadata: params.metadata as Record<string, unknown> }
              : {}),
          });
        }
        return;
      }
      if (method === "cursor.set") {
        const key = typeof params.key === "string" ? params.key.trim() : "";
        const value = typeof params.value === "string" ? params.value : "";
        if (key) ctx.setCursor(key, value);
        return;
      }
      if (method === "card.action") {
        if (ctx.onCardAction) {
          const action: ConnectorCardActionEvent = {
            platform: this.platform,
            endpointId,
            actionValue: params.actionValue && typeof params.actionValue === "object" && !Array.isArray(params.actionValue)
              ? (params.actionValue as Record<string, unknown>)
              : {},
            ...(typeof params.eventId === "string" ? { eventId: params.eventId } : {}),
            ...(typeof params.actionTag === "string" ? { actionTag: params.actionTag } : {}),
            ...(typeof params.operatorOpenId === "string" ? { operatorOpenId: params.operatorOpenId } : {}),
            ...(typeof params.externalChatId === "string" ? { externalChatId: params.externalChatId } : {}),
            ...(typeof params.externalMessageId === "string" ? { externalMessageId: params.externalMessageId } : {}),
            ...(typeof params.externalThreadId === "string" ? { externalThreadId: params.externalThreadId } : {}),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
          };
          await ctx.onCardAction(action);
        }
      }
    });

    let session: EndpointRuntimeSession | null = null;
    let streamStarted = false;

    try {
      if (signal.aborted) return;
      if (sidecar && sidecar.shouldRunForConfig(ctx.endpoint.config)) {
        ctx.onStatus?.("connecting", `正在启动托管服务 ${this.manifest.runtime.sidecar?.command ?? ""}…`);
        await sidecar.ensureStarted(ctx.endpoint.config);
      }
      if (signal.aborted) return;
      session = { worker, sidecar };
      this.liveSessions.set(endpointId, session);
      ctx.onStatus?.("connecting");
      await worker.call("stream.start", {
        ...this.serializeContext(ctx),
        cursor: ctx.getCursor("stream_cursor"),
      }, 25_000);
      streamStarted = true;

      await new Promise<void>((resolveStream, rejectStream) => {
        if (signal.aborted) {
          resolveStream();
          return;
        }
        const offExit = worker.onExit((err) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            resolveStream();
          } else {
            rejectStream(err);
          }
        });
        const onAbort = () => {
          offExit();
          resolveStream();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      if (session && this.liveSessions.get(endpointId) === session) {
        this.liveSessions.delete(endpointId);
      }
      if (streamStarted && worker.isAlive()) {
        try {
          await worker.call("stream.stop", { endpointId }, 3_000);
        } catch {
          // ignore
        }
      }
      await worker.terminate();
    }
  }

  private async pollImpl(ctx: ConnectorPluginContext, signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    if (signal.aborted) return [];
    const res = await this.callOnEndpoint<{
      events?: unknown[];
      cardActions?: unknown[];
      cursors?: Record<string, string>;
      warnings?: unknown[];
    }>(ctx, "poll", {
      cursor: ctx.getCursor("poll_cursor"),
      pageCursor: ctx.getCursor("poll_page") ?? null,
    }, 30_000);
    if (signal.aborted) return [];
    if (this.remoteCards && ctx.onCardAction && Array.isArray(res?.cardActions)) {
      for (const raw of res.cardActions) {
        if (signal.aborted) return [];
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as Record<string, unknown>;
        const value = entry.actionValue as Record<string, unknown> | undefined;
        if (value?.kl_action !== "approval_resolve" || typeof value.approval_id !== "string" ||
            (value.status !== "approved" && value.status !== "rejected") ||
            typeof entry.operatorOpenId !== "string" || !entry.operatorOpenId ||
            typeof entry.externalChatId !== "string" || !entry.externalChatId ||
            typeof entry.externalMessageId !== "string" || !entry.externalMessageId) continue;
        await ctx.onCardAction({
          platform: this.platform, endpointId: ctx.endpoint.id, timestamp: Date.now(), actionTag: "button",
          operatorOpenId: entry.operatorOpenId, externalChatId: entry.externalChatId,
          externalMessageId: entry.externalMessageId,
          ...(typeof entry.externalThreadId === "string" ? { externalThreadId: entry.externalThreadId } : {}),
          ...(typeof entry.eventId === "string" ? { eventId: entry.eventId } : {}),
          actionValue: {
            kl_action: value.kl_action, approval_id: value.approval_id, status: value.status,
            ...(typeof value.option_id === "string" ? { option_id: value.option_id } : {}),
          },
        });
      }
    }
    if (Array.isArray(res?.warnings) && res.warnings.length) {
      const warnings = res.warnings.filter((w): w is string => typeof w === "string").slice(0, 5);
      if (warnings.length) ctx.onPollWarning?.(warnings.join(" · ").slice(0, 400));
    }
    if (res?.cursors && typeof res.cursors === "object") {
      for (const [k, v] of Object.entries(res.cursors)) {
        if (typeof v === "string") ctx.setCursor(k, v);
      }
    }
    const rawEvents = Array.isArray(res?.events) ? res.events : [];
    const events: NormalizedInboundEvent[] = [];
    for (const raw of rawEvents) {
      const sanitized = sanitizeInboundEvent(raw, this.platform, ctx.endpoint.id);
      if (sanitized && sanitized.sourceKind === "feed" && this.manifest.schemaVersion >= 2) {
        const eligible = this.eventSources().filter(e => e.delivery.includes("poll"));
        if (!sanitized.sourceId && eligible.length === 1) sanitized.sourceId = eligible[0].id;
        if ((sanitized.sourceId || eligible.length) && !eligible.some(e => e.id === sanitized.sourceId)) {
          throw new Error("未声明或无法确定轮询事件来源。");
        }
      }
      if (sanitized) events.push(sanitized);
      else if (this.manifest.schemaVersion >= 2) throw new Error("连接器返回无效的轮询事件，未推进游标。");
    }
    return events;
  }

  private async sendImpl(
    ctx: ConnectorPluginContext,
    target: OutboundTarget,
    message: OutboundMessage,
  ): Promise<{ externalMessageId: string; chunksSent: number }> {
    const res = await this.callOnEndpoint<{ ok?: boolean; externalMessageId?: string; chunksSent?: number }>(
      ctx,
      "send",
      { target, message },
      30_000,
    );
    const id = typeof res?.externalMessageId === "string" ? res.externalMessageId.trim() : "";
    const count = res?.chunksSent;
    if (res?.ok === false || (count !== undefined && (!Number.isSafeInteger(count) || count < 1))) {
      throw new Error("插件未确认发出消息，请核对发送记录。");
    }
    if (!id && res?.ok !== true && count === undefined) {
      throw new Error("缺少发送回执，结果未知，请先核对原会话。");
    }
    // Legacy workers may acknowledge a send without returning a remote ID.
    return { externalMessageId: id, chunksSent: count ?? 1 };
  }

  private async updateMessageImpl(
    ctx: ConnectorPluginContext,
    externalMessageId: string,
    message: OutboundMessage,
  ): Promise<void> {
    await this.callOnEndpoint(ctx, "updateMessage", { externalMessageId, message }, 20_000);
  }

  private async downloadAttachmentImpl(
    ctx: ConnectorPluginContext,
    attachment: InboundAttachment,
  ): Promise<DownloadedAttachment | null> {
    const res = await this.callOnEndpoint<DownloadedAttachment | null>(
      ctx,
      "downloadAttachment",
      { attachment },
      45_000,
    );
    if (!res || typeof res !== "object" || typeof res.base64 !== "string") return null;
    return {
      name: typeof res.name === "string" && res.name.trim() ? res.name.trim() : (attachment.name || "attachment"),
      mime: typeof res.mime === "string" && res.mime.trim() ? res.mime.trim() : (attachment.mime || "application/octet-stream"),
      base64: res.base64,
      sizeBytes: typeof res.sizeBytes === "number" && res.sizeBytes > 0
        ? res.sizeBytes
        : Buffer.byteLength(res.base64, "base64"),
    };
  }

  private async fetchMessageImpl(
    ctx: ConnectorPluginContext,
    externalMessageId: string,
    options?: { externalChatId?: string; sourceKind?: ConnectorSourceKind },
  ): Promise<FetchedExternalMessage | null> {
    try {
      const res = await this.callOnEndpoint<FetchedExternalMessage | null>(
        ctx,
        "fetchMessage",
        { externalMessageId, options },
        15_000,
      );
      return res && typeof res === "object" ? res : null;
    } catch {
      return null;
    }
  }

  private async fetchThreadMessagesImpl(
    ctx: ConnectorPluginContext,
    externalThreadId: string,
    options?: { externalChatId?: string; limit?: number },
  ): Promise<FetchedExternalMessage[]> {
    try {
      const res = await this.callOnEndpoint<FetchedExternalMessage[]>(
        ctx,
        "fetchThreadMessages",
        { externalThreadId, options },
        20_000,
      );
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  private async listChatsImpl(ctx: ConnectorPluginContext): Promise<DiscoveredExternalChat[]> {
    const res = await this.callOnEndpoint<DiscoveredExternalChat[] | { chats?: DiscoveredExternalChat[] }>(
      ctx,
      "listChats",
      {},
      20_000,
    );
    if (Array.isArray(res)) return res;
    if (res && typeof res === "object" && Array.isArray(res.chats)) return res.chats;
    return [];
  }

  private async syncChatMembersImpl(
    ctx: ConnectorPluginContext,
    externalChatId: string,
  ): Promise<Array<{ openId: string; unionId?: string; userId?: string; name?: string; memberType?: string }>> {
    try {
      const res = await this.callOnEndpoint<Array<{ openId: string; unionId?: string; userId?: string; name?: string; memberType?: string }>>(
        ctx,
        "syncChatMembers",
        { externalChatId },
        20_000,
      );
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  private async getChatTitleImpl(ctx: ConnectorPluginContext, externalChatId: string): Promise<string | undefined> {
    try {
      const res = await this.callOnEndpoint<{ title?: string } | string | null>(
        ctx,
        "getChatTitle",
        { externalChatId },
        10_000,
      );
      if (typeof res === "string" && res.trim()) return res.trim();
      if (res && typeof res === "object" && typeof res.title === "string" && res.title.trim()) {
        return res.title.trim();
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async beginTypingIndicatorImpl(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; replyContext?: Record<string, unknown> },
  ): Promise<string | null> {
    try {
      const res = await this.callOnEndpoint<{ handle?: string } | string | null>(
        ctx,
        "typing.begin",
        { target },
        8_000,
      );
      if (typeof res === "string" && res.trim()) return res.trim();
      if (res && typeof res === "object" && typeof res.handle === "string" && res.handle.trim()) {
        return res.handle.trim();
      }
      return null;
    } catch {
      return null;
    }
  }

  private async endTypingIndicatorImpl(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; handle: string; replyContext?: Record<string, unknown> },
  ): Promise<void> {
    try {
      await this.callOnEndpoint(ctx, "typing.end", { target }, 8_000);
    } catch {
      // Non-fatal
    }
  }

  private pruneExpiredQrSessions() {
    const now = Date.now();
    for (const [id, entry] of this.qrSessions.entries()) {
      if (entry.expiresAt <= now) {
        this.qrSessions.delete(id);
        void entry.worker.terminate().catch((error) => {
          this.onLog?.(this.manifest.slug, "warn", String(error));
        });
      }
    }
  }

  private async beginQrOnboardingImpl(input: ConnectorPluginQrBeginInput): Promise<ConnectorPluginQrBeginResult> {
    this.pruneExpiredQrSessions();
    const worker = await this.spawnInitializedWorker(input.secrets);
    try {
      const sidecar = this.getOrCreateSidecar("__qr__");
      if (sidecar && sidecar.shouldRunForConfig(input.config)) {
        await sidecar.ensureStarted(input.config);
      }
      const res = await worker.call<ConnectorPluginQrBeginResult>("qr.begin", {
        locale: this.locale,
        config: input.config ?? {},
        secrets: input.secrets ?? {},
      }, 25_000);
      const sessionId = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
      if (!sessionId) {
        throw new Error("扩展 qr.begin 未返回有效的 sessionId。");
      }
      const expiresInSeconds = typeof res.expiresInSeconds === "number" && res.expiresInSeconds > 0
        ? Math.min(Math.floor(res.expiresInSeconds), 3600)
        : 300;
      const intervalSeconds = typeof res.intervalSeconds === "number" && res.intervalSeconds >= 1
        ? Math.min(Math.floor(res.intervalSeconds), 30)
        : 2;
      this.qrSessions.set(sessionId, {
        worker,
        sidecar,
        expiresAt: Date.now() + expiresInSeconds * 1000,
      });
      return {
        sessionId,
        ...(typeof res.verificationUri === "string" && res.verificationUri.trim()
          ? { verificationUri: res.verificationUri.trim() }
          : {}),
        ...(typeof res.qrImageDataUrl === "string" && res.qrImageDataUrl.trim()
          ? { qrImageDataUrl: res.qrImageDataUrl.trim() }
          : {}),
        ...(typeof res.userCode === "string" && res.userCode.trim() ? { userCode: res.userCode.trim() } : {}),
        expiresInSeconds,
        intervalSeconds,
      };
    } catch (err) {
      await worker.terminate();
      throw err;
    }
  }

  private async pollQrOnboardingImpl(sessionId: string): Promise<ConnectorPluginQrPollResult> {
    this.pruneExpiredQrSessions();
    const entry = this.qrSessions.get(sessionId);
    if (!entry) {
      return { status: "expired", error: "扫码会话已过期，请重新生成二维码。" };
    }
    try {
      const res = await entry.worker.call<ConnectorPluginQrPollResult>("qr.poll", { sessionId, locale: this.locale }, 20_000);
      if (res?.status !== "pending") {
        this.qrSessions.delete(sessionId);
        await entry.worker.terminate();
      }
      return res;
    } catch (err) {
      this.qrSessions.delete(sessionId);
      await entry.worker.terminate();
      return {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async cancelQrOnboardingImpl(sessionId: string): Promise<void> {
    const entry = this.qrSessions.get(sessionId);
    if (!entry) return;
    this.qrSessions.delete(sessionId);
    try {
      await entry.worker.call("qr.cancel", { sessionId }, 3_500);
    } catch {
      // Extensions that don't implement qr.cancel simply close on worker termination
    } finally {
      await entry.worker.terminate();
    }
  }

  getSidecarStatus(endpointId?: string): ConnectorSidecarStatus | undefined {
    const spec = this.manifest.runtime.sidecar;
    if (!spec || !this.manifest.runtime.permissions.includes("process:sidecar")) {
      return undefined;
    }
    if (endpointId) {
      const sup = this.sidecarsByEndpoint.get(endpointId);
      if (sup) return sup.getStatus();
    }
    for (const sup of this.sidecarsByEndpoint.values()) {
      const status = sup.getStatus();
      if (status.running) return status;
    }
    const first = this.sidecarsByEndpoint.values().next().value as ManagedSidecarSupervisor | undefined;
    if (first) return first.getStatus();
    const probe = resolveSidecarExecutable(this.packageDir, this.dataDir, spec.command, this.nodePath);
    return {
      configured: true,
      running: false,
      installed: probe.found,
      ...(probe.source ? { source: probe.source } : {}),
      ...(probe.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
      canAutoInstall: Boolean(spec.install && !(process.platform === "win32" && spec.install.manager === "homebrew")),
      ...(spec.install ? {
        installManager: spec.install.manager,
        installPackage: spec.install.packageName,
        ...(spec.install.description ? { installDescription: spec.install.description } : {}),
      } : {}),
      command: spec.command,
      restartCount: 0,
    };
  }

  async stopEndpointRuntime(endpointId: string): Promise<void> {
    const session = this.liveSessions.get(endpointId);
    if (session) {
      this.liveSessions.delete(endpointId);
      await session.worker.terminate();
    }
    const sidecar = this.sidecarsByEndpoint.get(endpointId);
    if (sidecar) {
      this.sidecarsByEndpoint.delete(endpointId);
      await sidecar.stop();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.liveSessions.clear();
    this.qrSessions.clear();
    const workerStops = Array.from(this.workers, (worker) => worker.terminate());
    const sidecarStops = Array.from(this.sidecarsByEndpoint, async ([id, sidecar]) => {
      await sidecar.stop();
      if (this.sidecarsByEndpoint.get(id) === sidecar) this.sidecarsByEndpoint.delete(id);
    });
    const outcomes = await Promise.allSettled([...workerStops, ...sidecarStops]);
    const errors = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
    if (errors.length) throw new AggregateError(errors, "连接器扩展未能停止。");
  }
}

export function normalizeConnectorPlatformForLog(platform: ConnectorPlatform): string {
  return platform;
}
