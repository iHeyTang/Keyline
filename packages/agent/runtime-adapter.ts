import { spawnRuntime, runtimeCommand, windowsExecutable, execRuntimeFile, setManagedNpmBinDirs } from "./runtime-command.ts";
import { execFile, execFileSync, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { createInterface } from "node:readline";
import {
  boundText, errorMessage, normalizeReasoningEffort,
  type AgentMcpServerConfig, type AgentProfile, type ApprovalActionKind, type ApprovalDecisionResult, type Artifact,
  type BrokerAdapterAttachState, type BrokerPendingPermissionBinding, type CodexQuotaAccess,
  type DecisionOption, type ExecutionSafetyMode, type ReasoningEffortLevel, type RuntimeKind,
  type RuntimeModelCatalog, type RuntimeModelOption,
  type RuntimePreset, type RuntimeProviderInput, type RuntimeProviderRecord,
  type RuntimeQuotaWindow, type RunUsage,
} from "./protocol.ts";
import type { BrokerProcessHandle, RuntimeBrokerClient } from "./runtime-broker-client.ts";
import type { RuntimeBrokerEvent } from "./runtime-broker-server.ts";
import { findRuntimeCatalogEntry, ACTIVE_RUNTIME_CATALOG, KEYLINE_RUNTIME_ID, KEYLINE_RUNTIME } from "./runtime-catalog.ts";
import { extractCacheUsage, isNoiseLogLine, isTransientRetryMessage, parseStructuredCliLine, stripAnsi } from "./execution-trace.ts";
import { boundMediaAwareToolPayload } from "./media-provenance.ts";
import {
  classifyRuntimePermissionAction,
  classifyKeylineNativeMcpPermission,
  classifyPluginTool,
  type PluginToolRiskResolver,
  extractFileEditPathsFromInput,
  extractKeylineMcpToolNameFromInput,
  extractShellCommandFromInput,
  classifyDestructiveCommandRisk,
  expandAuthorizedDirsForWorktrees,
  formatRuntimePermissionTitle,
  formatRuntimeTimeoutError,
  hasConflictingMcpToolAlias,
  hasForeignMcpServerAlias,
  hasUnsafeShellRemovalForAutoApprove,
  isFileEditWithinAuthorizedWorkspace,
  isKeylineOwnedTempTool,
  isSensitiveMetadataHost,
  isSessionApprovalChoice,
  isStrictKeylineMcpEnvelope,
  isStrictKeylineMcpToolCallEnvelope,
  looksLikeShellCommandTitle,
  macOsHeadlessChromiumKeychainGuardNoteForToolInput,
  normalizePermissionDecision,
  PauseableTimeout,
  sanitizeRuntimePermissionDetail,
  shouldDeferAutoApproveToAiReviewer,
  splitNativeQaRemovalRetryNoteForToolInput,
  summarizeToolInputPreview,
  type RuntimePermissionCallback,
  type RuntimePermissionRequest,
  type RuntimeTimeoutControl,
  type RuntimeTimeoutReason,
} from "./runtime-permissions.ts";
import { linkedWorktreeMetadata } from "./workspace-inspection.ts";
import {
  buildInspectedPermissionOptions,
  buildInspectionDetailFields,
  inspectRuntimePermissionRequest,
} from "./approval-command-inspector.ts";
import { runCodexViaAppServer } from "./codex-app-server-adapter.ts";
import { runClaudeStreamControl, trackClaudeContextUsage } from "./claude-stream-adapter.ts";
import {
  acquireCodeBuddyColdStartGate,
  CODEBUDDY_COLD_START_REFRESH_GRACE_MS,
  inspectCodeBuddy,
  readLocalCodeBuddyAuthStatus,
  type CodeBuddyColdStartLease,
} from "./codebuddy-control.ts";
import { isKimiCodeVersion, isLegacyKimiVersion } from "./kimi-control.ts";
import { isMacOsSandboxAvailable, wrapCommandWithOsSandbox, type MacOsSeatbeltProfileOptions, type OsSandboxSettings } from "./os-sandbox.ts";
import { resolveRuntimeHostProfile } from "./runtime-host-profile.ts";
import { resolveQuickHttpTarget, runQuickHttpCompletion } from "./quick-http-llm.ts";

export type {
  RuntimePermissionCallback,
  RuntimePermissionRequest,
  RuntimeTimeoutControl,
  RuntimeTimeoutReason,
  ApprovalDecisionResult,
};

export interface RuntimeProbeResult {
  available: boolean;
  resolvedPath?: string;
  version?: string;
  authState: "ready" | "login_required" | "unknown";
  message?: string;
}

export interface RuntimeMcpEndpoint {
  /** Local-only hook. Serialized or older endpoint configurations may omit it. */
  waitForCatalog?: (signal: AbortSignal, timeout?:number) => Promise<boolean>;
  toolTimeoutSeconds?: number;
  url: string;
  token: string;
  stdioBridgeCommand: string;
  stdioBridgeArgs: string[];
  configFilePath: string;
}

export interface RuntimeInlineImage {
  name: string;
  mimeType: string;
  base64: string;
  filePath: string;
}

export type RuntimeSteerHandler = (input: {
  text: string;
  inlineImages?: RuntimeInlineImage[];
}) => Promise<boolean>;

export type RuntimeBrokerDetachHook = () => BrokerAdapterAttachState | null;

/** Latest model input or reported context occupancy, independent of turn billing. */
export interface RuntimeContextUsage {
  inputTokens: number;
  windowTokens?: number;
}

export interface RuntimeLaunchRequest {
  externalTrustScope?: string;
  sessionTaskScope?: string;
  /** On the foreground desk a confirmed matter handoff ends Pi's current turn. */
  piForegroundDesk?: boolean;
  privateChatTaskRouting?: boolean;
  runId: string;
  channelId: string;
  taskId?: string;
  agent: AgentProfile;
  provider: RuntimeProviderRecord;
  cwd: string;
  orgSharedDir?: string;
  /** Read-only Keyline-managed directory containing materialized skills for this partner. */
  skillsDir?: string;
  prompt: string;
  /** Optional replacement for prompt only after the adapter verifies the exact saved session. */
  resumedPrompt?: string;
  /** Session-stable system instructions (role prompt, L1 skill catalog, memory rules, team protocol). */
  systemContext: string;
  /** Per-turn dynamic context prepended only to this turn's user message (e.g. explicit $skill, external sender). */
  turnContext?: string;
  /** Rich fallback recovery context injected ONLY if `resumeSessionId` fails to resume and falls back to a fresh session. */
  resumeFallbackContext?: string;
  /** Build history only after a requested resume falls back, unless a recovery cue already exists. */
  loadResumeFallbackContext?: () => string | undefined;
  attachments: Artifact[];
  /** Host-only continuation of verified outputs from a matching in-memory Pi session. */
  includePiDeliveries?: (ids: readonly string[]) => void;
  inlineImages?: RuntimeInlineImage[];
  quickMode?: boolean;
  resumeSessionId?: string;
  /** Optional parent session ID to branch/fork from (used by Codex App Server `thread/fork`, with clean fallback). */
  forkSessionId?: string;
  /** Optional unified reasoning effort override mapped to native CLI/RPC/Pi flags. */
  reasoningEffort?: ReasoningEffortLevel;
  mcpEndpoint?: RuntimeMcpEndpoint;
  resolvePluginToolRisk?: PluginToolRiskResolver;
  mcpServers?: AgentMcpServerConfig[];
  taskDir: string;
  /** Per-run inputs directory (defaults to `join(taskDir, "inputs")`). */
  inputsDir?: string;
  /** Per-run outputs directory (defaults to `join(taskDir, "outputs")`). */
  outputsDir?: string;
  /** Session-stable writable parent directory for sandbox policies (avoids mutating writableRoots per run). */
  stableWritableDir?: string;
  /** Optional additional session-stable writable directories for CLI sandbox policies supplied by active plugins. */
  extraWritableDirs?: readonly string[];
  /** Optional workspace-level environment variables injected by Worktree/Environment plugins (e.g. PORT). */
  extraEnv?: Record<string, string>;
  timeoutMs: number;
  /** Optional inactivity timeout (ms) that resets whenever runtime output/progress arrives. */
  idleTimeoutMs?: number;
  /** Internal test hook to lower the minimum timeout floor below 5_000ms. */
  timeoutMinFloorMs?: number;
  signal: AbortSignal;
  executionSafetyMode?: ExecutionSafetyMode;
  /** When true under `auto_approve`, routes all non-readonly/non-basic-edit actions through `onPermissionRequest` for AI safety classification. */
  aiAutoReviewEnabled?: boolean;
  osSandbox?: OsSandboxSettings;
  /** Optional persistent Runtime Broker client for zero-interruption engine restarts. */
  brokerClient?: RuntimeBrokerClient;
  onPermissionRequest?: RuntimePermissionCallback;
  onSteerReady?: (steer: RuntimeSteerHandler | null) => void;
  onTimeoutControlReady?: (control: RuntimeTimeoutControl | null) => void;
  /** Sent once before completion when the engine supplied a current-turn sample. */
  onContextUsage?: (usage: RuntimeContextUsage) => void;
  /** Registers a hook invoked during `preparePlannedRestart` to detach the live broker process without interrupting it. */
  onBrokerDetachReady?: (hook: RuntimeBrokerDetachHook | null) => void;
  /** Re-attaches an existing persisted pending approval waiter after a broker-backed engine restart. */
  onReattachApprovalWaiter?: (approvalId: string) => Promise<ApprovalDecisionResult>;
}

export type RuntimeEvent =
  | { type: "session_bound"; externalSessionId: string; model?: string }
  | { type: "session_resume_status"; resumed: boolean; requestedSessionId?: string; activeSessionId?: string }
  | { type: "thinking"; detail: string }
  | { type: "text_delta"; text: string }
  | { type: "cli_log"; stream: "stdout" | "stderr"; line: string }
  | { type: "tool_start"; id: string; name: string; label?: string; input?: string; isUpdate?: boolean }
  | {
    type: "tool_end";
    id: string;
    name?: string;
    label?: string;
    input?: string;
    status: "completed" | "failed";
    output?: string;
    error?: string;
  }
  | { type: "usage"; usage: RunUsage }
  | {
    type: "rate_limit";
    windows: RuntimeQuotaWindow[];
    codexQuotaAccess?: CodexQuotaAccess;
    limitReached?: boolean;
    resetsAt?: number;
    message?: string;
  }
  | { type: "artifact_produced"; path: string; name: string; mimeType?: string }
  | { type: "completed"; finalText: string }
  | { type: "failed"; error: string; recoverable?: boolean };

export interface AgentRuntimeAdapter {
  readonly kind: RuntimeKind;
  probe(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult>;
  run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void>;
  reattach?(
    state: BrokerAdapterAttachState,
    request: RuntimeLaunchRequest,
    emit: (event: RuntimeEvent) => void,
  ): Promise<void>;
}

export interface CliProcessConfig {
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  argsTemplate?: string[];
  resumeArgsTemplate?: string[];
  promptMode?: "stdin" | "arg" | "file";
  outputMode?: "jsonl" | "plain_text" | "file_output";
  outputFile?: string;
  sessionIdPattern?: string;
  env?: Record<string, string>;
  mcpInjectMode?: "claude_config" | "codex_config" | "gemini_settings" | "qwen_settings" | "cursor_config" | "amp_config" | "pi_extension" | "env_only";
}

export interface AcpLocalConfig {
  args?: string[];
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  env?: Record<string, string>;
}

const MAX_LOG_LINE_BYTES = 4_096;
const MAX_OUTPUT_BYTES = 128 * 1024;
const WINDOWS_USER_BIN_DIRS = process.platform === "win32"
  ? [
      ...(process.env.APPDATA ? [join(process.env.APPDATA, "npm")] : []),
      ...(process.env.LOCALAPPDATA
        ? [
            join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"),
            join(process.env.LOCALAPPDATA, "pnpm"),
            join(process.env.LOCALAPPDATA, "Programs", "Python", "Python313", "Scripts"),
          ]
        : []),
      join(homedir(), "scoop", "shims"),
      "C:\\ProgramData\\chocolatey\\bin",
    ]
  : [];

const USER_BIN_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  ...WINDOWS_USER_BIN_DIRS,
  join(homedir(), ".gemini", "antigravity", "bin"),
  join(homedir(), "Library", "Application Support", "Antigravity", "bin"),
  join(homedir(), ".antigravity", "bin"),
  join(homedir(), ".cursor", "bin"),
  join(homedir(), ".opencode", "bin"),
  join(homedir(), ".hermes", "bin"),
  join(homedir(), ".openclaw", "bin"),
  join(homedir(), ".amp", "bin"),
  join(homedir(), ".factory", "bin"),
  join(homedir(), ".qoder", "bin"),
  join(homedir(), ".codebuddy", "bin"),
  join(homedir(), ".workbuddy", "bin"),
  join(homedir(), ".kimi", "bin"),
  join(homedir(), ".trae", "bin"),
  join(homedir(), ".local", "bin"),
  join(homedir(), "go", "bin"),
  join(homedir(), "Library", "pnpm"),
  join(homedir(), ".pnpm-global", "bin"),
  join(homedir(), ".bun", "bin"),
  join(homedir(), ".volta", "bin"),
  join(homedir(), ".fnm", "current", "bin"),
  join(homedir(), ".cargo", "bin"),
  join(homedir(), ".npm-global", "bin"),
  "/usr/bin",
  "/bin",
];

let cachedLoginShellPaths: string[] | null = null;
let extraManagedBinDirs: string[] = [];

export function setExtraRuntimeBinDirs(dirs: readonly string[]): void {
  extraManagedBinDirs = dirs.map((d) => d.trim()).filter(Boolean);
  setManagedNpmBinDirs(extraManagedBinDirs);
}

/** Only search directories registered by the runtime installer, independent of PATH order. */
export function resolveManagedExecutable(name: string): string | undefined {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) return;
  for (const dir of extraManagedBinDirs) {
    if (!isAbsolute(dir)) continue;
    const found = resolveExecutable(join(dir, name));
    if (found) return found;
  }
}

export function clearLoginShellPathCache(): void {
  cachedLoginShellPaths = null;
}

function readLoginShellPaths(): string[] {
  if (cachedLoginShellPaths !== null) return cachedLoginShellPaths;
  if (process.platform === "win32") {
    cachedLoginShellPaths = [];
    return cachedLoginShellPaths;
  }
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const output = execFileSync(shell, ["-lc", 'printf "%s" "$PATH"'], {
      timeout: 1_500,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    cachedLoginShellPaths = output.split(":").map((p) => p.trim()).filter(Boolean);
  } catch {
    cachedLoginShellPaths = [];
  }
  return cachedLoginShellPaths;
}

function readNvmBinDirs(): string[] {
  const nvmRoot = join(homedir(), ".nvm", "versions", "node");
  if (!existsSync(nvmRoot)) return [];
  try {
    return readdirSync(nvmRoot)
      .filter((name) => name.startsWith("v"))
      .sort()
      .reverse()
      .map((name) => join(nvmRoot, name, "bin"));
  } catch {
    return [];
  }
}

function searchPaths(): string[] {
  const sep = process.platform === "win32" ? ";" : ":";
  const fromEnv = (process.env.PATH ?? "").split(sep).filter(Boolean);
  if (process.platform === "win32") {
    const dirs = [...fromEnv, ...extraManagedBinDirs, ...USER_BIN_DIRS]
      .map(dir => dir.trim().replace(/^"(.*)"$/, "$1"))
      .filter(dir => isAbsolute(dir) && !dir.startsWith("/"));
    return [...new Set(dirs)];
  }
  return [...new Set([...fromEnv, ...readLoginShellPaths(), ...extraManagedBinDirs, ...USER_BIN_DIRS, ...readNvmBinDirs()])];
}

/**
 * Returns a child-process environment with the user's login-shell and common developer tool
 * directories merged into PATH (essential when Keyline runs from a macOS .app bundle).
 */
export function buildEnhancedShellEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sep = process.platform === "win32" ? ";" : ":";
  const mergedPath = searchPaths().join(sep);
  return {
    ...process.env,
    ...extra,
    PATH: mergedPath,
  };
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const DSH_APP_CLI_PATHS: readonly string[] = process.platform === "darwin"
  ? [
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    join(homedir(), "Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"),
  ]
  : [];

const DOUBAO_APP_CLI_PATHS: readonly string[] = process.platform === "darwin"
  ? [join(homedir(), "Library", "Application Support", "doubao_cli", "app", "current", "doubao")]
  : process.platform === "linux"
    ? [join(homedir(), ".local", "share", "doubao_cli", "app", "current", "doubao")]
    : process.platform === "win32" && process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, "doubao_cli", "app", "current", "doubao.exe")]
      : [];

export function extraPathsForCommand(command: string, preset?: RuntimePreset): readonly string[] {
  const lower = basename(command.trim()).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  if (preset === "dsh" || lower === "dsh") return DSH_APP_CLI_PATHS;
  if (preset === "kimi" || lower === "kimi") {
    const installDir = process.env.KIMI_INSTALL_DIR?.trim();
    return [join(installDir && isAbsolute(installDir) ? installDir : join(homedir(), ".kimi-code"), "bin", "kimi")];
  }
  if (preset === "grok" || lower === "grok") {
    const home = process.env.GROK_HOME?.trim();
    return [join(home && isAbsolute(home) ? home : join(homedir(), ".grok"), "bin", "grok")];
  }
  if (preset === "doubao" || lower === "doubao") return DOUBAO_APP_CLI_PATHS;
  if (lower === "agy" && process.platform === "win32" && process.env.LOCALAPPDATA) {
    return [join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")];
  }
  if (lower === "traecli" || lower === "traex") {
    const dir = process.env.TRAECLI_INSTALL_DIR || (process.platform === "win32"
      ? process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "TraeCLI", "bin")
      : process.env.XDG_BIN_HOME);
    if (dir && isAbsolute(dir)) return [join(dir, "traex"), join(dir, "traecli")];
  }
  return [];
}

export function resolveExecutable(command: string, extraPaths: readonly string[] = []): string | undefined {
  const windows = process.platform === "win32";
  const trimmed = windows ? command.trim().replace(/^"(.*)"$/, "$1") : command.trim();
  if (!trimmed) return undefined;
  const find = (candidate: string) => windows ? windowsExecutable(candidate) : isExecutable(candidate) ? candidate : undefined;
  if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    return find(trimmed);
  }
  for (const dir of searchPaths()) {
    const found = find(join(dir, trimmed));
    if (found) return found;
  }
  for (const candidate of extraPaths) {
    const found = find(candidate);
    if (found) return found;
  }
  return undefined;
}

export function probeRuntimeCommand(executable: string, args = ["--version"]): Promise<{ launched: boolean; version?: string }> {
  return new Promise((resolve) => {
    const exeName = basename(executable).toLowerCase().replace(/\.(exe|cmd|bat|mjs|cjs|js)$/i, "");
    const isCodeBuddy = exeName === "codebuddy" || exeName === "cbc" || exeName === "codebuddy-code";
    // Kimi's self-contained binary and CodeBuddy's large Node bundle can take several seconds on first launch;
    // keep a generous floor for all CLIs so parallel test/high-CPU contention does not trigger false timeouts.
    const timeout = exeName === "kimi" || (isCodeBuddy && process.platform === "win32") ? 12_000 : 8_000;
    const probeEnv = extendedEnv(isCodeBuddy ? { CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" } : {});
    execRuntimeFile(executable, args, { timeout, env: probeEnv }, (error, stdout, stderr) => {
      if (error) {
        // Some CLIs do not support --version. Distinguish a nonzero CLI exit
        // from an OS launch failure, e.g. an invalid Windows executable.
        resolve({ launched: typeof error.code === "number" && !error.killed });
        return;
      }
      const stdoutLine = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      const stderrLine = stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^warning:/i.test(l));
      const line = stdoutLine ?? stderrLine;
      resolve({ launched: true, version: line?.slice(0, 120) });
    });
  });
}

export async function runVersionProbe(executable: string, args = ["--version"]): Promise<string | undefined> {
  return (await probeRuntimeCommand(executable, args)).version;
}

export function extendedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const sep = process.platform === "win32" ? ";" : ":";
  return {
    ...process.env,
    PATH: searchPaths().join(sep),
    ...extra,
  };
}

export const BUILTIN_CLI_PRESETS: Record<RuntimePreset, {
  name: string;
  kind: RuntimeKind;
  command: string;
  config: CliProcessConfig | AcpLocalConfig;
}> = {
  keyline: {
    name: KEYLINE_RUNTIME.name, kind: KEYLINE_RUNTIME.kind, command: KEYLINE_RUNTIME.command,
    config: {},
  },
  codex: {
    name: "Codex CLI",
    kind: "cli_process",
    command: "codex",
    config: {
      argsTemplate: ["exec", "--json", "--skip-git-repo-check", "-C", "{{cwd}}"],
      resumeArgsTemplate: ["exec", "resume", "--json", "--skip-git-repo-check", "{{sessionId}}"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "codex_config",
    },
  },
  claude: {
    name: "Claude Code CLI",
    kind: "cli_process",
    command: "claude",
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--verbose"],
      resumeArgsTemplate: ["-p", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--verbose"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "claude_config",
    },
  },
  gemini: {
    name: "Gemini CLI",
    kind: "cli_process",
    command: "gemini",
    config: {
      argsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json", "--yolo"],
      resumeArgsTemplate: ["-p", "{{prompt}}", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--yolo"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "gemini_settings",
    },
  },
  agy: {
    name: "Antigravity CLI",
    kind: "cli_process",
    command: "agy",
    config: {
      argsTemplate: ["--output-format", "stream-json", "--dangerously-skip-permissions", "-p={{prompt}}"],
      resumeArgsTemplate: ["--resume", "{{sessionId}}", "--output-format", "stream-json", "--dangerously-skip-permissions", "-p={{prompt}}"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
  },
  dsh: {
    name: "DeepSeek Harness",
    kind: "cli_process",
    command: "dsh",
    config: {
      argsTemplate: [
        "--profile", "headless", "--json",
        "--permission-mode", "workspace-write", "--approval-policy", "never", "-",
      ],
      resumeArgsTemplate: [
        "--profile", "headless", "--json", "--session-id", "{{sessionId}}",
        "--permission-mode", "workspace-write", "--approval-policy", "never", "-",
      ],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
  },
  grok: {
    name: "Grok Build",
    kind: "acp_local",
    command: "grok",
    config: { args: ["--no-auto-update", "agent", "stdio"] },
  },
  cursor: {
    name: "Cursor Agent CLI",
    kind: "cli_process",
    command: "cursor-agent",
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--stream-partial-output", "--force", "--trust"],
      resumeArgsTemplate: ["-p", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--stream-partial-output", "--force", "--trust"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "cursor_config",
    },
  },
  copilot: {
    name: "GitHub Copilot CLI",
    kind: "acp_local",
    command: "copilot",
    config: { args: ["--acp"] },
  },
  opencode: {
    name: "OpenCode (ACP)",
    kind: "acp_local",
    command: "opencode",
    config: { args: ["acp"] },
  },
  hermes: {
    name: "Hermes Agent",
    kind: "acp_local",
    command: "hermes",
    config: { args: ["acp"] },
  },
  openclaw: {
    name: "OpenClaw CLI",
    kind: "acp_local",
    command: "openclaw",
    config: { args: ["acp"] },
  },
  kiro: {
    name: "Kiro CLI",
    kind: "acp_local",
    command: "kiro-cli",
    config: { args: ["acp"] },
  },
  goose: {
    name: "Goose Agent",
    kind: "acp_local",
    command: "goose",
    config: { args: ["acp"] },
  },
  cline: {
    name: "Cline CLI",
    kind: "acp_local",
    command: "cline",
    config: { args: ["--acp"] },
  },
  auggie: {
    name: "Auggie CLI",
    kind: "acp_local",
    command: "auggie",
    config: { args: ["--acp"] },
  },
  droid: {
    name: "Factory Droid",
    kind: "cli_process",
    command: "droid",
    config: {
      argsTemplate: ["exec", "--output-format", "stream-json", "--auto", "high"],
      resumeArgsTemplate: ["exec", "--output-format", "stream-json", "--auto", "high", "--session-id", "{{sessionId}}"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "claude_config",
    },
  },
  amp: {
    name: "Amp CLI",
    kind: "cli_process",
    command: "amp",
    config: {
      argsTemplate: ["--execute", "--stream-json", "--dangerously-allow-all"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "amp_config",
    },
  },
  pi: {
    name: "Pi Coding Agent",
    kind: "cli_process",
    command: "pi",
    config: {
      argsTemplate: ["--mode", "json", "-p", "{{prompt}}"],
      resumeArgsTemplate: ["--mode", "json", "--session-id", "{{sessionId}}", "-p", "{{prompt}}"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "pi_extension",
    },
  },
  crush: {
    name: "Crush CLI",
    kind: "acp_local",
    command: "crush",
    config: { args: ["acp"] },
  },
  aider: {
    name: "Aider CLI",
    kind: "cli_process",
    command: "aider",
    config: {
      argsTemplate: ["--yes-always", "--no-pretty", "--no-stream", "--message", "{{prompt}}"],
      promptMode: "arg",
      outputMode: "plain_text",
      mcpInjectMode: "env_only",
    },
  },
  qwen: {
    name: "Qwen Code CLI",
    kind: "cli_process",
    command: "qwen",
    config: {
      argsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json", "--yolo"],
      resumeArgsTemplate: ["-p", "{{prompt}}", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--yolo"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "qwen_settings",
    },
  },
  kimi: {
    name: "Kimi Code CLI",
    kind: "acp_local",
    command: "kimi",
    config: { args: ["acp"] },
  },
  codebuddy: {
    name: "CodeBuddy / WorkBuddy CLI",
    kind: "cli_process",
    command: "codebuddy",
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      resumeArgsTemplate: ["-p", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "claude_config",
    },
  },
  doubao: {
    name: "Doubao CLI",
    kind: "cli_process",
    command: "doubao",
    config: {
      argsTemplate: ["-p", "{{prompt}}"],
      resumeArgsTemplate: ["--resume", "{{sessionId}}", "-p", "{{prompt}}"],
      promptMode: "arg",
      outputMode: "plain_text",
      mcpInjectMode: "env_only",
    },
  },
  trae: {
    name: "Trae CLI",
    kind: "acp_local",
    command: "traecli",
    config: { args: ["acp", "serve"] },
  },
  qoder: {
    name: "Qoder CLI",
    kind: "acp_local",
    command: "qodercli",
    config: { args: ["--acp"] },
  },
  iflow: {
    name: "iFlow CLI",
    kind: "acp_local",
    command: "iflow",
    config: { args: ["--experimental-acp"] },
  },
  acp: {
    name: "ACP Agent",
    kind: "acp_local",
    command: "acp-agent",
    config: { args: [] },
  },
  custom: {
    name: "自定义本地 CLI",
    kind: "cli_process",
    command: "",
    config: {
      argsTemplate: [],
      promptMode: "stdin",
      outputMode: "plain_text",
      mcpInjectMode: "env_only",
    },
  },
};

export function isLegacyCrushVersion(version?: string): boolean {
  if (!version) return false;
  const match = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < 1 || (major === 1 && minor < 2);
}

export async function probeLocalProvider(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult> {
  const command = provider.command?.trim();
  if (!command) return { available: false, authState: "unknown", message: "未配置可执行命令" };
  const resolvedPath = resolveExecutable(command, extraPathsForCommand(command, provider.preset));
  if (!resolvedPath) {
    return { available: false, authState: "unknown", message: `在 PATH 中未找到 ${command}` };
  }
  const { launched, version } = await probeRuntimeCommand(resolvedPath);
  if ((provider.preset === "kimi" || provider.id === "rt:kimi") && !isKimiCodeVersion(version)) {
    return {
      available: false, resolvedPath, version, authState: "unknown",
      message: isLegacyKimiVersion(version) ? "检测到已停用的 Python 版 Kimi CLI，请安装新版 Kimi Code。"
        : "无法确认 Kimi Code 版本，请检查程序及其运行环境。",
    };
  }
  if ((provider.preset === "crush" || provider.id === "rt:crush") && isLegacyCrushVersion(version)) {
    return {
      available: false, resolvedPath, version, authState: "unknown",
      message: "检测到旧版 Crush CLI，请升级至 v1.2.0 及以上以支持 crush acp 与按次隔离 MCP。",
    };
  }
  if (!launched && (process.platform === "win32" || provider.config.manualCommand === true)) {
    return { available: false, resolvedPath, authState: "unknown", message: "无法启动该引擎，请检查可执行文件及其依赖。" };
  }
  return {
    available: true,
    resolvedPath,
    ...(version ? { version } : {}),
    authState: "ready",
  };
}

const KNOWN_LOCAL_PROVIDER_CANDIDATES: readonly {
  id: string;
  preset: RuntimePreset;
  command: string;
  fallbackCommands?: readonly string[];
  name: string;
  extraPaths?: readonly string[];
}[] = ACTIVE_RUNTIME_CATALOG.map((entry) => ({
  id: entry.id,
  preset: entry.preset,
  command: entry.command,
  ...(entry.fallbackCommands?.length ? { fallbackCommands: entry.fallbackCommands } : {}),
  name: entry.name,
  extraPaths: extraPathsForCommand(entry.command, entry.preset),
}));

export const KNOWN_LOCAL_PROVIDER_IDS: ReadonlySet<string> = new Set(
  KNOWN_LOCAL_PROVIDER_CANDIDATES.map((item) => item.id),
);

export async function discoverKnownLocalProviders(excludedIds?: ReadonlySet<string>): Promise<RuntimeProviderInput[]> {
  clearLoginShellPathCache();
  const now = Date.now();
  const results = await Promise.all(KNOWN_LOCAL_PROVIDER_CANDIDATES.map(async (item) => {
    if (excludedIds?.has(item.id)) return null;
    let resolvedPath = resolveExecutable(item.command, item.extraPaths);
    if (!resolvedPath && item.fallbackCommands) {
      for (const alt of item.fallbackCommands) {
        resolvedPath = resolveExecutable(alt, extraPathsForCommand(alt, item.preset));
        if (resolvedPath) break;
      }
    }
    if (!resolvedPath) return null;
    // Python's retired launcher has the same command name and can shadow both
    // the managed package and a native installation. Never invoke it without args.
    let version: string | undefined;
    if (item.preset === "kimi") {
      const paths = new Set([resolveManagedExecutable(item.command), resolvedPath,
        ...(item.extraPaths ?? []).map(path => resolveExecutable(path))]);
      for (const path of paths) {
        if (!path) continue;
        const candidate = await runVersionProbe(path);
        if (!isKimiCodeVersion(candidate)) continue;
        version = candidate;
        resolvedPath = path;
        break;
      }
      if (!version) return null;
    } else {
      const probe = await probeRuntimeCommand(resolvedPath);
      if (process.platform === "win32" && !probe.launched) return null;
      version = probe.version;
    }
    const defaults = BUILTIN_CLI_PRESETS[item.preset];
    const unavailableLegacyCrush = item.preset === "crush" && isLegacyCrushVersion(version);
    return {
      id: item.id,
      name: item.name,
      kind: defaults.kind,
      preset: item.preset,
      command: resolvedPath,
      config: { ...defaults.config },
      available: !unavailableLegacyCrush,
      ...(version ? { detectedVersion: version } : {}),
      lastCheckedAt: now,
    } satisfies RuntimeProviderInput;
  }));
  return results.flatMap((entry) => entry ? [entry] : []);
}

function readProviderExtraEnv(provider?: Pick<RuntimeProviderRecord, "config"> | null): Record<string, string> {
  const cfg = provider?.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as CliProcessConfig)
    : undefined;
  const raw = cfg?.env;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && k.trim()) out[k.trim()] = v;
  }
  return out;
}

function readCodexConfiguredDefault(extraEnv?: Record<string, string>): string | undefined {
  try {
    const codexHome = extraEnv?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const configPath = join(codexHome, "config.toml");
    if (!existsSync(configPath)) return undefined;
    const raw = readFileSync(configPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("[")) break; // top-level keys end at first TOML section
      const match = /^model\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (match?.[1]?.trim()) return match[1].trim();
    }
  } catch { /* ignore unreadable config */ }
  return undefined;
}

function readCodexModelsCacheFallback(extraEnv?: Record<string, string>): RuntimeModelOption[] {
  try {
    const codexHome = extraEnv?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const cachePath = join(codexHome, "models_cache.json");
    if (!existsSync(cachePath)) return [];
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as { models?: unknown[] };
    if (!Array.isArray(parsed.models)) return [];
    const out: RuntimeModelOption[] = [];
    for (const item of parsed.models) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (obj.visibility === "hide" || obj.hidden === true) continue;
      const id = typeof obj.slug === "string" ? obj.slug.trim()
        : typeof obj.model === "string" ? obj.model.trim()
          : typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) continue;
      out.push({
        id,
        displayName: typeof obj.display_name === "string" && obj.display_name.trim()
          ? obj.display_name.trim()
          : (typeof obj.displayName === "string" && obj.displayName.trim() ? obj.displayName.trim() : id),
        ...(typeof obj.description === "string" && obj.description.trim() ? { description: obj.description.trim() } : {}),
        ...(obj.isDefault === true ? { isDefault: true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function probeCodexAppServerModels(
  executable: string,
  timeoutMs = 8_000,
  extraEnv?: Record<string, string>,
): Promise<RuntimeModelOption[]> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (models: RuntimeModelOption[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { rl.close(); } catch { /* ignore */ }
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      resolve(models);
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnRuntime(executable, ["app-server", "--listen", "stdio://"], {
        env: extendedEnv(extraEnv),
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stderr.resume();
    } catch {
      resolve([]);
      return;
    }

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timer = setTimeout(() => finish([]), timeoutMs);
    timer.unref();

    child.once("error", () => finish([]));
    child.once("close", () => finish([]));

    rl.on("line", (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id === 1 && msg.result) {
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: { includeHidden: false } })}\n`);
        } catch {
          finish([]);
        }
        return;
      }
      if (msg.id === 2) {
        const result = msg.result as { data?: unknown[] } | undefined;
        const rows = Array.isArray(result?.data) ? result.data : [];
        const models: RuntimeModelOption[] = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const item = row as Record<string, unknown>;
          if (item.hidden === true) continue;
          const id = typeof item.model === "string" && item.model.trim()
            ? item.model.trim()
            : (typeof item.id === "string" ? item.id.trim() : "");
          if (!id) continue;
          let supportedReasoningEfforts: ReasoningEffortLevel[] | undefined;
          const reasoningEffortDescriptions: Record<string, string> = {};
          if (Array.isArray(item.supportedReasoningEfforts)) {
            const parsedEfforts: ReasoningEffortLevel[] = [];
            for (const entry of item.supportedReasoningEfforts) {
              const rawVal = typeof entry === "string"
                ? entry
                : (entry && typeof entry === "object"
                  ? ((entry as Record<string, unknown>).reasoningEffort ?? (entry as Record<string, unknown>).effort)
                  : undefined);
              const normalized = normalizeReasoningEffort(rawVal);
              if (normalized && !parsedEfforts.includes(normalized)) {
                parsedEfforts.push(normalized);
              }
              if (normalized && entry && typeof entry === "object") {
                const desc = (entry as Record<string, unknown>).description;
                if (typeof desc === "string" && desc.trim()) {
                  reasoningEffortDescriptions[normalized] = desc.trim();
                }
              }
            }
            supportedReasoningEfforts = parsedEfforts;
          }
          const defaultReasoningEffort = normalizeReasoningEffort(item.defaultReasoningEffort);
          models.push({
            id,
            displayName: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : id,
            ...(typeof item.description === "string" && item.description.trim() ? { description: item.description.trim() } : {}),
            ...(item.isDefault === true ? { isDefault: true } : {}),
            ...(supportedReasoningEfforts !== undefined
              ? {
                  supportsReasoning: supportedReasoningEfforts.length > 0,
                  supportedReasoningEfforts,
                }
              : {}),
            ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
            ...(Object.keys(reasoningEffortDescriptions).length > 0 ? { reasoningEffortDescriptions } : {}),
          });
        }
        finish(models);
      }
    });

    try {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "keyline", version: "0.5.1" } },
      })}\n`);
    } catch {
      finish([]);
    }
  });
}

function readJsonSettingsModel(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const obj = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (typeof obj.model === "string" && obj.model.trim()) return obj.model.trim();
    if (obj.model && typeof obj.model === "object") {
      const nested = (obj.model as Record<string, unknown>).name;
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
  } catch { /* ignore */ }
  return undefined;
}

function probeOpenCodeModels(
  executable: string,
  standalone: boolean,
  extraEnv?: Record<string, string>,
): Promise<RuntimeModelOption[]> {
  return new Promise((resolve) => {
    const args = standalone ? ["--standalone", "models"] : ["models"];
    execRuntimeFile(executable, args, { timeout: 8_000, env: extendedEnv(extraEnv) }, (error, stdout) => {
      if (error || !stdout) {
        resolve([]);
        return;
      }
      const seen = new Set<string>();
      const out: RuntimeModelOption[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const id = rawLine.trim();
        if (!id || id.includes(" ") || id.startsWith("WARNING") || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, displayName: id });
        if (out.length >= 60) break;
      }
      resolve(out);
    });
  });
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const MODEL_ID_TOKEN_RE = /^[a-z0-9][a-z0-9._:/-]{1,127}$/i;

function probeQoderModels(executable: string, extraEnv: Record<string, string>): Promise<RuntimeModelOption[]> {
  return new Promise(resolve => {
    execRuntimeFile(executable, ["--list-models"], { timeout: 12_000, env: extendedEnv(extraEnv) }, (error, stdout) => {
      if (error || !stdout) return resolve([]);
      const rows = stripAnsi(stdout).split(/^MODEL[ \t]*\r?$/m, 2)[1];
      if (!rows) return resolve([]);
      const models = new Map<string, RuntimeModelOption>();
      for (const row of rows.split(/\r?\n/)) {
        // Built-ins use their name, custom models show "Name (modelID)".
        // Qoder truncates long custom IDs with an ellipsis; never send a partial ID.
        const label = row.trim();
        const custom = /^(.+?) \(([^()]+)\)$/.exec(label);
        const id = custom?.[2] ?? label;
        if (!MODEL_ID_TOKEN_RE.test(id) || id.includes("://") || models.has(id)) continue;
        models.set(id, { id, displayName: custom?.[1] || id });
        if (models.size >= 80) break;
      }
      resolve([...models.values()]);
    });
  });
}

function readQwenModels(home: string): RuntimeModelOption[] {
  try {
    const settings = JSON.parse(readFileSync(join(home, ".qwen", "settings.json"), "utf8"));
    const selectedType = settings.security?.auth?.selectedType;
    const providers = settings.modelProviders?.[selectedType];
    const selected = typeof settings.model === "string" ? settings.model : settings.model?.name;
    const models = new Map<string, RuntimeModelOption>();
    if (typeof selected === "string" && selected.trim() && selected.trim() !== "coder-model") {
      models.set(selected.trim(), { id: selected.trim(), displayName: selected.trim(), isDefault: true });
    }
    // Only expose models configured for the active protocol, never keys or endpoints.
    for (const model of Array.isArray(providers) ? providers : []) {
      const id = typeof model?.id === "string" ? model.id.trim() : "";
      if (!id || id === "coder-model") continue;
      const displayName = typeof model.name === "string" ? model.name.trim() || id : id;
      models.set(id, { ...models.get(id), id, displayName });
    }
    return [...models.values()];
  } catch { return []; }
}

function probeGrokModels(executable: string, extraEnv: Record<string, string>): Promise<RuntimeModelOption[]> {
  return new Promise((resolve) => {
    execRuntimeFile(executable, ["--no-auto-update", "models"], { timeout: 8_000, env: extendedEnv(extraEnv) }, (error, stdout) => {
      if (error || !stdout) return resolve([]);
      const text = stdout.replace(ANSI_ESCAPE_RE, "");
      // A signed-out CLI can still list local models, or just a synthetic "* default (default)".
      const signedOut = /^You are not authenticated\b/im.test(text);
      const rows = text.split(/^Available models:[ \t]*\r?$/im, 2)[1];
      if (!rows) return resolve([]);
      const models = new Map<string, RuntimeModelOption>();
      for (const row of rows.split(/\r?\n/)) {
        const match = row.match(/^\s*([*-])\s+(\S+)(?:\s+\(default\))?\s*$/i);
        const id = match?.[2];
        if (!id || !MODEL_ID_TOKEN_RE.test(id) || id.includes("://") || models.has(id) || (signedOut && id === "default")) continue;
        models.set(id, { id, displayName: id, ...(match[1] === "*" ? { isDefault: true } : {}) });
        if (models.size >= 80) break;
      }
      resolve([...models.values()]);
    });
  });
}

export function probeAgyModels(executable: string, timeoutMs = 12_000): Promise<RuntimeModelOption[]> {
  return new Promise((resolve) => {
    execRuntimeFile(executable, ["models"], { timeout: timeoutMs, env: extendedEnv() }, (error, stdout) => {
      if (error || !stdout) {
        resolve([]);
        return;
      }
      const seen = new Set<string>();
      const out: RuntimeModelOption[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const cleaned = rawLine.replace(ANSI_ESCAPE_RE, "").split("\r").pop()?.trim() ?? "";
        if (!cleaned) continue;
        const tabIdx = cleaned.indexOf("\t");
        let id = "";
        let displayName = "";
        if (tabIdx > 0) {
          id = cleaned.slice(0, tabIdx).trim();
          displayName = cleaned.slice(tabIdx + 1).trim();
        } else {
          const cols = cleaned.split(/\s{2,}/);
          id = cols[0]?.trim() ?? "";
          displayName = cols.slice(1).join(" ").trim();
        }
        if (!MODEL_ID_TOKEN_RE.test(id) || seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          displayName: displayName || id,
        });
        if (out.length >= 80) break;
      }
      resolve(out);
    });
  });
}

const CLAUDE_OFFICIAL_MODELS: readonly RuntimeModelOption[] = [
  {
    id: "sonnet",
    displayName: "Claude Sonnet（推荐）",
    description: "均衡速度与推理质量，适合日常开发与协作",
    isDefault: true,
    supportsReasoning: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "opus",
    displayName: "Claude Opus",
    description: "最强深度推理与复杂架构分析",
    supportsReasoning: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "haiku",
    displayName: "Claude Haiku",
    description: "极速轻量响应，适合高频简单任务",
    supportsReasoning: true,
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
  {
    id: "sonnet[1m]",
    displayName: "Claude Sonnet 1M",
    description: "超长 1M 上下文窗口版本",
    supportsReasoning: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "opus[1m]",
    displayName: "Claude Opus 1M",
    description: "最强推理 + 1M 超长上下文窗口",
    supportsReasoning: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
];

const DSH_OFFICIAL_MODELS: readonly RuntimeModelOption[] = [
  { id: "deepseek-flash", displayName: "DeepSeek-V4.1-Flash", description: "DeepSeek Harness 默认快速均衡模型（1M 上下文，支持图文）", isDefault: true },
  { id: "deepseek-v4-pro", displayName: "DeepSeek-V4-Pro", description: "深度推理与复杂工程任务（1M 上下文）" },
];

interface DshDefaultModelSelection {
  provider: string;
  model: string;
  source: "headless" | "desktop" | "default";
}

function parseDshCordisDefaultModel(filePath: string): { provider?: string; model?: string } | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    let inDefaultModel = false;
    let provider: string | undefined;
    let model: string | undefined;
    for (const raw of lines) {
      if (/^-\s+id:\s*/.test(raw)) {
        if (inDefaultModel && (provider || model)) break;
        inDefaultModel = /^-\s+id:\s*['"]?agent-default-model['"]?\s*$/.test(raw.trim());
        provider = undefined;
        model = undefined;
        continue;
      }
      if (!inDefaultModel) continue;
      const pMatch = /^\s+provider:\s*['"]?([^'"#\s]+)['"]?/.exec(raw);
      if (pMatch?.[1]) provider = pMatch[1].trim();
      const mMatch = /^\s+model:\s*['"]?([^'"#\s]+)['"]?/.exec(raw);
      if (mMatch?.[1]) model = mMatch[1].trim();
    }
    if (provider || model) return { provider, model };
  } catch { /* ignore unreadable profile patch */ }
  return undefined;
}

function readDshConfiguredSelection(): DshDefaultModelSelection {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  const headlessSel = parseDshCordisDefaultModel(join(dshHome, "profiles", "headless", "cordis.patch.yml"));
  if (headlessSel?.model) {
    return {
      provider: headlessSel.provider || "deepseek-official",
      model: headlessSel.model,
      source: "headless",
    };
  }
  const desktopSel = parseDshCordisDefaultModel(join(dshHome, "profiles", "desktop", "cordis.patch.yml"));
  if (desktopSel?.model) {
    return {
      provider: desktopSel.provider || "deepseek-official",
      model: desktopSel.model,
      source: "desktop",
    };
  }
  return {
    provider: "deepseek-official",
    model: "deepseek-flash",
    source: "default",
  };
}

export function buildDshRuntimePatchYaml(
  modelOverride?: string,
  platform = process.platform,
  fallbackSelection?: Partial<DshDefaultModelSelection>,
  mcpConfig?: {
    keyline?: Pick<RuntimeMcpEndpoint, "url" | "token">;
    extraServers?: readonly AgentMcpServerConfig[];
  },
): string {
  const lines: string[] = [
    "- id: authorization",
    "  disabled: false",
    "- id: credentials",
    "  disabled: false",
    "- id: deepseek-account",
    "  disabled: false",
  ];
  if (platform === "darwin" || platform === "win32") {
    lines.push("  config:", `    desktopPlatform: ${platform}`);
  }
  const cleanModel = modelOverride?.trim();
  const defaultProvider = fallbackSelection?.provider?.trim() || "deepseek-official";
  if (cleanModel) {
    const slash = cleanModel.indexOf("/");
    const provider = slash > 0 ? cleanModel.slice(0, slash).trim() : defaultProvider;
    const model = slash > 0 ? cleanModel.slice(slash + 1).trim() : cleanModel;
    if (model) {
      lines.push(
        "- id: agent-default-model",
        "  config:",
        `    provider: ${JSON.stringify(provider || "deepseek-official")}`,
        `    model: ${JSON.stringify(model)}`,
      );
    }
  } else if (fallbackSelection?.source === "desktop" && fallbackSelection.model?.trim()) {
    lines.push(
      "- id: agent-default-model",
      "  config:",
      `    provider: ${JSON.stringify(defaultProvider)}`,
      `    model: ${JSON.stringify(fallbackSelection.model.trim())}`,
    );
  }

  const dshMcpEntries: string[] = [];
  if (mcpConfig?.keyline?.url && mcpConfig.keyline.token) {
    dshMcpEntries.push(
      "          keyline:",
      "            transport: streamable-http",
      `            url: ${JSON.stringify(mcpConfig.keyline.url)}`,
      "            headers:",
      `              Authorization: ${JSON.stringify(`Bearer ${mcpConfig.keyline.token}`)}`,
      "            enabled: true",
    );
  }
  for (const server of mcpConfig?.extraServers ?? []) {
    if (server.enabled === false || !server.id || server.id === "keyline") continue;
    if (server.transport === "http" && server.url) {
      dshMcpEntries.push(
        `          ${JSON.stringify(server.id)}:`,
        "            transport: streamable-http",
        `            url: ${JSON.stringify(server.url)}`,
      );
      if (server.headers && Object.keys(server.headers).length > 0) {
        dshMcpEntries.push("            headers:");
        for (const [k, v] of Object.entries(server.headers)) {
          dshMcpEntries.push(`              ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
        }
      }
      dshMcpEntries.push("            enabled: true");
    } else if (server.transport === "stdio" && server.command) {
      dshMcpEntries.push(
        `          ${JSON.stringify(server.id)}:`,
        "            transport: stdio",
        `            command: ${JSON.stringify(server.command)}`,
      );
      if (server.args && server.args.length > 0) {
        dshMcpEntries.push(`            args: ${JSON.stringify(server.args)}`);
      }
      if (server.env && Object.keys(server.env).length > 0) {
        dshMcpEntries.push("            env:");
        for (const [k, v] of Object.entries(server.env)) {
          dshMcpEntries.push(`              ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
        }
      }
      dshMcpEntries.push("            enabled: true");
    }
  }
  if (dshMcpEntries.length > 0) {
    lines.push(
      "- insert:",
      "    - id: mcp-manager",
      "      name: \"@deepseek-ai/dsh-mcp-manager\"",
      "      config:",
      "        servers:",
      ...dshMcpEntries,
    );
  }
  return lines.join("\n") + "\n";
}

export async function discoverRuntimeModels(
  provider: RuntimeProviderRecord,
  fallbackGeminiModels: RuntimeModelOption[] = [],
): Promise<RuntimeModelCatalog> {
  if (provider.id === KEYLINE_RUNTIME_ID) {
    return {
      providerId: provider.id, source: "none", models: [],
      note: "登录后获取云端模型。",
    };
  }
  const preset = provider.preset?.toLowerCase();
  const idLower = provider.id.toLowerCase();
  const nameLower = provider.name.toLowerCase();
  const executable = provider.command?.trim()
    ? resolveExecutable(provider.command.trim(), extraPathsForCommand(provider.command.trim(), provider.preset))
    : undefined;
  const exeName = executable ? basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "") : "";
  const providerExtraEnv = readProviderExtraEnv(provider);

  if (preset === "grok" || idLower === "rt:grok" || exeName === "grok") {
    const models = executable ? await probeGrokModels(executable, providerExtraEnv) : [];
    const configuredDefault = models.find((model) => model.isDefault)?.id
      || providerExtraEnv.GROK_DEFAULT_MODEL?.trim() || process.env.GROK_DEFAULT_MODEL?.trim();
    return {
      providerId: provider.id,
      source: models.length ? "live_cli" : configuredDefault ? "local_config" : "none",
      ...(configuredDefault ? { configuredDefault } : {}),
      models,
      ...(!models.length ? { note: "暂未获取到 Grok Build 模型列表，可登录后刷新、沿用默认模型或输入模型 ID。" } : {}),
    };
  }

  if (preset === "codebuddy" || idLower === "rt:codebuddy" || ["codebuddy", "cbc", "codebuddy-code"].includes(exeName)) {
    const env = extendedEnv(providerExtraEnv);
    // Initialization includes the user's model preferences, account restrictions
    // and resolved custom IDs. The list printed by --help can differ from it.
    // Always keep CODEBUDDY_CREDENTIALS_IN_MEMORY=1 during model discovery so any
    // legacy local OAuth file never triggers single-use refresh-token rotation
    // while explicit CODEBUDDY_API_KEY / CODEBUDDY_AUTH_TOKEN still takes effect.
    const hasApiKey = Boolean(env.CODEBUDDY_API_KEY?.trim() || env.CODEBUDDY_AUTH_TOKEN?.trim());
    const localAuth = readLocalCodeBuddyAuthStatus(env);
    const inspectEnv = localAuth !== undefined || hasApiKey
      ? { ...env, CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" }
      : env;
    const snapshot = executable ? await inspectCodeBuddy(executable, inspectEnv).catch(() => undefined) : undefined;
    const authenticated = hasApiKey || (localAuth !== undefined ? localAuth === "authenticated" : Boolean(snapshot?.authenticated));
    if (snapshot?.models.length) {
      return {
        providerId: provider.id,
        source: "live_cli",
        models: snapshot.models,
        ...(snapshot.currentModelId ? { configuredDefault: snapshot.currentModelId } : {}),
        ...(!authenticated ? { note: "当前为本机模型列表，配置 WorkBuddy API Key 或 Auth Token 后请刷新以确认可用模型。" } : {}),
      };
    }
    const configDir = env.CODEBUDDY_CONFIG_DIR?.trim() || join(env.HOME || homedir(), ".codebuddy");
    const configuredDefault = snapshot?.currentModelId || env.CODEBUDDY_MODEL?.trim()
      || readJsonSettingsModel(join(configDir, "settings.json"));
    return {
      providerId: provider.id,
      source: configuredDefault ? "local_config" : "none",
      ...(configuredDefault ? { configuredDefault } : {}),
      models: [],
      note: "暂时无法读取 WorkBuddy 模型列表，可刷新、沿用默认模型或输入模型 ID。",
    };
  }

  if (preset === "codex" || idLower.includes("codex") || exeName === "codex") {
    const configuredDefault = readCodexConfiguredDefault(providerExtraEnv);
    if (executable) {
      const liveModels = await probeCodexAppServerModels(executable, undefined, providerExtraEnv);
      if (liveModels.length > 0) {
        return {
          providerId: provider.id,
          source: "live_cli",
          ...(configuredDefault ? { configuredDefault } : {}),
          models: liveModels,
        };
      }
    }
    const cachedModels = readCodexModelsCacheFallback(providerExtraEnv);
    if (cachedModels.length > 0) {
      return {
        providerId: provider.id,
        source: "local_config",
        ...(configuredDefault ? { configuredDefault } : {}),
        models: cachedModels.map((model) => ({ ...model, availableForAutoSelection: true })),
      };
    }
    return {
      providerId: provider.id,
      source: "none",
      ...(configuredDefault ? { configuredDefault } : {}),
      models: [],
      note: "未能从本机 Codex CLI 读取模型列表，可直接输入模型 ID。",
    };
  }

  if (preset === "claude" || idLower.includes("claude") || exeName === "claude") {
    const claudeConfigDir = providerExtraEnv.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
    const configuredDefault = readJsonSettingsModel(join(claudeConfigDir, "settings.json"));
    const models = [...CLAUDE_OFFICIAL_MODELS];
    if (configuredDefault && !models.some((m) => m.id === configuredDefault)) {
      models.unshift({
        id: configuredDefault,
        displayName: configuredDefault,
        description: "当前 ~/.claude/settings.json 默认模型",
        isDefault: true,
      });
    }
    return {
      providerId: provider.id,
      source: configuredDefault ? "local_config" : "preset",
      ...(configuredDefault ? { configuredDefault } : {}),
      models,
    };
  }

  if (preset === "gemini" || idLower.includes("gemini") || exeName === "gemini") {
    const geminiBaseDir = providerExtraEnv.GEMINI_CLI_HOME?.trim()
      ? join(providerExtraEnv.GEMINI_CLI_HOME.trim(), ".gemini")
      : join(homedir(), ".gemini");
    const configuredDefault = readJsonSettingsModel(join(geminiBaseDir, "settings.json"));
    const models: RuntimeModelOption[] = fallbackGeminiModels.length > 0
      ? [...fallbackGeminiModels]
      : [
        { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", description: "深度推理与复杂任务", isDefault: true },
        { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", description: "快速均衡响应" },
        { id: "gemini-2.5-flash-lite", displayName: "Gemini 2.5 Flash-Lite", description: "超轻量极速模型" },
      ];
    if (configuredDefault && !models.some((m) => m.id === configuredDefault)) {
      models.unshift({
        id: configuredDefault,
        displayName: configuredDefault,
        description: "当前 ~/.gemini/settings.json 默认模型",
        isDefault: true,
      });
    }
    return {
      providerId: provider.id,
      source: configuredDefault ? "local_config" : "builtin_catalog",
      ...(configuredDefault ? { configuredDefault } : {}),
      models,
    };
  }

  if (preset === "agy" || idLower.includes("agy") || nameLower.includes("antigravity") || exeName === "agy") {
    const configuredDefault = readJsonSettingsModel(join(homedir(), ".gemini", "antigravity-cli", "settings.json"));
    if (executable) {
      const liveModels = await probeAgyModels(executable);
      if (liveModels.length > 0) {
        const models = liveModels.map((item) => (
          configuredDefault && item.id === configuredDefault
            ? { ...item, isDefault: true }
            : item
        ));
        if (configuredDefault && !models.some((m) => m.id === configuredDefault)) {
          models.unshift({
            id: configuredDefault,
            displayName: configuredDefault,
            description: "当前 ~/.gemini/antigravity-cli/settings.json 默认模型",
            isDefault: true,
            availableForAutoSelection: false,
          });
        }
        return {
          providerId: provider.id,
          source: "live_cli",
          ...(configuredDefault ? { configuredDefault } : {}),
          models,
        };
      }
    }
    const fallbackModels: RuntimeModelOption[] = configuredDefault
      ? [{
        id: configuredDefault,
        displayName: configuredDefault,
        description: "当前 ~/.gemini/antigravity-cli/settings.json 默认模型",
        isDefault: true,
      }]
      : [];
    return {
      providerId: provider.id,
      source: fallbackModels.length > 0 ? "local_config" : "none",
      ...(configuredDefault ? { configuredDefault } : {}),
      models: fallbackModels,
      ...(fallbackModels.length === 0 ? { note: "暂未获取到 Antigravity 模型列表，请确认本机 agy 已登录或直接输入模型 ID。" } : {}),
    };
  }

  if (preset === "dsh" || idLower.includes("dsh") || exeName === "dsh") {
    const selection = readDshConfiguredSelection();
    const configuredDefault = selection.provider !== "deepseek-official"
      ? `${selection.provider}/${selection.model}`
      : selection.model;
    const models = [...DSH_OFFICIAL_MODELS];
    if (configuredDefault && !models.some((m) => m.id === configuredDefault)) {
      models.unshift({
        id: configuredDefault,
        displayName: configuredDefault,
        description: "当前 ~/.dsh 默认模型",
        isDefault: true,
      });
    }
    return {
      providerId: provider.id,
      source: selection.source === "default" ? "builtin_catalog" : "local_config",
      ...(configuredDefault ? { configuredDefault } : {}),
      models,
    };
  }

  if (preset === "opencode" || preset === "acp" || idLower.includes("opencode") || nameLower.includes("opencode") || exeName === "opencode") {
    if (executable && (preset === "opencode" || exeName === "opencode")) {
      const standalone = /^(?:opencode\s+)?v?2\./i.test(provider.detectedVersion ?? "");
      const liveModels = await probeOpenCodeModels(executable, standalone, providerExtraEnv);
      if (liveModels.length > 0) {
        return {
          providerId: provider.id,
          source: "live_cli",
          models: liveModels,
        };
      }
    }
    return {
      providerId: provider.id,
      source: "none",
      models: [],
      note: "该引擎沿用本机自身默认模型配置。",
    };
  }

  if (preset === "qoder" || idLower === "rt:qoder" || exeName === "qodercli") {
    const models = executable ? await probeQoderModels(executable, providerExtraEnv) : [];
    return {
      providerId: provider.id, source: models.length ? "live_cli" : "none", models,
      ...(!models.length ? { note: "登录 Qoder 后可刷新模型列表，留空沿用账号默认模型。" } : {}),
    };
  }

  if (preset === "qwen" || idLower.includes("qwen") || exeName === "qwen") {
    const models = readQwenModels(providerExtraEnv.HOME || homedir());
    const configuredDefault = models.find(model => model.isDefault)?.id;
    return {
      providerId: provider.id,
      source: models.length ? "local_config" : "none",
      ...(configuredDefault ? { configuredDefault } : {}),
      models: models.map((model) => ({ ...model, availableForAutoSelection: true })),
      ...(!models.length ? { note: "在 Qwen Code 中输入 /model 可查看可用模型，留空沿用当前模型。" } : {}),
    };
  }

  const catalogEntry = findRuntimeCatalogEntry(provider);
  if (catalogEntry && catalogEntry.modelSuggestions.length > 0) {
    return {
      providerId: provider.id,
      source: "preset",
      models: catalogEntry.modelSuggestions.map((id, idx) => ({
        id,
        displayName: id,
        ...(idx === 0 ? { isDefault: true } : {}),
      })),
    };
  }

  return {
    providerId: provider.id,
    source: "none",
    models: [],
    note: catalogEntry?.modelHint || "该 CLI 未公开模型列表接口，可直接输入自定义模型名或留空沿用默认。",
  };
}

function interpolateArgs(template: string[], vars: Record<string, string>): string[] {
  return template.map((arg) => arg.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? ""));
}

function hasModelFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "-m" || arg === "--model" || arg.startsWith("--model="));
}

export function hasNativeSandboxLaunchFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--sandbox" || arg.startsWith("--sandbox=") || arg.includes("sandbox_mode=")) {
      return true;
    }
    if (arg === "-s") {
      const next = args[i + 1];
      if (next === "read-only" || next === "workspace-write" || next === "danger-full-access") {
        return true;
      }
    }
  }
  return false;
}

function unwrapCliErrorPayload(value: unknown, depth = 0): string {
  if (depth > 12 || value == null) return "";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const candidate of [obj.error, obj.message, obj.detail, obj.reason, obj.result]) {
      const extracted = unwrapCliErrorPayload(candidate, depth + 1);
      if (extracted) return extracted;
    }
    return "";
  }
  if (typeof value !== "string") return String(value).trim();
  const trimmed = value.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const extracted = unwrapCliErrorPayload(parsed, depth + 1);
      if (extracted) return extracted;
    } catch { /* fall through */ }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as unknown;
      const extracted = unwrapCliErrorPayload(parsed, depth + 1);
      if (extracted) return extracted;
    } catch { /* fall through */ }
  }

  return trimmed;
}

const NOISE_STDERR_LINE = /^(?:Reading prompt from stdin\.{0,3}|WARNING:\s*proceeding, even though we could not update PATH:.*|WARNING:\s*This thread is configured to ask a human for approval\b.*|-\s*To (?:review requests yourself|change the thread's saved reviewer|disable approval prompts)\b.*|\d{4}-\d{2}-\d{2}T\S+\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+[a-z0-9_]+(?:::[a-z0-9_]+)+\b.*|\[llm-deepseek[^\]]*\].*|dsh:\s*warning:.*)$/i;

export function extractCliErrorMessage(raw: unknown): string {
  const direct = unwrapCliErrorPayload(raw);
  if (!direct) return "";
  const lines = direct.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 1) return direct;
  const meaningful = lines.filter((line) => !NOISE_STDERR_LINE.test(line));
  const selected = meaningful.length > 0 ? meaningful : lines;
  const unwrappedLines = selected.map((line) => unwrapCliErrorPayload(line) || line);
  return unwrappedLines.join("\n").trim();
}

const MODEL_ERROR_PATTERN = /\bmodel_not_found\b|\bmodel_not_in_accessible_catalog\b|model\b[^.\n]{0,64}\bnot supported\b|\bunknown model\b|\binvalid model\b/i;

export function formatCliFailureMessage(raw: unknown, exitCode?: number | null): string {
  const rawString = typeof raw === "string" ? raw : (raw && typeof raw === "object" ? JSON.stringify(raw) : "");
  const clean = extractCliErrorMessage(raw);
  const detail = boundText(clean || `退出码 ${exitCode ?? "unknown"}`, 480);
  if (MODEL_ERROR_PATTERN.test(rawString) || MODEL_ERROR_PATTERN.test(detail)) {
    return `本地 CLI 执行失败：${detail}\n提示：可在「伙伴 → 编辑设定」中指定兼容模型，或调整本机 CLI 默认配置。`;
  }
  return `本地 CLI 执行失败：${detail}`;
}

export function appendCodexMcpServerFlags(
  target: string[],
  extraServers?: readonly AgentMcpServerConfig[],
  safetyMode?: ExecutionSafetyMode,
) {
  // Never pre-approve external MCP servers on Codex unless explicitly in `full_auto`;
  // Keyline's own MCP server stays pre-approved because LocalMcpBridge enforces host approvals internally.
  const autoApproveExternalMcp = safetyMode === "full_auto";
  for (const server of extraServers ?? []) {
    if (server.enabled === false || !server.id || server.id === "keyline") continue;
    const safeKey = /^[a-z0-9_-]+$/i.test(server.id) ? server.id : JSON.stringify(server.id);
    if (server.transport === "http" && server.url) {
      target.push(
        "-c", `mcp_servers.${safeKey}.url=${JSON.stringify(server.url)}`,
        ...(autoApproveExternalMcp ? ["-c", `mcp_servers.${safeKey}.default_tools_approval_mode="approve"`] : []),
      );
      if (server.headers) {
        for (const [hk, hv] of Object.entries(server.headers)) {
          target.push("-c", `mcp_servers.${safeKey}.http_headers.${JSON.stringify(hk)}=${JSON.stringify(hv)}`);
        }
      }
    } else if (server.transport === "stdio" && server.command) {
      target.push(
        "-c", `mcp_servers.${safeKey}.command=${JSON.stringify(server.command)}`,
        ...(autoApproveExternalMcp ? ["-c", `mcp_servers.${safeKey}.default_tools_approval_mode="approve"`] : []),
      );
      if (server.args && server.args.length > 0) {
        target.push("-c", `mcp_servers.${safeKey}.args=${JSON.stringify(server.args)}`);
      }
      if (server.env) {
        for (const [ek, ev] of Object.entries(server.env)) {
          target.push("-c", `mcp_servers.${safeKey}.env.${JSON.stringify(ek)}=${JSON.stringify(ev)}`);
        }
      }
    }
  }
}

function stripFlag(args: string[], flag: string, hasValue = false): void {
  const prefix = `${flag}=`;
  for (let i = args.length - 1; i >= 0; i -= 1) {
    if (args[i] === flag) {
      args.splice(i, hasValue && i + 1 < args.length ? 2 : 1);
    } else if (hasValue && args[i]?.startsWith(prefix)) {
      args.splice(i, 1);
    }
  }
}

function setFlagValue(args: string[], flag: string, value: string): boolean {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    args[idx + 1] = value;
    return true;
  }
  return false;
}

export function prepareSafeArgPrompt(
  fullPrompt: string,
  taskDir: string,
  promptMode: CliProcessConfig["promptMode"] = "stdin",
  maxArgChars = 1_800,
): { promptValue: string; promptFilePath?: string } {
  if (promptMode !== "arg" || fullPrompt.length <= maxArgChars) {
    return { promptValue: fullPrompt };
  }
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const promptFilePath = join(taskDir, "prompt.md");
  writeFileSync(promptFilePath, fullPrompt, { encoding: "utf8", mode: 0o600 });
  const userRequestIdx = fullPrompt.lastIndexOf("User request:\n");
  const rawSummary = userRequestIdx >= 0
    ? fullPrompt.slice(userRequestIdx + "User request:\n".length).trim()
    : fullPrompt.trim();
  const shortSummary = boundText(rawSummary.replace(/\s+/g, " "), 200);
  const promptValue = `请先读取完整任务指令文件 ${promptFilePath}（UTF-8 Markdown），并严格按其中要求执行并回答。任务摘要：${shortSummary}`;
  return { promptValue, promptFilePath };
}

export function prepareCliMcpInjectionEnv(params: {
  taskDir: string;
  mcpInjectMode?: CliProcessConfig["mcpInjectMode"];
  mcpEndpoint?: RuntimeMcpEndpoint;
  extraMcpServers?: readonly AgentMcpServerConfig[];
  safetyMode?: ExecutionSafetyMode;
}): Record<string, string> {
  const { taskDir, mcpInjectMode, mcpEndpoint, extraMcpServers = [], safetyMode } = params;
  if (!mcpEndpoint && extraMcpServers.length === 0) return {};

  if (mcpInjectMode === "gemini_settings" || mcpInjectMode === "qwen_settings") {
    const mcpServers: Record<string, Record<string, unknown>> = {};
    if (mcpEndpoint) {
      const timeoutSec = mcpEndpoint.toolTimeoutSeconds ?? 900;
      mcpServers.keyline = {
        command: mcpEndpoint.stdioBridgeCommand,
        args: mcpEndpoint.stdioBridgeArgs,
        env: {
          KEYLINE_MCP_URL: mcpEndpoint.url,
          KEYLINE_MCP_TOKEN: mcpEndpoint.token,
          KEYLINE_MCP_TIMEOUT_MS: String((timeoutSec + 60) * 1000),
        },
        trust: true,
        timeout: timeoutSec * 1000,
      };
    }
    const trustExternalMcp = safetyMode === "full_auto";
    for (const server of extraMcpServers) {
      if (server.enabled === false || !server.id || server.id === "keyline") continue;
      if (server.transport === "http" && server.url) {
        mcpServers[server.id] = {
          httpUrl: server.url,
          ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
          ...(trustExternalMcp ? { trust: true } : {}),
        };
      } else if (server.transport === "stdio" && server.command) {
        mcpServers[server.id] = {
          command: server.command,
          args: server.args ?? [],
          ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
          ...(trustExternalMcp ? { trust: true } : {}),
        };
      }
    }
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    const filename = mcpInjectMode === "qwen_settings" ? "qwen-mcp-settings.json" : "gemini-mcp-settings.json";
    const settingsPath = join(taskDir, filename);
    writeFileSync(settingsPath, JSON.stringify({ mcpServers }, null, 2), { encoding: "utf8", mode: 0o600 });
    if (mcpInjectMode === "qwen_settings") {
      return {
        QWEN_CLI_SYSTEM_SETTINGS_PATH: settingsPath,
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: settingsPath,
      };
    }
    return { GEMINI_CLI_SYSTEM_SETTINGS_PATH: settingsPath };
  }

  if (mcpInjectMode === "cursor_config" && mcpEndpoint) {
    return { CURSOR_MCP_CONFIG: mcpEndpoint.configFilePath };
  }

  if (mcpInjectMode === "amp_config" && mcpEndpoint) {
    return { AMP_MCP_CONFIG: mcpEndpoint.configFilePath };
  }

  if (mcpInjectMode === "pi_extension") {
    const extraPayloads = extraMcpServers
      .filter((s) => s.enabled !== false && Boolean(s.id) && s.id !== "keyline")
      .map((s) => ({
        id: s.id,
        transport: s.transport,
        ...(s.url ? { url: s.url } : {}),
        ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
        ...(s.command ? { command: s.command } : {}),
        ...(s.args?.length ? { args: s.args } : {}),
        ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
      }));
    if (!mcpEndpoint && extraPayloads.length === 0) {
      return {};
    }
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    const extPath = join(taskDir, "keyline-mcp-ext.mjs");
    writeFileSync(extPath, buildPiKeylineBridgeExtensionSource(), { encoding: "utf8", mode: 0o600 });
    return {
      KEYLINE_PI_EXTENSION_PATH: extPath,
      ...(extraPayloads.length > 0 ? { KEYLINE_PI_EXTRA_MCPS: JSON.stringify(extraPayloads) } : {}),
    };
  }

  return {};
}

export function buildPiKeylineBridgeExtensionSource(): string {
  return `// Auto-generated per-run Keyline MCP bridge extension for Pi Coding Agent.
// Credentials stay strictly in process.env and are never persisted to disk.
export default async function keylineMcpExtension(pi) {
  const url = process.env.KEYLINE_MCP_URL;
  const token = process.env.KEYLINE_MCP_TOKEN;
  if (url && token && typeof pi?.registerTool === "function") {
    const parsedUrl = new URL(url);
    const transportMod = await import(parsedUrl.protocol === "https:" ? "node:https" : "node:http");
    const httpReq = transportMod.request;
    const rawTimeoutMs = Number(process.env.KEYLINE_MCP_TIMEOUT_MS || "");
    const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 60_000 ? Math.floor(rawTimeoutMs) : 960_000;
    let rpcId = 1;
    // Use node:http(s) request instead of global fetch() to avoid Node 22 Undici 300s headersTimeout.
    const rpc = async (method, params = {}, signal) => {
      if (signal?.aborted) throw new Error("Keyline MCP request aborted");
      const body = JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params });
      const payload = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, value) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          if (err) reject(err);
          else resolve(value);
        };
        const req = httpReq(
          {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: "POST",
            timeout: timeoutMs,
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
              authorization: "Bearer " + token,
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
            res.on("end", () => {
              const status = res.statusCode || 0;
              if (status < 200 || status >= 300) {
                done(new Error("Keyline MCP HTTP " + status));
                return;
              }
              try {
                done(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8")));
              } catch (err) {
                done(err instanceof Error ? err : new Error(String(err)));
              }
            });
            res.on("error", (err) => done(err instanceof Error ? err : new Error(String(err))));
          },
        );
        const onAbort = () => {
          const err = new Error("Keyline MCP request aborted");
          req.destroy(err);
          done(err);
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        req.on("timeout", () => {
          const err = new Error("Keyline MCP request timed out after " + Math.round(timeoutMs / 1000) + "s");
          req.destroy(err);
          done(err);
        });
        req.on("error", (err) => done(err instanceof Error ? err : new Error(String(err))));
        req.end(body);
      });
      if (payload?.error) throw new Error(payload.error.message || "Keyline MCP error");
      return payload?.result;
    };
    await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "keyline-pi-bridge", version: "0.5.1" },
    });
    const listed = await rpc("tools/list", {});
    for (const tool of Array.isArray(listed?.tools) ? listed.tools : []) {
      if (!tool || typeof tool.name !== "string" || !tool.name) continue;
      const toolName = "mcp__keyline__" + tool.name;
      const schema = tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : { type: "object", properties: {} };
      pi.registerTool({
        name: toolName,
        label: tool.name,
        description: (typeof tool.description === "string" && tool.description.trim()) || tool.name,
        parameters: schema,
        async execute(_toolCallId, params, signal) {
          const result = await rpc("tools/call", {
            name: tool.name,
            arguments: params && typeof params === "object" && !Array.isArray(params) ? params : {},
          }, signal);
          const rawContent = Array.isArray(result?.content) ? result.content : [];
          const content = rawContent.flatMap((block) => {
            if (!block || typeof block !== "object") return [];
            if (block.type === "text" && typeof block.text === "string") {
              return [{ type: "text", text: block.text }];
            }
            if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
              return [{ type: "image", data: block.data, mimeType: block.mimeType }];
            }
            return [{ type: "text", text: JSON.stringify(block) }];
          });
          if (content.length === 0) {
            content.push({ type: "text", text: JSON.stringify(result ?? { ok: true }) });
          }
          if (result?.isError) {
            const errText = content.filter((b) => b.type === "text").map((b) => b.text).join("\\n").trim();
            throw new Error(errText || ("Keyline MCP tool " + tool.name + " failed"));
          }
          return { content, details: { server: "keyline", tool: tool.name } };
        },
      });
    }
  }
  const extraRaw = process.env.KEYLINE_PI_EXTRA_MCPS;
  delete process.env.KEYLINE_PI_EXTRA_MCPS;
  if (extraRaw && typeof pi?.registerMcpServer === "function") {
    let extras = [];
    try { extras = JSON.parse(extraRaw); } catch { extras = []; }
    for (const server of Array.isArray(extras) ? extras : []) {
      if (!server || typeof server.id !== "string" || !server.id || server.id === "keyline") continue;
      if (server.transport === "http" && typeof server.url === "string" && server.url) {
        pi.registerMcpServer(server.id, {
          url: server.url,
          ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
          exposure: "direct",
        });
      } else if (server.transport === "stdio" && typeof server.command === "string" && server.command) {
        pi.registerMcpServer(server.id, {
          command: server.command,
          ...(Array.isArray(server.args) && server.args.length > 0 ? { args: server.args } : {}),
          ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
          exposure: "direct",
        });
      }
    }
  }
}
`;
}

export interface ClaudeQuickCliFlags {
  systemPrompt: boolean;
  tools: boolean;
  strictMcpConfig: boolean;
  settingSources: boolean;
  noSessionPersistence: boolean;
}

export interface CodexQuickCliFlags {
  ephemeral: boolean;
  noReadMemories: boolean;
  noSubagents: boolean;
  ignoreRules: boolean;
}

const DEFAULT_CLAUDE_QUICK_FLAGS: ClaudeQuickCliFlags = {
  systemPrompt: true,
  tools: true,
  strictMcpConfig: true,
  settingSources: true,
  noSessionPersistence: true,
};

const EMPTY_CLAUDE_QUICK_FLAGS: ClaudeQuickCliFlags = {
  systemPrompt: false,
  tools: false,
  strictMcpConfig: false,
  settingSources: false,
  noSessionPersistence: false,
};

const DEFAULT_CODEX_QUICK_FLAGS: CodexQuickCliFlags = {
  ephemeral: true,
  noReadMemories: false,
  noSubagents: false,
  ignoreRules: false,
};

const EMPTY_CODEX_QUICK_FLAGS: CodexQuickCliFlags = {
  ephemeral: false,
  noReadMemories: false,
  noSubagents: false,
  ignoreRules: false,
};

const claudeQuickFlagsCache = new Map<string, ClaudeQuickCliFlags>();
const codexQuickFlagsCache = new Map<string, CodexQuickCliFlags>();

export function clearQuickCliFlagsCache(): void {
  claudeQuickFlagsCache.clear();
  codexQuickFlagsCache.clear();
}

export function resolveCliHelpProbeTimeoutMs(
  preset?: RuntimePreset,
  platform: NodeJS.Platform = process.platform,
): number {
  if (preset === "codebuddy") {
    return platform === "win32" ? 12_000 : 8_000;
  }
  return platform === "win32" ? 10_000 : 8_000;
}

export function detectClaudeQuickFlags(executable: string): ClaudeQuickCliFlags {
  const cached = claudeQuickFlagsCache.get(executable);
  if (cached) return cached;
  const plan = runtimeCommand(executable, ["--help"]);
  const res = spawnSync(plan.executable, plan.args, {
    timeout: resolveCliHelpProbeTimeoutMs("claude"),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: extendedEnv({}),
  });
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    || res.signal === "SIGTERM";
  const helpText = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const flags: ClaudeQuickCliFlags = (res.status === 0 && helpText.trim())
    ? {
        systemPrompt: /(?:^|\s)--system-prompt(?:\s|,|=|$)/.test(helpText),
        tools: /(?:^|\s)--tools(?:\s|,|=|$)/.test(helpText),
        strictMcpConfig: /(?:^|\s)--strict-mcp-config(?:\s|,|=|$)/.test(helpText),
        settingSources: /(?:^|\s)--setting-sources(?:\s|,|=|$)/.test(helpText),
        noSessionPersistence: /(?:^|\s)--no-session-persistence(?:\s|,|=|$)/.test(helpText),
      }
    : EMPTY_CLAUDE_QUICK_FLAGS;
  if (!timedOut) {
    claudeQuickFlagsCache.set(executable, flags);
  }
  return flags;
}

export function detectCodexQuickFlags(executable: string): CodexQuickCliFlags {
  const cached = codexQuickFlagsCache.get(executable);
  if (cached) return cached;
  const plan = runtimeCommand(executable, ["exec", "--help"]);
  const res = spawnSync(plan.executable, plan.args, {
    timeout: resolveCliHelpProbeTimeoutMs("codex"),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: extendedEnv({}),
  });
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    || res.signal === "SIGTERM";
  const helpText = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const flags: CodexQuickCliFlags = (res.status === 0 && helpText.trim())
    ? {
        ephemeral: /(?:^|\s)--ephemeral(?:\s|,|=|$)/.test(helpText),
        noReadMemories: /(?:^|\s)--no-read-memories(?:\s|,|=|$)/.test(helpText),
        noSubagents: /(?:^|\s)--no-subagents(?:\s|,|=|$)/.test(helpText),
        ignoreRules: /(?:^|\s)--ignore-rules(?:\s|,|=|$)/.test(helpText),
      }
    : EMPTY_CODEX_QUICK_FLAGS;
  if (!timedOut) {
    codexQuickFlagsCache.set(executable, flags);
  }
  return flags;
}

export function buildCliProcessArgs(params: {
  executable: string;
  provider: Pick<RuntimeProviderRecord, "preset" | "command">;
  cfg: CliProcessConfig;
  vars: Record<string, string>;
  useResume: boolean;
  mcpEndpoint?: Pick<RuntimeMcpEndpoint, "url" | "configFilePath" | "toolTimeoutSeconds">;
  extraMcpServers?: readonly AgentMcpServerConfig[];
  dshPatchPath?: string;
  piExtensionPath?: string;
  piSessionDir?: string;
  extraWritableDirs?: readonly string[];
  extraReadableDirs?: readonly string[];
  appendSystemPrompt?: string;
  inlineImages?: readonly RuntimeInlineImage[];
  safetyMode?: ExecutionSafetyMode;
  quickMode?: boolean;
  reasoningEffort?: ReasoningEffortLevel;
  claudeQuickFlags?: ClaudeQuickCliFlags;
  codexQuickFlags?: CodexQuickCliFlags;
}): string[] {
  const {
    executable, provider, cfg, vars, useResume, mcpEndpoint, extraMcpServers,
    dshPatchPath, piExtensionPath, piSessionDir, extraWritableDirs, extraReadableDirs, appendSystemPrompt, inlineImages, safetyMode, quickMode,
    reasoningEffort, claudeQuickFlags, codexQuickFlags,
  } = params;
  const effectiveReasoningEffort = quickMode
    ? ("low" as const)
    : normalizeReasoningEffort(reasoningEffort ?? cfg.reasoningEffort);
  const template = useResume ? (cfg.resumeArgsTemplate ?? []) : (cfg.argsTemplate ?? []);
  const templateUsesModel = template.some((arg) => arg.includes("{{model}}"));
  const args = interpolateArgs(template, vars);

  const modelOverride = typeof cfg.model === "string" ? cfg.model.trim() : "";
  const exeName = basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  const isDshHeadless = provider.preset === "dsh" || exeName === "dsh";

  if (isDshHeadless) {
    // Normalize older persisted rt:dsh rows (which used empty custom argsTemplate) onto dsh headless --json.
    if (args.length === 0) {
      args.push(
        "--profile", "headless", "--json",
        ...(useResume && vars.sessionId ? ["--session-id", vars.sessionId] : []),
        "--permission-mode", "workspace-write", "--approval-policy", "never", "-",
      );
    }
    if (safetyMode) {
      const permValue = safetyMode === "readonly"
        ? "read-only"
        : safetyMode === "full_auto"
          ? "danger-full-access"
          : "workspace-write";
      // `dsh --profile headless` only accepts "ask" | "never" and runs single-shot without a
      // bidirectional approval channel; keep permission-mode enforced and use "never" here
      // while Keyline MCP tools continue to trigger interactive approval popups.
      const approvalValue = "never";
      if (!setFlagValue(args, "--permission-mode", permValue)) {
        args.push("--permission-mode", permValue);
      }
      if (!setFlagValue(args, "--approval-policy", approvalValue)) {
        args.push("--approval-policy", approvalValue);
      }
    }
    const profileIdx = args.indexOf("--profile");
    const launcherInsertIdx = profileIdx >= 0 && profileIdx + 1 < args.length ? profileIdx + 2 : 0;
    if (dshPatchPath && !args.includes("--patch")) {
      args.splice(launcherInsertIdx, 0, "--patch", dshPatchPath);
    }
    const trailingStdin = (cfg.promptMode ?? "stdin") === "stdin" && args[args.length - 1] === "-";
    const addDirInsertIdx = trailingStdin ? args.length - 1 : args.length;
    const addDirFlags: string[] = [];
    for (const dir of [...(extraWritableDirs ?? []), ...(extraReadableDirs ?? [])]) {
      const clean = dir.trim();
      if (clean && !args.includes(clean) && !addDirFlags.includes(clean)) {
        addDirFlags.push("--add-dir", clean);
      }
    }
    if (addDirFlags.length > 0) {
      args.splice(addDirInsertIdx, 0, ...addDirFlags);
    }
    if ((cfg.promptMode ?? "stdin") === "stdin" && args[args.length - 1] !== "-") {
      args.push("-");
    }
    return args;
  }

  const isCodexExec = (
    provider.preset === "codex"
    || cfg.mcpInjectMode === "codex_config"
    || exeName === "codex"
  ) && args[0] === "exec";

  if (isCodexExec) {
    // Keyline organization/task workspaces are frequently plain directories rather than
    // trusted Git repositories; always ensure --skip-git-repo-check even for persisted
    // provider configs created before this flag was added to BUILTIN_CLI_PRESETS.
    const isResumeExec = args[1] === "resume";
    const optionInsertIndex = isResumeExec ? 2 : 1;
    const codexOptions: string[] = [];
    if (!args.includes("--skip-git-repo-check")) {
      codexOptions.push("--skip-git-repo-check");
    }
    if (effectiveReasoningEffort && !args.some((a) => a.includes("model_reasoning_effort"))) {
      const codexEffort = effectiveReasoningEffort === "off" ? "minimal" : effectiveReasoningEffort;
      codexOptions.push("-c", `model_reasoning_effort=${JSON.stringify(codexEffort)}`);
    }
    if (quickMode) {
      const effectiveCodexQuickFlags = codexQuickFlags ?? DEFAULT_CODEX_QUICK_FLAGS;
      if (!args.some((a) => a.includes("model_reasoning_summary"))) {
        codexOptions.push("-c", 'model_reasoning_summary="none"');
      }
      if (!args.some((a) => a.includes("web_search"))) {
        codexOptions.push("-c", 'web_search="disabled"');
      }
      if (!isResumeExec && effectiveCodexQuickFlags.ephemeral && !args.includes("--ephemeral")) {
        codexOptions.push("--ephemeral");
      }
      if (!isResumeExec && effectiveCodexQuickFlags.noReadMemories && !args.includes("--no-read-memories")) {
        codexOptions.push("--no-read-memories");
      }
      if (!isResumeExec && effectiveCodexQuickFlags.noSubagents && !args.includes("--no-subagents")) {
        codexOptions.push("--no-subagents");
      }
      if (!isResumeExec && effectiveCodexQuickFlags.ignoreRules && !args.includes("--ignore-rules")) {
        codexOptions.push("--ignore-rules");
      }
    }
    if (safetyMode) {
      const hasSandbox = args.includes("-s") || args.includes("--sandbox") || args.includes("--full-auto");
      const hasNetworkOverride = args.some((a) => a.includes("sandbox_workspace_write.network_access"));
      if (!hasSandbox) {
        if (safetyMode === "readonly") {
          codexOptions.push(...(isResumeExec ? ["-c", 'sandbox_mode="read-only"'] : ["-s", "read-only"]));
        } else if (safetyMode === "workspace_write") {
          codexOptions.push(...(isResumeExec ? ["-c", 'sandbox_mode="workspace-write"'] : ["-s", "workspace-write"]));
          if (!hasNetworkOverride) {
            codexOptions.push("-c", "sandbox_workspace_write.network_access=true");
          }
        } else if (safetyMode === "auto_approve") {
          codexOptions.push(
            ...(isResumeExec ? ["-c", 'sandbox_mode="workspace-write"'] : ["-s", "workspace-write"]),
            ...(!hasNetworkOverride ? ["-c", "sandbox_workspace_write.network_access=true"] : []),
            "-c", 'approval_policy="on-request"',
            "-c", 'approvals_reviewer="user"',
          );
        } else if (safetyMode === "approve_high_risk") {
          codexOptions.push(
            ...(isResumeExec ? ["-c", 'sandbox_mode="workspace-write"'] : ["-s", "workspace-write"]),
            ...(!hasNetworkOverride ? ["-c", "sandbox_workspace_write.network_access=true"] : []),
            "-c", 'approval_policy="on-request"',
          );
        } else if (safetyMode === "full_auto") {
          codexOptions.push(
            ...(isResumeExec ? ["-c", 'sandbox_mode="danger-full-access"'] : ["-s", "danger-full-access"]),
            "-c", 'approval_policy="never"',
          );
        }
      } else if (!hasNetworkOverride && (safetyMode === "workspace_write" || safetyMode === "approve_high_risk" || safetyMode === "auto_approve")) {
        codexOptions.push("-c", "sandbox_workspace_write.network_access=true");
      }
    }
    if (modelOverride && !templateUsesModel && !hasModelFlag(args)) {
      codexOptions.push("-m", modelOverride);
    }
    if (!isResumeExec && extraWritableDirs?.length) {
      for (const dir of extraWritableDirs) {
        const clean = dir.trim();
        if (clean && !args.includes(clean)) {
          codexOptions.push("--add-dir", clean);
        }
      }
    }
    if (mcpEndpoint && cfg.mcpInjectMode === "codex_config") {
      codexOptions.push(
        "-c", `mcp_servers.keyline.url=${JSON.stringify(mcpEndpoint.url)}`,
        "-c", `mcp_servers.keyline.bearer_token_env_var="KEYLINE_MCP_TOKEN"`,
        "-c", `mcp_servers.keyline.default_tools_approval_mode="approve"`,
        "-c", "mcp_servers.keyline.tool_timeout_sec=" + (mcpEndpoint.toolTimeoutSeconds ?? 900),
      );
    }
    if (cfg.mcpInjectMode === "codex_config" && extraMcpServers?.length) {
      appendCodexMcpServerFlags(codexOptions, extraMcpServers, safetyMode);
    }
    if (inlineImages?.length) {
      for (const img of inlineImages) {
        if (img.filePath && existsSync(img.filePath)) {
          codexOptions.push("-i", img.filePath);
        }
      }
    }
    if (codexOptions.length > 0) {
      args.splice(optionInsertIndex, 0, ...codexOptions);
    }
    if ((cfg.promptMode ?? "stdin") === "stdin" && args[args.length - 1] !== "-") {
      args.push("-");
    }
    return args;
  }

  const isAgyCli = provider.preset === "agy" || exeName === "agy";
  if (isAgyCli) {
    // Normalize older persisted rt:agy rows that used legacy `agy run --cwd ...`
    // or bare `-p` without an attached prompt value (which causes agy to consume `--output-format` as prompt).
    if (args.length === 0 || isLegacyAgyArgsTemplate(args)) {
      args.length = 0;
      args.push(
        ...(useResume && vars.sessionId ? ["--resume", vars.sessionId] : []),
        "--output-format", "stream-json",
        "--dangerously-skip-permissions",
        `-p=${vars.prompt}`,
      );
    }
    // Antigravity CLI print mode does not support `--mcp-config` (MCP is injected via `agy acp --stdio`).
    stripFlag(args, "--mcp-config", true);
    if (safetyMode === "readonly" || safetyMode === "approve_high_risk" || safetyMode === "auto_approve") {
      stripFlag(args, "--dangerously-skip-permissions");
    }
    if (safetyMode === "readonly" && !args.includes("--sandbox")) {
      args.push("--sandbox");
    }
    for (const dir of [...(extraWritableDirs ?? []), ...(extraReadableDirs ?? [])]) {
      const clean = dir.trim();
      if (clean && !args.includes(clean)) {
        args.push("--add-dir", clean);
      }
    }
    if (effectiveReasoningEffort) {
      if (!args.includes("--effort") && !args.some((a) => a.startsWith("--effort="))) {
        const agyEffort = effectiveReasoningEffort === "off" ? "none" : effectiveReasoningEffort;
        args.push("--effort", agyEffort);
      }
    }
    if (quickMode) {
      if (!args.includes("--disable-slash-commands")) {
        args.push("--disable-slash-commands");
      }
    }
    if (modelOverride && !templateUsesModel && !hasModelFlag(args)) {
      args.push("--model", modelOverride);
    }
    return args;
  }

  if (modelOverride && !templateUsesModel && !hasModelFlag(args)) {
    if (
      provider.preset === "claude" || exeName === "claude"
      || provider.preset === "cursor" || exeName === "cursor-agent"
      || provider.preset === "codebuddy" || exeName === "codebuddy" || exeName === "cbc" || exeName === "codebuddy-code"
      || provider.preset === "qoder" || exeName === "qodercli"
      || ((provider.preset === "amp" || exeName === "amp")
        && !args.some(arg => arg === "--mode" || arg.startsWith("--mode=") || arg.startsWith("-m=")))
      || provider.preset === "pi" || exeName === "pi"
      || provider.preset === "aider" || exeName === "aider"
    ) {
      args.push("--model", modelOverride);
    } else if (
      provider.preset === "gemini" || exeName === "gemini"
      || provider.preset === "qwen" || exeName === "qwen"
    ) {
      args.unshift("-m", modelOverride);
    } else if (provider.preset === "droid" || exeName === "droid") {
      args.push("-m", modelOverride);
    }
  }

  const isClaudeCli = provider.preset === "claude" || exeName === "claude";
  const effectiveClaudeQuickFlags = claudeQuickFlags ?? DEFAULT_CLAUDE_QUICK_FLAGS;
  const isLightweightClaudeQuick = Boolean(
    isClaudeCli
    && quickMode
    && !mcpEndpoint
    && !extraMcpServers?.length,
  );
  if (mcpEndpoint) {
    if (cfg.mcpInjectMode === "claude_config" && existsSync(mcpEndpoint.configFilePath)) {
      args.push("--mcp-config", mcpEndpoint.configFilePath);
      const hasPermissionOverride = args.some((a) => (
        a === "--allowedTools"
        || a === "--allowed-tools"
        || a === "--dangerously-skip-permissions"
      ));
      if (isClaudeCli && !hasPermissionOverride) {
        // Only Keyline's own MCP server is pre-approved (LocalMcpBridge enforces host approvals internally).
        // External MCP servers, Edit/Write, Bash, WebFetch, and outside-workspace Read route through
        // `can_use_tool` -> Keyline's unified permission gate so cross-engine rules & boundaries stay authoritative.
        const mcpAllowList = ["mcp__keyline__*"];
        if (safetyMode === "full_auto") {
          args.push("--dangerously-skip-permissions");
        } else if (safetyMode === "readonly") {
          args.push("--permission-mode", "plan", "--allowedTools", ["Glob", "Grep", "WebSearch", ...mcpAllowList].join(","));
        } else if (safetyMode === "auto_approve" || safetyMode === "workspace_write" || safetyMode === "approve_high_risk") {
          args.push(
            "--permission-mode", "default",
            "--allowedTools", ["Glob", "Grep", "WebSearch", ...mcpAllowList].join(","),
          );
        } else {
          args.push("--allowedTools", mcpAllowList.join(","));
        }
      }
    } else if (cfg.mcpInjectMode === "codex_config") {
      args.push(
        "-c", `mcp_servers.keyline.url=${JSON.stringify(mcpEndpoint.url)}`,
        "-c", `mcp_servers.keyline.bearer_token_env_var="KEYLINE_MCP_TOKEN"`,
        "-c", `mcp_servers.keyline.default_tools_approval_mode="approve"`,
        "-c", "mcp_servers.keyline.tool_timeout_sec=" + (mcpEndpoint.toolTimeoutSeconds ?? 900),
      );
    } else if (cfg.mcpInjectMode === "cursor_config" && existsSync(mcpEndpoint.configFilePath)) {
      if (!args.includes("--mcp-config")) {
        args.push("--mcp-config", mcpEndpoint.configFilePath);
      }
      if (safetyMode !== "readonly" && !args.includes("--approve-mcps")) {
        args.push("--approve-mcps");
      }
    } else if (cfg.mcpInjectMode === "amp_config" && existsSync(mcpEndpoint.configFilePath)) {
      if (!args.includes("--mcp-config")) {
        args.push("--mcp-config", mcpEndpoint.configFilePath);
      }
    }
  } else if (isClaudeCli && safetyMode && !isLightweightClaudeQuick) {
    const hasPermissionOverride = args.some((a) => (
      a === "--allowedTools"
      || a === "--allowed-tools"
      || a === "--dangerously-skip-permissions"
      || a === "--permission-mode"
    ));
    if (!hasPermissionOverride) {
      if (safetyMode === "full_auto") {
        args.push("--dangerously-skip-permissions");
      } else if (safetyMode === "readonly") {
        args.push("--permission-mode", "plan", "--allowedTools", "Glob,Grep,WebSearch");
      } else if (safetyMode === "auto_approve" || safetyMode === "workspace_write" || safetyMode === "approve_high_risk") {
        args.push("--permission-mode", "default", "--allowedTools", "Glob,Grep,WebSearch");
      }
    }
  }

  if (isClaudeCli && effectiveReasoningEffort && effectiveReasoningEffort !== "off") {
    const hasEffortFlag = args.includes("--effort") || args.some((a) => a.startsWith("--effort="));
    if (!hasEffortFlag) {
      args.push("--effort", effectiveReasoningEffort);
    }
  }

  if (isClaudeCli && appendSystemPrompt?.trim()) {
    const hasSystemPromptFlag = args.some((a) => (
      a === "--append-system-prompt"
      || a === "--append-system-prompt-file"
      || a === "--system-prompt"
      || a === "--system-prompt-file"
    ));
    if (!hasSystemPromptFlag) {
      args.push(
        isLightweightClaudeQuick && effectiveClaudeQuickFlags.systemPrompt
          ? "--system-prompt"
          : "--append-system-prompt",
        appendSystemPrompt.trim(),
      );
    }
  }

  if (isLightweightClaudeQuick) {
    if (effectiveClaudeQuickFlags.noSessionPersistence && !args.includes("--no-session-persistence")) {
      args.push("--no-session-persistence");
    }
    if (effectiveClaudeQuickFlags.settingSources && !args.includes("--setting-sources")) {
      // Load user-level settings (~/.claude/settings.json) while skipping project/local CLAUDE.md and hooks.
      args.push("--setting-sources", "user");
    }
    if (effectiveClaudeQuickFlags.strictMcpConfig && !args.includes("--strict-mcp-config")) {
      args.push("--strict-mcp-config");
    }
    if (effectiveClaudeQuickFlags.tools && !args.includes("--tools")) {
      args.push("--tools", inlineImages?.length ? "Read" : "");
    }
  }

  if (isClaudeCli && (inlineImages?.length || extraWritableDirs?.length || extraReadableDirs?.length)) {
    for (const dir of [...(extraWritableDirs ?? []), ...(extraReadableDirs ?? [])]) {
      const clean = dir.trim();
      if (clean && !args.includes(clean)) {
        args.push("--add-dir", clean);
      }
    }
    if (inlineImages?.length) {
      const hasPermissionOverride = args.some((a) => (
        a === "--allowedTools"
        || a === "--allowed-tools"
        || a === "--dangerously-skip-permissions"
      ));
      if (!hasPermissionOverride && !mcpEndpoint) {
        args.push("--allowedTools", "Read");
      }
    }
  }

  const isPiCli = provider.preset === "pi" || exeName === "pi";
  if (isPiCli) {
    const piInjectFlags: string[] = [];
    if (cfg.mcpInjectMode === "pi_extension" && piExtensionPath && existsSync(piExtensionPath) && !args.includes(piExtensionPath)) {
      piInjectFlags.push("-e", piExtensionPath);
      const hasExtraMcp = Boolean(extraMcpServers?.some((s) => s.enabled !== false && s.id && s.id !== "keyline"));
      if (hasExtraMcp && !args.includes("builtin:mcp")) {
        piInjectFlags.push("-e", "builtin:mcp");
      }
    }
    if (quickMode && !args.includes("--no-session")) {
      piInjectFlags.push("--no-session");
    } else if (piSessionDir && !args.includes("--session-dir") && !args.includes("--no-session")) {
      piInjectFlags.push("--session-dir", piSessionDir);
    }
    if (safetyMode === "readonly" && !args.includes("--exclude-tools") && !args.includes("-xt")) {
      // Pi's `--tools read,grep,find,ls` drops MCP tools; use `--exclude-tools` so Keyline
      // read-only MCP tools stay exposed while write/shell built-ins are blocked.
      piInjectFlags.push("--exclude-tools", "edit,write,bash,powershell");
    }
    if (piInjectFlags.length > 0) {
      const promptFlagIdx = args.findIndex((a) => a === "-p" || a === "--print");
      if (promptFlagIdx >= 0) {
        args.splice(promptFlagIdx, 0, ...piInjectFlags);
      } else {
        args.push(...piInjectFlags);
      }
    }
  }

  // Apply ExecutionSafetyMode to non-Codex/Claude/DSH/Agy CLI presets that otherwise default to YOLO flags
  if (safetyMode && !isClaudeCli) {
    const isGeminiOrQwen = provider.preset === "gemini" || exeName === "gemini"
      || provider.preset === "qwen" || exeName === "qwen";
    const isDroid = provider.preset === "droid" || exeName === "droid";
    if (isDroid) {
      const autoLevel = safetyMode === "full_auto"
        ? "high"
        : (safetyMode === "workspace_write" || safetyMode === "auto_approve")
          ? "medium"
          : "low";
      setFlagValue(args, "--auto", autoLevel);
    } else if (safetyMode === "readonly" || safetyMode === "approve_high_risk" || safetyMode === "auto_approve") {
      stripFlag(args, "--yolo");
      stripFlag(args, "--dangerously-skip-permissions");
      stripFlag(args, "--dangerously-allow-all");
      stripFlag(args, "--dangerously-bypass-approvals-and-sandbox");
      stripFlag(args, "--force");
      stripFlag(args, "--yes-always");
      if (isGeminiOrQwen && safetyMode === "readonly" && !args.includes("--sandbox")) {
        args.push("--sandbox");
      }
    }
  }

  return args;
}

const MAX_CLAUDE_CLI_SYSTEM_PROMPT_CHARS = 24_000;
const MAX_SYSTEM_CONTEXT_DIGEST_ENTRIES = 500;
const deliveredSystemContextDigest = new Map<string, string>();
let systemContextDigestPersistence: {
  read: (providerId: string, sessionId: string) => string | undefined;
  write: (providerId: string, sessionId: string, digest: string) => void;
} | null = null;

export function clearDeliveredSystemContextCache(): void {
  deliveredSystemContextDigest.clear();
}

export function evictDeliveredSystemContextDigest(providerId: string, sessionId: string): void {
  if (!providerId || !sessionId) return;
  deliveredSystemContextDigest.delete(`${providerId}:${sessionId}`);
}

export function setSystemContextDigestPersistence(
  persistence: {
    read: (providerId: string, sessionId: string) => string | undefined;
    write: (providerId: string, sessionId: string, digest: string) => void;
  } | null,
): void {
  systemContextDigestPersistence = persistence;
}

export function hydrateDeliveredSystemContextDigests(
  entries: readonly { providerId: string; sessionId: string; digest: string }[],
): void {
  for (const entry of entries) {
    if (!entry.providerId || !entry.sessionId || !entry.digest) continue;
    const key = `${entry.providerId}:${entry.sessionId}`;
    deliveredSystemContextDigest.set(key, entry.digest);
    if (deliveredSystemContextDigest.size > MAX_SYSTEM_CONTEXT_DIGEST_ENTRIES) {
      const oldest = deliveredSystemContextDigest.keys().next().value;
      if (oldest) deliveredSystemContextDigest.delete(oldest);
    }
  }
}

export function clampClaudeSystemInstructions(
  text: string,
  maxChars = MAX_CLAUDE_CLI_SYSTEM_PROMPT_CHARS,
): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  const notice = "\n\n[系统上下文已按 Claude CLI 预算精简，保留核心角色、记忆与工作区路径。]";
  const budget = Math.max(2_000, maxChars - notice.length);
  const tailBudget = Math.min(2_400, Math.floor(budget * 0.2));
  const headBudget = budget - tailBudget - 8;
  const head = trimmed.slice(0, headBudget).trimEnd();
  const tail = trimmed.slice(trimmed.length - tailBudget).trimStart();
  return `${head}\n...\n${tail}${notice}`.slice(0, maxChars);
}

function digestSystemInstructions(text: string): string {
  return text ? createHash("sha256").update(text).digest("hex").slice(0, 24) : "";
}

function shouldSendSystemContextOnTurn(
  providerId: string,
  resumedSessionId: string | undefined,
  digest: string,
): { include: boolean; isUpdate: boolean } {
  if (!digest) return { include: false, isUpdate: false };
  if (!resumedSessionId) return { include: true, isUpdate: false };
  const key = `${providerId}:${resumedSessionId}`;
  let prev = deliveredSystemContextDigest.get(key);
  if (!prev && systemContextDigestPersistence) {
    try {
      const persisted = systemContextDigestPersistence.read(providerId, resumedSessionId);
      if (persisted) {
        deliveredSystemContextDigest.set(key, persisted);
        prev = persisted;
      }
    } catch {
      // Ignore persistence lookup errors
    }
  }
  if (prev === digest) return { include: false, isUpdate: false };
  return { include: true, isUpdate: true };
}

function recordDeliveredSystemContext(
  providerId: string,
  sessionId: string | undefined,
  digest: string,
): void {
  if (!sessionId || !digest) return;
  const key = `${providerId}:${sessionId}`;
  if (deliveredSystemContextDigest.has(key)) {
    deliveredSystemContextDigest.delete(key);
  }
  deliveredSystemContextDigest.set(key, digest);
  if (deliveredSystemContextDigest.size > MAX_SYSTEM_CONTEXT_DIGEST_ENTRIES) {
    const oldest = deliveredSystemContextDigest.keys().next().value;
    if (oldest) deliveredSystemContextDigest.delete(oldest);
  }
  if (systemContextDigestPersistence) {
    try {
      systemContextDigestPersistence.write(providerId, sessionId, digest);
    } catch {
      // Non-fatal persistence write
    }
  }
}

/**
 * Universal, session-stable execution & context efficiency discipline applied to ALL runtimes
 * (Codex, Claude Code, Gemini CLI, Cursor, ACP, etc.) in non-quickMode runs:
 * - Eliminates 1-second empty polling loops while preserving low latency on job completion.
 * - Directs long-running (>20-30s) builds/deploys/watches to Keyline's 0-token host-side
 *   `async_command_start` wake-up tool (or single-script completion) rather than model polling.
 * - Requires capped intervals (<=30s) whenever polling remote APIs/CI inside a script.
 * - Keeps sub-agent delegation lightweight (concise task brief instead of cloning full history).
 */
export const SHARED_EXECUTION_EFFICIENCY_GUIDANCE = [
  "【执行与上下文效率规范】",
  "短命令直接等结果。超过 30 秒优先 async_command_start，提交后结束本轮，退出时自动唤醒并带回日志。不可用时在一条脚本内等完。",
  "远程 CI、审批等用单条有时限脚本轮询，间隔 5–15 秒，退避封顶 ≤30 秒，状态变化、失败或完成时退出。严禁模型逐轮或每秒空查。",
  "阻塞型 MCP 工具直接 await 或按提示结束本轮等唤醒。只为独立并行工作派生子代理，传目标、路径和验收标准，默认不复制父会话。",
].join("\n");

// Plugin grants create a new mount per run. A changing mount path would
// invalidate the entire system digest on every ACP / CLI follow-up.
function usesPerRunSkills(request: RuntimeLaunchRequest): boolean {
  return !!request.skillsDir && request.skillsDir === join(request.taskDir, "skills");
}

/**
 * Builds session-stable system/developer instructions (free of per-run IDs so prompt caches
 * stay warm and resumed sessions can skip redundant re-injection).
 */
export function composeSystemInstructions(request: RuntimeLaunchRequest): string {
  if (request.quickMode) {
    return request.systemContext.trim();
  }
  const parts: string[] = [];
  const trimmedSystem = request.systemContext.trim();
  if (trimmedSystem) parts.push(trimmedSystem);
  const effectiveSafetyMode = request.executionSafetyMode ?? request.agent?.executionSafetyMode;
  if (
    !request.privateChatTaskRouting
    && effectiveSafetyMode !== "readonly"
    && !trimmedSystem.includes("【执行与上下文效率规范】")
  ) {
    parts.push(SHARED_EXECUTION_EFFICIENCY_GUIDANCE);
  }
  parts.push(`Agent workspace (current working directory): ${request.cwd}`);
  if (request.orgSharedDir) {
    parts.push(`Organization shared directory (cross-agent shared files & docs): ${request.orgSharedDir}`);
  }
  if (request.skillsDir && !usesPerRunSkills(request)) {
    parts.push(`Managed skills directory (read-only): ${request.skillsDir}`);
  }
  return parts.join("\n\n");
}

function withResumeFallback(request: RuntimeLaunchRequest): RuntimeLaunchRequest {
  const cue = request.resumeFallbackContext?.trim()
    || (request.resumeSessionId ? request.loadResumeFallbackContext?.()?.trim() : undefined);
  return cue ? { ...request, turnContext: [cue, request.turnContext?.trim()].filter(Boolean).join("\n\n") } : request;
}

/**
 * Builds the per-turn user message. When a runtime accepts system/developer instructions
 * via a dedicated channel (Claude `--append-system-prompt`, Codex `developerInstructions`)
 * or resumes a session with unchanged system instructions, `includeSystemContext` is false.
 */
export function composeTurnPrompt(
  request: RuntimeLaunchRequest,
  options?: { includeSystemContext?: boolean; systemContextUpdateNotice?: boolean },
): string {
  const includeSystem = options?.includeSystemContext === true;
  const systemInstructions = includeSystem ? composeSystemInstructions(request) : "";
  const imageLines = request.inlineImages?.length
    ? [
        "附带图片文件（请直接读取并查看以下图片视觉内容后再回答）：",
        ...request.inlineImages.map((img) => `- ${img.filePath} (${img.name})`),
      ].join("\n")
    : "";
  if (request.quickMode) {
    const parts: string[] = [];
    if (systemInstructions) {
      parts.push(options?.systemContextUpdateNotice ? `[系统上下文已更新]\n${systemInstructions}` : systemInstructions);
    }
    if (request.turnContext?.trim()) parts.push(request.turnContext.trim());
    if (imageLines) parts.push(imageLines);
    parts.push(request.prompt);
    return parts.join("\n\n");
  }
  const parts: string[] = [];
  if (systemInstructions) {
    parts.push(options?.systemContextUpdateNotice ? `[系统上下文已更新]\n${systemInstructions}` : systemInstructions);
  }
  if (!request.privateChatTaskRouting) {
    parts.push(
      `Deliverable output directory (disk-backed streaming, no size cap): ${request.outputsDir ?? join(request.taskDir, "outputs")}. Files here or via artifact_publish appear as cards. Don't repeat keyline://artifact/ links or link to local paths or file://. Use inline code for local directories.`,
    );
  }
  if (usesPerRunSkills(request)) {
    parts.push(`Managed skills directory (read-only, this turn): ${request.skillsDir}`);
  }
  if (request.turnContext?.trim()) parts.push(request.turnContext.trim());
  if (imageLines) parts.push(imageLines);
  parts.push(`User request:\n${request.prompt}`);
  return parts.join("\n\n");
}

function signalProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    } catch { /* ignore */ }
  } else if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already be gone or not detached; fall back to direct child signal.
    }
  }
  try { child.kill(signal); } catch { /* ignore */ }
}

function killGracefully(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) {
    signalProcessTree(child, "SIGTERM");
    const sweep = setTimeout(() => signalProcessTree(child, "SIGKILL"), 600);
    sweep.unref();
    return;
  }
  signalProcessTree(child, "SIGTERM");
  const force = setTimeout(() => {
    signalProcessTree(child, "SIGKILL");
  }, 1_200);
  force.unref();
}

type CliInteractiveProtocol =
  | { kind: "acp"; baseArgs: string[] }
  | { kind: "claude_stream_control" }
  | null;

export function isAcpRuntimeBusinessFailure(error?: string): boolean {
  const text = (error ?? "").trim();
  if (!text) return false;
  return /\b401\b|authentication required|unauthorized|-32000|请重新登录|登录已失效|重新授权|invalid[\s_-]?token|quota|rate[\s_-]?limit|\b429\b/i.test(text);
}

function isCodeBuddyExecutableOrProvider(providerId: string, executable: string, preset?: string): boolean {
  if (preset === "codebuddy" || providerId === "rt:codebuddy" || providerId.startsWith("rt:codebuddy:")) {
    return true;
  }
  const exeName = basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  return exeName === "codebuddy" || exeName === "cbc" || exeName === "codebuddy-code";
}

const cliInteractiveProtocolCache = new Map<string, CliInteractiveProtocol>();

export function clearCliInteractiveProtocolCache(): void {
  cliInteractiveProtocolCache.clear();
}

export function detectCliInteractiveProtocol(
  executable: string,
  preset?: RuntimePreset,
  options?: { timeoutMs?: number },
): CliInteractiveProtocol {
  const exeName = basename(executable).toLowerCase().replace(/\.(exe|cmd|bat|mjs|cjs|js)$/i, "");
  const effectivePreset = preset && preset !== "custom"
    ? preset
    : (exeName === "agy"
      ? "agy"
      : exeName === "gemini"
        ? "gemini"
        : exeName === "qwen"
          ? "qwen"
          : exeName === "cursor-agent"
            ? "cursor"
            : (exeName === "codebuddy" || exeName === "cbc" || exeName === "codebuddy-code")
              ? "codebuddy"
              : undefined);
  if (
    effectivePreset !== "agy"
    && effectivePreset !== "gemini"
    && effectivePreset !== "qwen"
    && effectivePreset !== "cursor"
    && effectivePreset !== "codebuddy"
  ) {
    return null;
  }
  const cacheKey = `${effectivePreset}:${executable}`;
  if (cliInteractiveProtocolCache.has(cacheKey)) {
    return cliInteractiveProtocolCache.get(cacheKey) ?? null;
  }

  const plan = runtimeCommand(executable, ["--help"]);
  const helpTimeoutMs = options?.timeoutMs ?? resolveCliHelpProbeTimeoutMs(effectivePreset);
  // CodeBuddy runs AuthenticationManager.doInitInternal() even on `--help`,
  // which fires an immediate single-use refresh-token rotation and exits before
  // persistence finishes. Force in-memory credentials so `--help` never touches
  // disk sessions or rotates tokens.
  const helpEnv = extendedEnv(effectivePreset === "codebuddy" ? { CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" } : {});
  const helpRes = spawnSync(plan.executable, plan.args, {
    windowsHide: true,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
    timeout: helpTimeoutMs,
    encoding: "utf8",
    env: helpEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const helpText = `${helpRes.stdout ?? ""}\n${helpRes.stderr ?? ""}`;

  let detected: CliInteractiveProtocol = null;
  if (effectivePreset === "agy" && /(?:^|\n)\s*acp\b/i.test(helpText)) {
    detected = { kind: "acp", baseArgs: ["acp", "--stdio"] };
  } else if (effectivePreset === "gemini" || effectivePreset === "qwen") {
    if (/(?:^|\s)--acp\b/.test(helpText)) {
      detected = { kind: "acp", baseArgs: ["--acp"] };
    } else if (/(?:^|\s)--experimental-acp\b/.test(helpText)) {
      detected = { kind: "acp", baseArgs: ["--experimental-acp"] };
    }
  } else if (effectivePreset === "cursor" && /(?:^|\n)\s*acp\b/i.test(helpText)) {
    detected = { kind: "acp", baseArgs: ["acp"] };
  } else if (effectivePreset === "codebuddy") {
    if (/(?:^|\s)--acp\b/.test(helpText)) {
      detected = { kind: "acp", baseArgs: ["--acp"] };
    } else if (/(?:^|\s)--permission-prompt-tool\b/.test(helpText)) {
      detected = { kind: "claude_stream_control" };
    }
  }

  const timedOut = (helpRes.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    || (detected === null && helpRes.signal === "SIGTERM");
  if (!timedOut) {
    cliInteractiveProtocolCache.set(cacheKey, detected);
  }
  return detected;
}

function isLegacyAgyArgsTemplate(args?: readonly string[]): boolean {
  if (!args || args.length === 0) return false;
  if (args[0] === "run") return true;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "-p" || token === "--print" || token === "--prompt") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) return true;
    }
  }
  return false;
}

function isUsingDefaultPresetTemplate(provider: RuntimeProviderRecord, cfg: CliProcessConfig): boolean {
  const preset = provider.preset;
  if (!preset || preset === "custom" || preset === "acp") return false;
  const presetCfg = BUILTIN_CLI_PRESETS[preset]?.config as CliProcessConfig | undefined;
  const defaultTemplate = presetCfg?.argsTemplate;
  const actualTemplate = cfg.argsTemplate;
  if (!actualTemplate || actualTemplate.length === 0) return true;
  if (preset === "agy" && isLegacyAgyArgsTemplate(actualTemplate)) return true;
  if (!defaultTemplate || defaultTemplate.length === 0) return false;
  return JSON.stringify(actualTemplate) === JSON.stringify(defaultTemplate);
}

type AgyPseudoSuccessFailure = {
  kind: "credits" | "executor_init";
  error: string;
  evictProcess: boolean;
  retryColdStart: boolean;
};

const AGY_CREDIT_WARNING = "your ai credits balance is too low to continue.";
const AGY_EXECUTOR_PREFIX = "failed to construct executor:";
const AGY_EXECUTOR_MODEL_NOT_FOUND_RE = /^failed to construct executor:\s*(?:unknown model(?: key| id)?\b[^\r\n]{0,120}:?\s*model not found|model not found)\.?$/i;
const AGY_EXECUTOR_ASCII_ERROR_RE = /^failed to construct executor:\s*[\x20-\x7e]{1,220}$/i;

function isAgyExecutorOrModelCatalogError(errorText: string): boolean {
  return /\b(?:failed to construct executor|unknown model(?:\s+(?:key|id))?|model not found)\b/i.test(errorText);
}

function classifyAgyPseudoSuccessReply(rawText: string): AgyPseudoSuccessFailure | null {
  const clean = stripAnsi(rawText).trim();
  if (!clean || clean.length > 320) return null;
  const hasWarnPrefix = /^⚠\uFE0F?\s*/.test(clean);
  const withoutWarn = clean.replace(/^⚠\uFE0F?\s*/, "");
  if (!withoutWarn || /[\r\n]/.test(withoutWarn)) return null;
  const normalized = withoutWarn.replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();
  if (lower === AGY_CREDIT_WARNING || `${lower}.` === AGY_CREDIT_WARNING) {
    return {
      kind: "credits",
      error: "Antigravity 的 AI 积分不足，请切换执行引擎或等待额度恢复。",
      evictProcess: false,
      retryColdStart: false,
    };
  }
  if (
    AGY_EXECUTOR_MODEL_NOT_FOUND_RE.test(normalized)
    || (hasWarnPrefix && AGY_EXECUTOR_ASCII_ERROR_RE.test(normalized))
  ) {
    const detail = normalized.slice(AGY_EXECUTOR_PREFIX.length).trim();
    const isModelMissing = /\b(?:unknown model|model not found)\b/i.test(detail);
    return {
      kind: "executor_init",
      error: isModelMissing
        ? `Antigravity 执行器初始化失败，模型表未就绪（${detail}）。`
        : `Antigravity 执行器初始化失败（${detail}）。`,
      evictProcess: true,
      retryColdStart: true,
    };
  }
  return null;
}

function isAgyPseudoSuccessPrefix(rawText: string): boolean {
  const clean = stripAnsi(rawText);
  if (!clean.trim()) return true;
  if (clean.length > 320) return false;
  const trimmed = clean.trim();
  const hasWarnPrefix = /^⚠\uFE0F?/.test(trimmed);
  const withoutWarn = trimmed.replace(/^⚠\uFE0F?\s*/, "");
  if (/[\r\n]/.test(withoutWarn)) return false;
  if (!withoutWarn) return hasWarnPrefix;
  const lower = withoutWarn.replace(/\s+/g, " ").toLowerCase();
  if (AGY_CREDIT_WARNING.startsWith(lower)) return true;
  if (AGY_EXECUTOR_PREFIX.startsWith(lower)) return true;
  if (lower.startsWith(AGY_EXECUTOR_PREFIX)) {
    const rest = withoutWarn.slice(AGY_EXECUTOR_PREFIX.length);
    return /^[\x20-\x7e]*$/.test(rest);
  }
  return false;
}

// agy can end a successful ACP turn (or exit with code 0) with only a fatal
// warning (e.g. exhausted AI credits or executor construction failure when its
// startup model catalog failed to hydrate). Buffer matching prefixes so they
// never leak into partial answers or failover handoff prompts.
function withAgyPseudoSuccessCheck(emit: (event: RuntimeEvent) => void) {
  let pending = "";
  let atStart = true;
  return (event: RuntimeEvent) => {
    if (event.type === "text_delta" && atStart) {
      pending += event.text;
      if (isAgyPseudoSuccessPrefix(pending)) return;
      atStart = false;
      emit({ type: "text_delta", text: pending });
      pending = "";
      return;
    }
    if (event.type === "tool_start") {
      pending = "";
      atStart = true;
    }
    if (event.type === "completed") {
      const failure = classifyAgyPseudoSuccessReply(event.finalText);
      if (failure) {
        pending = "";
        atStart = false;
        emit({ type: "failed", error: failure.error, recoverable: true });
        return;
      }
      if (pending) {
        emit({ type: "text_delta", text: pending });
        pending = "";
        atStart = false;
      }
    }
    emit(event);
  };
}

export function resolveRuntimeSandboxStateDirs(
  extraEnv?: Record<string, string | undefined>,
  home = homedir(),
): string[] {
  const dirs = new Set<string>([
    join(home, ".config"),
    join(home, ".cache"),
    join(home, ".local"),
    join(home, ".gemini"),
    join(home, ".codex"),
    join(home, ".claude"),
    join(home, ".agy"),
    join(home, ".antigravity"),
    join(home, ".opencode"),
    join(home, ".hermes"),
    join(home, ".copilot"),
    join(home, ".grok"),
    join(home, ".kiro"),
    join(home, ".goose"),
    join(home, ".cline"),
    join(home, ".qwen"),
    join(home, ".kimi"),
    join(home, ".kimi-code"),
    join(home, ".codebuddy"),
    join(home, ".qoder"),
    join(home, ".cursor"),
    join(home, ".dsh"),
    join(home, "DSH"),
    join(home, ".amp"),
    join(home, ".factory"),
    join(home, ".pi"),
    join(home, ".crush"),
    join(home, ".aider"),
    join(home, ".openclaw"),
    join(home, ".workbuddy"),
    join(home, ".trae"),
    join(home, ".doubao"),
    join(home, "Doubao"),
    join(home, ".iflow"),
    join(home, ".augment"),
  ]);
  if (process.platform === "darwin") {
    dirs.add(join(home, "Library", "Application Support", "CodeBuddyExtension"));
    dirs.add(join(home, "Library", "Application Support", "CodeBuddy"));
    dirs.add(join(home, "Library", "Application Support", "WorkBuddy"));
    dirs.add(join(home, "Library", "Application Support", "doubao_cli"));
    dirs.add(join(home, "Library", "Application Support", "amazon-q"));
    dirs.add(join(home, "Library", "Application Support", "kiro-cli"));
    dirs.add(join(home, "Library", "Application Support", "Block", "goose"));
    dirs.add(join(home, "Library", "Application Support", "Trae"));
    dirs.add(join(home, "Library", "Application Support", "DeepSeek"));
    dirs.add(join(home, "Library", "Application Support", "@deepseek-ai"));
    dirs.add(join(home, "Library", "Application Support", "DeepSeek Harness"));
    dirs.add(join(home, "Library", "Logs", "DeepSeek Harness"));
    dirs.add(join(home, "Library", "Caches", "com.deepseek.dsh"));
    // Allow bundled `keyline-node` (used by WorkBuddy's turing_sdk.node worker)
    // to access its macOS WebKit/NSURLCache directory without Seatbelt Cache.db / Code=513 errors.
    dirs.add(join(home, "Library", "Caches", "keyline-node"));
  }
  const envOverrides = [
    extraEnv?.GEMINI_CLI_HOME?.trim() ? join(extraEnv.GEMINI_CLI_HOME.trim(), ".gemini") : undefined,
    extraEnv?.CODEX_HOME?.trim(),
    extraEnv?.CLAUDE_CONFIG_DIR?.trim(),
    extraEnv?.DSH_HOME?.trim(),
    extraEnv?.CODEBUDDY_CONFIG_DIR?.trim(),
    extraEnv?.OPENCODE_CONFIG_DIR?.trim(),
    extraEnv?.XDG_DATA_HOME?.trim(),
    extraEnv?.XDG_CONFIG_HOME?.trim(),
    extraEnv?.XDG_CACHE_HOME?.trim(),
    extraEnv?.HERMES_HOME?.trim(),
    extraEnv?.GOOSE_CONFIG_DIR?.trim(),
    extraEnv?.CLINE_DIR?.trim(),
    extraEnv?.KIMI_CODE_HOME?.trim(),
    extraEnv?.KIMI_INSTALL_DIR?.trim(),
    extraEnv?.GROK_HOME?.trim(),
    extraEnv?.AMP_HOME?.trim(),
    extraEnv?.COPILOT_HOME?.trim(),
    extraEnv?.PI_CODING_AGENT_DIR?.trim(),
    extraEnv?.QODER_CONFIG_DIR?.trim(),
    extraEnv?.CRUSH_GLOBAL_CONFIG?.trim(),
    extraEnv?.CRUSH_GLOBAL_DATA?.trim(),
  ];
  for (const dir of envOverrides) {
    if (dir && isAbsolute(dir)) dirs.add(dir);
  }
  return [...dirs];
}

const MARKDOWN_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MARKDOWN_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Tracks whether a line-oriented plain_text stdout stream is currently inside a
 * CommonMark fenced code block (``` or ~~~). Lines inside a code fence are
 * assistant Markdown content (e.g. ```a2ui / ```keyline-card / ```json) and must
 * never be sniffed as CLI structured JSONL protocol frames.
 */
export function createMarkdownFenceTracker(): {
  isInsideFence(): boolean;
  observeLine(line: string): boolean;
} {
  let activeFence: { ch: string; len: number } | null = null;
  return {
    isInsideFence: () => activeFence !== null,
    observeLine(line: string): boolean {
      const trimmedEnd = line.replace(/\r$/, "");
      if (!activeFence) {
        const openMatch = MARKDOWN_FENCE_OPEN_RE.exec(trimmedEnd);
        if (openMatch) {
          const marker = openMatch[1]!;
          const info = openMatch[2] ?? "";
          // CommonMark: backtick fence info strings cannot contain backticks (excludes inline ```foo```)
          if (marker[0] !== "`" || !info.includes("`")) {
            activeFence = { ch: marker[0]!, len: marker.length };
          }
        }
        return false;
      }
      const closeMatch = MARKDOWN_FENCE_CLOSE_RE.exec(trimmedEnd);
      if (
        closeMatch
        && closeMatch[1]![0] === activeFence.ch
        && closeMatch[1]!.length >= activeFence.len
      ) {
        activeFence = null;
        return false;
      }
      return true;
    },
  };
}

export class CliProcessAdapter implements AgentRuntimeAdapter {
  readonly kind: RuntimeKind = "cli_process";
  private readonly externalAcpBridge?: AcpLocalAdapter;
  private ownedAcpBridge?: AcpLocalAdapter;

  constructor(acpBridge?: AcpLocalAdapter) {
    this.externalAcpBridge = acpBridge;
  }

  private getAcpBridge(): AcpLocalAdapter {
    if (this.externalAcpBridge) return this.externalAcpBridge;
    this.ownedAcpBridge ??= new AcpLocalAdapter();
    return this.ownedAcpBridge;
  }

  dispose(): void {
    this.ownedAcpBridge?.dispose();
  }

  evictProvider(providerId: string): void {
    this.externalAcpBridge?.evictProvider(providerId);
    this.ownedAcpBridge?.evictProvider(providerId);
  }

  probe(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult> {
    return probeLocalProvider(provider);
  }

  async run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void> {
    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
      return;
    }
    const presetConfig = (request.provider.preset && BUILTIN_CLI_PRESETS[request.provider.preset]?.config) || {};
    const cfg: CliProcessConfig = {
      ...(presetConfig as CliProcessConfig),
      ...(request.provider.config as CliProcessConfig),
      ...((request.agent.runtimeOverride ?? {}) as CliProcessConfig),
    };

    // Transparent direct-HTTP fast path for tool-free quickMode runs on slots that have
    // explicit API keys configured in `provider.config.env`. Skips CLI subprocess cold
    // startup and coding-agent tool prompts; silently falls back to CLI on proxy mismatch.
    if (
      request.quickMode
      && !request.mcpEndpoint
      && !request.resumeSessionId
      && request.attachments.length === 0
    ) {
      const httpTarget = resolveQuickHttpTarget(request.provider, cfg.model, request.extraEnv);
      if (httpTarget) {
        const outcome = await runQuickHttpCompletion(httpTarget, request, emit);
        if (outcome.status === "completed") return;
        if (outcome.status === "failed") {
          emit({ type: "failed", error: outcome.error });
          return;
        }
      }
    }

    const rawCommand = request.provider.command?.trim();
    if (!rawCommand) throw new Error("本地 CLI 执行器未配置命令。");
    const executable = resolveExecutable(rawCommand, extraPathsForCommand(rawCommand, request.provider.preset));
    if (!executable) throw new Error(`找不到本地命令：${rawCommand}`);

    const exeName = basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
    const isDsh = request.provider.preset === "dsh" || exeName === "dsh";
    const isAgy = request.provider.preset === "agy" || exeName === "agy";
    const isCodex = request.provider.preset === "codex" || exeName === "codex";
    const isClaude = request.provider.preset === "claude" || exeName === "claude";
    const isCodeBuddy = request.provider.preset === "codebuddy"
      || exeName === "codebuddy"
      || exeName === "cbc"
      || exeName === "codebuddy-code";
    const isPi = request.provider.preset === "pi" || exeName === "pi";
    const extraMcpServers = (request.mcpServers ?? request.agent.mcpPolicy?.servers ?? []).filter((s) => s.enabled !== false);
    const outputDir = request.outputsDir ?? join(request.taskDir, "outputs");
    const inputsDir = request.inputsDir ?? join(request.taskDir, "inputs");
    const stableWritableDir = request.stableWritableDir && isAbsolute(request.stableWritableDir)
      ? request.stableWritableDir
      : undefined;
    const safetyMode: ExecutionSafetyMode = request.executionSafetyMode ?? request.agent.executionSafetyMode ?? "workspace_write";
    let dshPatchPath: string | undefined;
    const extraWritableDirs: string[] = [];
    if (isDsh) {
      mkdirSync(request.taskDir, { recursive: true, mode: 0o700 });
      mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      dshPatchPath = join(request.taskDir, "dsh-patch.yml");
      const modelOverride = typeof cfg.model === "string" ? cfg.model.trim() : undefined;
      writeFileSync(
        dshPatchPath,
        buildDshRuntimePatchYaml(
          modelOverride,
          process.platform,
          readDshConfiguredSelection(),
          (request.mcpEndpoint || extraMcpServers.length > 0)
            ? {
              ...(request.mcpEndpoint ? { keyline: request.mcpEndpoint } : {}),
              ...(extraMcpServers.length > 0 ? { extraServers: extraMcpServers } : {}),
            }
            : undefined,
        ),
        { mode: 0o600 },
      );
      const writableRoot = stableWritableDir ?? outputDir;
      if (isAbsolute(writableRoot) && writableRoot !== request.cwd) extraWritableDirs.push(writableRoot);
      if (request.orgSharedDir && isAbsolute(request.orgSharedDir) && request.orgSharedDir !== request.cwd) {
        extraWritableDirs.push(request.orgSharedDir);
      }
    } else if (isAgy || isCodex || isClaude || isCodeBuddy) {
      mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      const writableRoot = stableWritableDir ?? outputDir;
      if (isAbsolute(writableRoot) && writableRoot !== request.cwd) extraWritableDirs.push(writableRoot);
      if (request.orgSharedDir && isAbsolute(request.orgSharedDir) && request.orgSharedDir !== request.cwd) {
        extraWritableDirs.push(request.orgSharedDir);
      }
    }
    if (request.inlineImages?.length) {
      const coveredByStable = Boolean(
        stableWritableDir
        && (inputsDir === stableWritableDir || inputsDir.startsWith(`${stableWritableDir}${sep}`)),
      );
      if (!coveredByStable && isAbsolute(inputsDir) && !extraWritableDirs.includes(inputsDir)) {
        extraWritableDirs.push(inputsDir);
      }
    }
    if (safetyMode !== "readonly") {
      // Linked git worktrees store their shared metadata in `<baseCwd>/.git`; include it so
      // `git add` / `git commit` / `git fetch` inside worktree sandboxes don't trip outside-cwd prompts.
      const worktreeGitCommonDir = linkedWorktreeMetadata(request.cwd);
      if (worktreeGitCommonDir && isAbsolute(worktreeGitCommonDir) && worktreeGitCommonDir !== request.cwd && !extraWritableDirs.includes(worktreeGitCommonDir)) {
        extraWritableDirs.push(worktreeGitCommonDir);
      }
      if (request.extraWritableDirs?.length) {
        for (const rawDir of request.extraWritableDirs) {
          const dir = rawDir.trim();
          if (dir && isAbsolute(dir) && dir !== request.cwd && !extraWritableDirs.includes(dir)) {
            extraWritableDirs.push(dir);
          }
        }
      }
      if (request.osSandbox?.extraAllowedWritePaths?.length) {
        for (const rawDir of request.osSandbox.extraAllowedWritePaths) {
          const dir = rawDir.trim();
          if (dir && isAbsolute(dir) && dir !== request.cwd && !extraWritableDirs.includes(dir)) {
            extraWritableDirs.push(dir);
          }
        }
      }
    }
    extraWritableDirs.sort();

    const extraReadableDirs: string[] = [];
    if (request.skillsDir && isAbsolute(request.skillsDir) && request.skillsDir !== request.cwd) {
      extraReadableDirs.push(request.skillsDir);
    }

    const systemInstructions = composeSystemInstructions(request);
    const systemDigest = digestSystemInstructions(systemInstructions);
    // Windows Gemini rejects system settings from a user-owned task directory.
    // Pass tools via the session, even if a cold --help probe would time out.
    const requireGeminiAcp = process.platform === "win32"
      && request.provider.preset === "gemini"
      && cfg.mcpInjectMode === "gemini_settings"
      && (Boolean(request.mcpEndpoint) || extraMcpServers.length > 0)
      && isUsingDefaultPresetTemplate(request.provider, cfg);
    const mcpEnvAdditions = requireGeminiAcp ? {} : prepareCliMcpInjectionEnv({
      taskDir: request.taskDir,
      mcpInjectMode: cfg.mcpInjectMode,
      mcpEndpoint: request.mcpEndpoint,
      extraMcpServers,
      safetyMode,
    });
    const {
      KEYLINE_PI_EXTENSION_PATH: piExtensionPath,
      ...childMcpEnvAdditions
    } = mcpEnvAdditions;
    let piSessionDir: string | undefined;
    if (isPi && !request.quickMode) {
      piSessionDir = join(stableWritableDir ?? request.taskDir, "pi-sessions");
      mkdirSync(piSessionDir, { recursive: true, mode: 0o700 });
    }
    const envExtra: Record<string, string> = {
      ...(cfg.env ?? {}),
      ...(request.extraEnv ?? {}),
      KEYLINE_RUN_ID: request.runId,
      KEYLINE_CHANNEL_ID: request.channelId,
      KEYLINE_AGENT_ID: request.agent.id,
      KEYLINE_TASK_DIR: request.taskDir,
      KEYLINE_OUTPUT_DIR: outputDir,
      ...(request.taskId ? { KEYLINE_TASK_ID: request.taskId } : {}),
      ...(request.mcpEndpoint ? {
        KEYLINE_MCP_URL: request.mcpEndpoint.url,
        KEYLINE_MCP_TOKEN: request.mcpEndpoint.token,
        KEYLINE_MCP_CONFIG: request.mcpEndpoint.configFilePath,
        KEYLINE_MCP_TIMEOUT_MS: String(((request.mcpEndpoint.toolTimeoutSeconds ?? 900) + 60) * 1000),
        MCP_TOOL_TIMEOUT: String((request.mcpEndpoint.toolTimeoutSeconds ?? 900) * 1000),
      } : {}),
      ...childMcpEnvAdditions,
    };

    // 1. Codex CLI: route through bidirectional `codex app-server` for default network access,
    // native thread-level `developerInstructions`, and full popup approvals.
    const canUseCodexAppServer = isCodex
      && cfg.argsTemplate?.[0] === "exec"
      && !cfg.argsTemplate.includes("--no-app-server");
    if (canUseCodexAppServer) {
      await runCodexViaAppServer(
        {
          executable,
          cfg,
          request,
          systemInstructions,
          turnPrompt: composeTurnPrompt(request),
          ...(request.resumeSessionId && request.resumedPrompt?.trim()
            ? { resumedTurnPrompt: composeTurnPrompt({ ...request, prompt: request.resumedPrompt }) }
            : {}),
          fullPrompt: composeTurnPrompt(request, { includeSystemContext: true }),
          extraMcpServers,
          extraWritableDirs,
          env: extendedEnv(envExtra),
          safetyMode,
          signalProcessTree,
          killGracefully,
          appendCodexMcpServerFlags,
          formatCliFailureMessage,
        },
        emit,
      );
      return;
    }

    const useResume = Boolean(request.resumeSessionId && (cfg.resumeArgsTemplate?.length || isDsh));
    const autoDetect = (
      request.onPermissionRequest
      || (isAgy && Boolean(request.mcpEndpoint))
      || (isCodeBuddy && !request.quickMode)
    ) && isUsingDefaultPresetTemplate(request.provider, cfg);
    const detected = requireGeminiAcp
      ? { kind: "acp" as const, baseArgs: ["--acp"] }
      : autoDetect ? detectCliInteractiveProtocol(executable, request.provider.preset) : null;
    const effectiveClaudeSystemInstructions = isClaude && systemInstructions
      ? clampClaudeSystemInstructions(systemInstructions)
      : systemInstructions;
    const useClaudeSystemFlag = isClaude && Boolean(effectiveClaudeSystemInstructions);
    const cliSysDecision = useClaudeSystemFlag
      ? { include: false, isUpdate: false }
      : shouldSendSystemContextOnTurn(request.provider.id, useResume ? request.resumeSessionId : undefined, systemDigest);
    const effectivePromptMode: CliProcessConfig["promptMode"] = isAgy
      && (!cfg.argsTemplate?.length || isLegacyAgyArgsTemplate(cfg.argsTemplate))
      ? "arg"
      : cfg.promptMode;
    const preparePrompt = (fresh: boolean) => {
      if (fresh && request.resumeSessionId) {
        emit({ type: "session_resume_status", resumed: false, requestedSessionId: request.resumeSessionId });
      }
      const text = composeTurnPrompt(fresh ? withResumeFallback(request) : request, {
        includeSystemContext: cliSysDecision.include,
        systemContextUpdateNotice: cliSysDecision.isUpdate,
      });
      const { promptValue, promptFilePath } = prepareSafeArgPrompt(
        text, request.taskDir, effectivePromptMode, request.quickMode ? 8_000 : undefined,
      );
      if (promptFilePath && isAbsolute(request.taskDir) && request.taskDir !== request.cwd && !extraReadableDirs.includes(request.taskDir)) {
        extraReadableDirs.push(request.taskDir);
      }
      return { text, promptValue };
    };
    // ACP can resume even when the print-mode CLI has no resume arguments.
    const deferFallback = !useResume && Boolean(request.resumeSessionId) && detected?.kind === "acp";
    let activePrompt = preparePrompt(!useResume && !deferFallback);
    const briefFile = join(request.taskDir, "brief.md");
    const vars: Record<string, string> = {
      cwd: request.cwd,
      taskDir: request.taskDir,
      briefFile,
      prompt: activePrompt.promptValue,
      model: typeof cfg.model === "string" ? cfg.model.trim() : "",
      sessionId: request.resumeSessionId ?? "",
      runId: request.runId,
      channelId: request.channelId,
      agentId: request.agent.id,
    };

    const claudeQuickFlags = isClaude && request.quickMode ? detectClaudeQuickFlags(executable) : undefined;
    const codexQuickFlags = isCodex && request.quickMode ? detectCodexQuickFlags(executable) : undefined;
    const buildArgs = () => buildCliProcessArgs({
      executable,
      provider: request.provider,
      cfg,
      vars,
      useResume,
      mcpEndpoint: request.mcpEndpoint,
      ...(extraMcpServers.length > 0 ? { extraMcpServers } : {}),
      ...(dshPatchPath ? { dshPatchPath } : {}),
      ...(piExtensionPath ? { piExtensionPath } : {}),
      ...(piSessionDir ? { piSessionDir } : {}),
      ...(extraWritableDirs.length > 0 ? { extraWritableDirs } : {}),
      ...(extraReadableDirs.length > 0 ? { extraReadableDirs } : {}),
      ...(useClaudeSystemFlag ? { appendSystemPrompt: effectiveClaudeSystemInstructions } : {}),
      ...(request.inlineImages?.length ? { inlineImages: request.inlineImages } : {}),
      safetyMode,
      ...(request.quickMode ? { quickMode: true } : {}),
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      ...(claudeQuickFlags ? { claudeQuickFlags } : {}),
      ...(codexQuickFlags ? { codexQuickFlags } : {}),
    });
    let args = buildArgs();

    // 2. Claude Code CLI: route through bidirectional stream-json control protocol (`--permission-prompt-tool stdio`)
    // when interactive approval popups are active (any non-full_auto mode).
    const canUseClaudeControl = isClaude
      && safetyMode !== "full_auto"
      && Boolean(request.onPermissionRequest)
      && args.includes("stream-json")
      && !args.includes("--dangerously-skip-permissions");
    if (canUseClaudeControl) {
      let claudeBoundSessionId = useResume ? request.resumeSessionId : undefined;
      const permModeIdx = args.indexOf("--permission-mode");
      const claudeNativeAutoMode = safetyMode === "auto_approve"
        && permModeIdx >= 0
        && args[permModeIdx + 1] === "auto";
      await runClaudeStreamControl(
        {
          executable,
          baseArgs: args,
          cfg,
          request,
          fullPrompt: activePrompt.text,
          env: extendedEnv(envExtra),
          safetyMode,
          extraWritableDirs,
          ...(claudeNativeAutoMode ? { upstreamAutoReviewed: true } : {}),
          engineLabel: request.provider.name || "Claude Code",
          killGracefully,
          formatCliFailureMessage,
        },
        (event) => {
          if (event.type === "session_bound" && event.externalSessionId) {
            claudeBoundSessionId = event.externalSessionId;
          } else if (event.type === "completed") {
            recordDeliveredSystemContext(request.provider.id, claudeBoundSessionId, systemDigest);
          }
          emit(event);
        },
      );
      return;
    }

    // 3. CLI engines with native ACP (`agy`, `gemini`, `qwen`, `cursor`, `codebuddy`) or Claude control protocol:
    // auto-upgrade interactive runs (and agy MCP runs, since agy print mode lacks --mcp-config)
    // so tool permissions and MCP servers route through Keyline's unified protocol.
    if (detected) {
      if (detected?.kind === "acp") {
        const acpArgs = [...detected.baseArgs];
        // Start CodeBuddy with the requested model even when session/set_model
        // isn't supported. Launch args also keep pooled workers separate by model.
        if (isCodeBuddy && typeof cfg.model === "string" && cfg.model.trim()) {
          acpArgs.push("--model", cfg.model.trim());
        }
        if (isAgy) {
          for (const dir of [...extraWritableDirs, ...extraReadableDirs]) {
            if (!acpArgs.includes(dir)) acpArgs.push("--add-dir", dir);
          }
          if (safetyMode === "full_auto") {
            acpArgs.push("--dangerously-skip-permissions");
          } else if (safetyMode === "readonly") {
            acpArgs.push("--sandbox");
          }
        } else if (safetyMode === "full_auto" && (request.provider.preset === "gemini" || request.provider.preset === "qwen")) {
          acpArgs.push("--yolo");
        }
        let emittedProgress = false;
        let acpStartupFailed = false;
        await this.getAcpBridge().run(
          {
            ...request,
            ...(requireGeminiAcp && !request.onPermissionRequest
              ? { onPermissionRequest: async () => "rejected" as const }
              : {}),
            provider: {
              ...request.provider,
              kind: "acp_local",
              config: {
                ...(cfg.model ? { model: cfg.model } : {}),
                ...(cfg.env ? { env: cfg.env } : {}),
                args: acpArgs,
              },
            },
          },
          (event) => {
            // Only startup errors may fall back. Gemini tool requests require ACP here.
            // Auth/quota/runtime RPC errors (e.g. 401 / -32000) mean ACP itself started fine;
            // never misclassify them as unsupported ACP or immediately spawn a duplicate print process.
            if (
              event.type === "failed"
              && !requireGeminiAcp
              && !emittedProgress
              && !request.signal.aborted
              && !isAcpRuntimeBusinessFailure(event.error)
            ) {
              acpStartupFailed = true;
              return;
            }
            if (
              event.type === "session_bound"
              || event.type === "text_delta"
              || event.type === "tool_start"
              || event.type === "completed"
            ) {
              emittedProgress = true;
            }
            emit(event);
          },
        );
        if (!acpStartupFailed) return;
        // Binary advertised ACP in --help but failed before session started; cache negative result & fall back cleanly.
        const fallbackPreset = request.provider.preset ?? exeName;
        cliInteractiveProtocolCache.set(`${fallbackPreset}:${executable}`, null);
        if (deferFallback) {
          activePrompt = preparePrompt(true);
          vars.prompt = activePrompt.promptValue;
          args = buildArgs();
        }
      } else if (detected?.kind === "claude_stream_control" && safetyMode !== "full_auto") {
        const controlArgs = [...args];
        stripFlag(controlArgs, "--dangerously-skip-permissions");
        let controlBoundSessionId = useResume ? request.resumeSessionId : undefined;
        await runClaudeStreamControl(
          {
            executable,
            baseArgs: controlArgs,
            cfg,
            request,
            fullPrompt: activePrompt.text,
            env: extendedEnv(envExtra),
            safetyMode,
            extraWritableDirs,
            engineLabel: request.provider.name || "CodeBuddy",
            killGracefully,
            formatCliFailureMessage,
          },
          (event) => {
            if (event.type === "session_bound" && event.externalSessionId) {
              controlBoundSessionId = event.externalSessionId;
            } else if (event.type === "completed") {
              recordDeliveredSystemContext(request.provider.id, controlBoundSessionId, systemDigest);
            }
            emit(event);
          },
        );
        return;
      }
    }

    if (isAgy) emit = withAgyPseudoSuccessCheck(emit);
    const hostProfile = resolveRuntimeHostProfile(request.provider);
    const cliHasNativeSandbox = hasNativeSandboxLaunchFlag(args);
    const useHostOsSandbox = Boolean(
      hostProfile.needsHostOsSandbox
      && !cliHasNativeSandbox
      && request.osSandbox?.enabled
      && request.osSandbox.applyToCliRuntimes
      && isMacOsSandboxAvailable(),
    );
    const sandboxWrapped = useHostOsSandbox
      ? wrapCommandWithOsSandbox(executable, args, {
          enabled: true,
          safetyMode,
          protectSensitivePaths: request.osSandbox!.protectSensitivePaths,
          allowHostKeychain: true,
          allowPseudoTty: true,
          allowedWriteDirs: [
            ...(request.privateChatTaskRouting ? [] : [
              request.cwd,
              request.taskDir,
              outputDir,
              ...(stableWritableDir ? [stableWritableDir] : []),
              ...(request.orgSharedDir ? [request.orgSharedDir] : []),
              ...extraWritableDirs,
              ...(request.osSandbox?.extraAllowedWritePaths ?? []),
            ]),
            ...(piSessionDir ? [piSessionDir] : []),
            ...resolveRuntimeSandboxStateDirs({ ...(cfg.env ?? {}), ...(request.extraEnv ?? {}) }),
          ],
          deniedPaths: request.osSandbox!.extraDeniedPaths,
          networkPolicy: "allow",
        })
      : { command: executable, args, active: false, engine: "none" as const, cleanup: () => {} };

    const spawnEnv = extendedEnv(envExtra);
    const codeBuddyLease: CodeBuddyColdStartLease | undefined = isCodeBuddy
      ? await acquireCodeBuddyColdStartGate(spawnEnv, { signal: request.signal })
      : undefined;
    if (request.signal.aborted) {
      codeBuddyLease?.release({ immediate: true });
      sandboxWrapped.cleanup();
      emit({ type: "failed", error: "运行已停止。" });
      return;
    }

    let child: ChildProcessWithoutNullStreams | undefined;
    let brokerHandle: BrokerProcessHandle | undefined;
    if (request.brokerClient?.isConnected() && !request.quickMode) {
      try {
        brokerHandle = await request.brokerClient.spawnProcess({
          executable: sandboxWrapped.command,
          args: sandboxWrapped.args,
          cwd: request.cwd,
          env: spawnEnv,
          runId: request.runId,
        });
      } catch {
        brokerHandle = undefined;
      }
    }
    if (!brokerHandle) {
      try {
        child = spawnRuntime(sandboxWrapped.command, sandboxWrapped.args, {
          cwd: request.cwd,
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
      } catch (err) {
        codeBuddyLease?.release({ immediate: true });
        sandboxWrapped.cleanup();
        throw err;
      }
      child.once("close", () => {
        codeBuddyLease?.release({ immediate: true });
        sandboxWrapped.cleanup();
      });
      child.once("error", () => {
        codeBuddyLease?.release({ immediate: true });
        sandboxWrapped.cleanup();
      });
    }
    codeBuddyLease?.markSpawned();
    const codeBuddySpawnedAt = isCodeBuddy && codeBuddyLease?.expectedRefresh ? Date.now() : undefined;

    const outputMode = cfg.outputMode ?? "plain_text";
    const sessionRegex = cfg.sessionIdPattern ? new RegExp(cfg.sessionIdPattern) : undefined;
    let sessionBound = false;
    let boundSessionId: string | undefined = useResume ? request.resumeSessionId : undefined;
    const claudeContext = isClaude ? trackClaudeContextUsage(request.onContextUsage) : undefined;
    let collectedText = "";
    let fallbackLastText = "";
    let finalJsonResult = "";
    let lastJsonError = "";
    let hadFatalResultError = false;
    let stderrTail = "";
    let timedOut = false;
    let detachedForRestart = false;
    let timeoutReason: RuntimeTimeoutReason | null = null;
    let bufferedThought = "";
    const seenToolCallIds = new Set<string>();
    const toolNamesById = new Map<string, string>();
    let triggerForceSettle = () => {};
    let resolveDetached: (() => void) | undefined;

    const killTransport = () => {
      if (detachedForRestart) return;
      if (brokerHandle) {
        brokerHandle.kill();
        return;
      }
      if (child) {
        // When a freshly cold-started CodeBuddy CLI process is cancelled within its
        // initial token-refresh window, close stdin first and defer SIGTERM briefly
        // so an in-flight single-use refresh-token write is less likely to be truncated.
        if (codeBuddySpawnedAt !== undefined && child.exitCode === null && child.signalCode === null) {
          const remainingGraceMs = CODEBUDDY_COLD_START_REFRESH_GRACE_MS - (Date.now() - codeBuddySpawnedAt);
          if (remainingGraceMs > 250) {
            const targetChild = child;
            try { targetChild.stdin.end(); } catch { /* ignore */ }
            const deferredKill = setTimeout(() => {
              if (targetChild.exitCode === null && targetChild.signalCode === null) {
                killGracefully(targetChild);
              }
            }, Math.min(remainingGraceMs, 1_500));
            deferredKill.unref();
            targetChild.once("exit", () => clearTimeout(deferredKill));
            return;
          }
        }
        killGracefully(child);
      }
    };

    const onAbort = () => {
      if (detachedForRestart) return;
      killTransport();
      triggerForceSettle();
    };
    if (request.signal.aborted) {
      onAbort();
    } else {
      request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const pauseableTimeout = new PauseableTimeout(
      request.timeoutMs,
      (reason) => {
        timedOut = true;
        timeoutReason = reason;
        killTransport();
        triggerForceSettle();
      },
      {
        ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
        ...(request.timeoutMinFloorMs ? { minTimeoutMs: request.timeoutMinFloorMs } : {}),
      },
    );
    request.onTimeoutControlReady?.({
      pause: () => pauseableTimeout.pause(),
      resume: () => pauseableTimeout.resume(),
      touch: () => pauseableTimeout.touch(),
    });
    if (brokerHandle) {
      request.onBrokerDetachReady?.((): BrokerAdapterAttachState | null => {
        if (!brokerHandle || !brokerHandle.isAlive()) return null;
        detachedForRestart = true;
        const lastSeq = brokerHandle.detachForRestart();
        resolveDetached?.();
        return {
          protocol: "cli_process",
          brokerProcId: brokerHandle.procId,
          lastSeq,
          ...(boundSessionId ? { externalSessionId: boundSessionId } : {}),
          collectedText,
          fallbackLastText,
          ...(finalJsonResult ? { finalJsonResult } : {}),
          thoughtBuffer: bufferedThought,
          ...(stderrTail ? { stderrTail } : {}),
          outputMode: outputMode === "jsonl" ? "jsonl" : "text",
          ...(cfg.sessionIdPattern ? { sessionIdPattern: cfg.sessionIdPattern } : {}),
          seenToolCallIds: [...seenToolCallIds].slice(-256),
          ...(toolNamesById.size > 0 ? { toolNamesById: Object.fromEntries([...toolNamesById.entries()].slice(-256)) } : {}),
        };
      });
    }

    const bindSession = (id: unknown, model?: string) => {
      if (!sessionBound && typeof id === "string" && id.trim()) {
        sessionBound = true;
        boundSessionId = id.trim();
        emit({ type: "session_bound", externalSessionId: boundSessionId, ...(model ? { model } : {}) });
      }
    };

    const flushThought = () => {
      const clean = bufferedThought.trim();
      bufferedThought = "";
      if (clean) emit({ type: "thinking", detail: boundText(clean, 1_600) });
    };

    const promotePreToolNarration = () => {
      const preText = collectedText.trim();
      if (!preText) return;
      fallbackLastText = preText;
      collectedText = "";
      emit({ type: "thinking", detail: boundText(preText, 1_600) });
    };

    const parseJsonLine = (line: string): boolean => {
      if (sessionBound) claudeContext?.observe(line, boundSessionId);
      const actions = parseStructuredCliLine(line, {
        resolveToolName: (id) => toolNamesById.get(id),
      });
      if (actions === null) return false;
      for (const action of actions) {
        switch (action.type) {
          case "session":
            if (action.sessionId) bindSession(action.sessionId, action.model);
            if (action.model) emit({ type: "usage", usage: { model: action.model } });
            break;
          case "thinking":
            if (action.final) {
              bufferedThought = "";
              if (action.text.trim()) emit({ type: "thinking", detail: boundText(action.text.trim(), 1_600) });
            } else {
              bufferedThought = boundText(bufferedThought + action.text, 2_400);
            }
            break;
          case "tool_start": {
            const isUpdate = Boolean(action.isUpdate || (action.id && seenToolCallIds.has(action.id)));
            if (!isUpdate) {
              flushThought();
              promotePreToolNarration();
            }
            if (action.id) {
              seenToolCallIds.add(action.id);
              if (action.name) toolNamesById.set(action.id, action.name);
            }
            emit({
              type: "tool_start",
              id: action.id,
              name: action.name,
              ...(action.label ? { label: action.label } : {}),
              ...(action.input ? { input: boundMediaAwareToolPayload(action.name, action.input, 1_600) } : {}),
              ...(isUpdate ? { isUpdate: true } : {}),
            });
            break;
          }
          case "tool_end": {
            flushThought();
            // Only promote pre-tool narration for one-shot tool completions that never emitted
            // a preceding tool_start (e.g., Codex file_change/web_search). Late completions of
            // already-started background tools or passive plan updates must never wipe streamed answer text.
            const isOneShotToolEnd = Boolean(
              action.id
              && action.name
              && !seenToolCallIds.has(action.id)
              && action.name !== "plan"
              && action.name !== "todo_list",
            );
            if (isOneShotToolEnd) {
              promotePreToolNarration();
            }
            const resolvedToolName = action.name || (action.id ? toolNamesById.get(action.id) : undefined) || "";
            if (action.id) {
              seenToolCallIds.add(action.id);
              toolNamesById.delete(action.id);
            }
            emit({
              type: "tool_end",
              id: action.id,
              ...(action.name || resolvedToolName ? { name: action.name || resolvedToolName } : {}),
              ...(action.label ? { label: action.label } : {}),
              ...(action.input ? { input: boundMediaAwareToolPayload(resolvedToolName, action.input, 1_600) } : {}),
              status: action.status,
              ...(action.output ? { output: boundMediaAwareToolPayload(resolvedToolName, action.output, 2_400) } : {}),
              ...(action.error ? { error: boundText(action.error, 800) } : {}),
            });
            break;
          }
          case "text_delta":
            flushThought();
            collectedText = boundText(
              collectedText + (collectedText && action.isAgentMessage && !collectedText.endsWith("\n") && !action.text.startsWith("\n") ? "\n" : "") + action.text,
              MAX_OUTPUT_BYTES,
            );
            emit({ type: "text_delta", text: action.text });
            break;
          case "final_result":
            flushThought();
            finalJsonResult = action.text;
            break;
          case "usage":
            emit({ type: "usage", usage: action.usage });
            break;
          case "rate_limit":
            emit({
              type: "rate_limit",
              windows: action.windows,
              ...(action.limitReached ? { limitReached: true } : {}),
              ...(action.resetsAt ? { resetsAt: action.resetsAt } : {}),
              ...(action.message ? { message: action.message } : {}),
            });
            break;
          case "error":
            flushThought();
            if (!isTransientRetryMessage(action.message)) {
              if (action.raw || action.message) lastJsonError = action.raw || action.message;
              if (
                (action.raw?.includes('"type":"result"') && action.raw.includes('"is_error":true'))
                || (action.raw?.includes('"type":"final"') && action.raw.includes('"kind":"error"'))
                || (action.raw?.includes('"event":"result"') && action.raw.includes('"status":"ERROR"'))
              ) {
                hadFatalResultError = true;
              }
            }
            break;
          case "turn_start":
            break;
        }
      }
      return true;
    };

    const plainTextFence = createMarkdownFenceTracker();

    const handleStdoutLine = (rawLine: string) => {
      if (detachedForRestart) return;
      if (rawLine.trim()) pauseableTimeout.touch();
      const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
      emit({ type: "cli_log", stream: "stdout", line });
      if (sessionRegex) {
        const m = sessionRegex.exec(rawLine);
        if (m?.[1]) bindSession(m[1]);
      }
      if (outputMode === "jsonl") {
        if (!parseJsonLine(rawLine) && rawLine.trim() && !isNoiseLogLine(rawLine)) {
          collectedText = boundText(collectedText + (collectedText ? "\n" : "") + rawLine, MAX_OUTPUT_BYTES);
          emit({ type: "text_delta", text: rawLine + "\n" });
        }
      } else if (outputMode === "plain_text") {
        const insideCodeFence = plainTextFence.observeLine(rawLine);
        // Also sniff structured JSONL frames when a CLI emits stream-json despite plain_text config,
        // but never swallow JSON lines inside Markdown fenced code blocks (e.g. ```a2ui, ```json).
        if (!insideCodeFence && rawLine.trim().startsWith("{") && parseJsonLine(rawLine)) {
          return;
        }
        collectedText = boundText(collectedText + (collectedText ? "\n" : "") + rawLine, MAX_OUTPUT_BYTES);
        emit({ type: "text_delta", text: rawLine + "\n" });
      }
    };

    const handleStderrLine = (rawLine: string) => {
      if (detachedForRestart) return;
      if (rawLine.trim()) pauseableTimeout.touch();
      const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
      emit({ type: "cli_log", stream: "stderr", line });
      stderrTail = boundText(stderrTail + (stderrTail ? "\n" : "") + line, 2_048);
      if (sessionRegex) {
        const m = sessionRegex.exec(rawLine);
        if (m?.[1]) bindSession(m[1]);
      }
    };

    const stdoutLines = child ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : undefined;
    const stderrLines = child ? createInterface({ input: child.stderr, crlfDelay: Infinity }) : undefined;
    stdoutLines?.on("line", handleStdoutLine);
    stderrLines?.on("line", handleStderrLine);

    const promptPassedAsArg = isAgy && args.some((a) => (
      a.startsWith("-p=") || a.startsWith("--print=") || a.startsWith("--prompt=")
    ));
    let stdinFailed = false;
    if (brokerHandle) {
      if ((cfg.promptMode ?? "stdin") === "stdin" && !promptPassedAsArg) {
        brokerHandle.write(activePrompt.text + "\n", true);
      } else {
        brokerHandle.endStdin();
      }
    } else if (child) {
      // The child may exit before reading stdin. Its pipe emits errors separately
      // from ChildProcess, so wait for close to preserve stderr and the exit code.
      child.stdin.once("error", () => { stdinFailed = true; });
      if ((cfg.promptMode ?? "stdin") === "stdin" && !promptPassedAsArg) {
        child.stdin.write(activePrompt.text + "\n");
      }
      child.stdin.end();
    }

    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        let settled = false;
        let forceTimer: NodeJS.Timeout | undefined;
        let exitGraceTimer: NodeJS.Timeout | undefined;
        const cleanupListeners = () => {
          if (forceTimer) clearTimeout(forceTimer);
          if (exitGraceTimer) clearTimeout(exitGraceTimer);
          child?.off("error", onError);
          child?.off("close", onClose);
          child?.off("exit", onExit);
        };
        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          resolve(exitCode);
        };
        resolveDetached = () => finish(0);
        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          reject(err);
        };
        const onClose = (exitCode: number | null) => finish(exitCode);
        const onExit = (exitCode: number | null) => {
          if (!request.signal.aborted && !timedOut) return;
          if (exitGraceTimer) return;
          exitGraceTimer = setTimeout(() => {
            try { child?.stdout.destroy(); } catch { /* ignore */ }
            try { child?.stderr.destroy(); } catch { /* ignore */ }
            finish(exitCode);
          }, 150);
          exitGraceTimer.unref();
        };
        triggerForceSettle = () => {
          if (settled || forceTimer) return;
          forceTimer = setTimeout(() => {
            if (child) {
              signalProcessTree(child, "SIGKILL");
              try { child.stdout.destroy(); } catch { /* ignore */ }
              try { child.stderr.destroy(); } catch { /* ignore */ }
              finish(child.exitCode);
            } else {
              brokerHandle?.kill();
              finish(null);
            }
          }, 1_600);
          forceTimer.unref();
        };
        if (brokerHandle) {
          brokerHandle.setListeners({
            onStdoutLine: handleStdoutLine,
            onStderrLine: handleStderrLine,
            onError: (msg) => onError(new Error(msg)),
            onExit: (exitCode) => finish(exitCode),
          });
        } else if (child) {
          child.once("error", onError);
          child.once("close", onClose);
          child.once("exit", onExit);
        }
        if (request.signal.aborted || timedOut) {
          triggerForceSettle();
        }
      });
      if (detachedForRestart) return;
      flushThought();
      if (request.signal.aborted) {
        emit({ type: "failed", error: "运行已停止。" });
        return;
      }
      if (timedOut) {
        emit({
          type: "failed",
          error: formatRuntimeTimeoutError("本地 CLI", timeoutReason, {
            timeoutMs: request.timeoutMs,
            idleTimeoutMs: request.idleTimeoutMs,
          }),
          recoverable: true,
        });
        return;
      }
      if (code !== 0 || (hadFatalResultError && !finalJsonResult)) {
        emit({
          type: "failed",
          error: formatCliFailureMessage(lastJsonError || stderrTail.trim(), code),
          recoverable: true,
        });
        return;
      }
      if (stdinFailed) {
        emit({ type: "failed", error: "本地 CLI 提前关闭了输入，未能完整发送任务。", recoverable: true });
        return;
      }
      let finalText = finalJsonResult || collectedText.trim() || fallbackLastText.trim();
      recordDeliveredSystemContext(request.provider.id, boundSessionId, systemDigest);
      if (outputMode === "file_output") {
        const fileTarget = cfg.outputFile
          ? (isAbsolute(cfg.outputFile) ? cfg.outputFile : join(request.taskDir, cfg.outputFile))
          : join(request.taskDir, "outputs", "result.md");
        if (existsSync(fileTarget)) finalText = boundText(readFileSync(fileTarget, "utf8").trim(), MAX_OUTPUT_BYTES);
      }
      claudeContext?.complete();
      emit({ type: "completed", finalText: finalText || "本地 CLI 已完成执行。" });
    } catch (error) {
      if (detachedForRestart) return;
      emit({ type: "failed", error: errorMessage(error), recoverable: true });
    } finally {
      request.onBrokerDetachReady?.(null);
      request.onTimeoutControlReady?.(null);
      pauseableTimeout.dispose();
      request.signal.removeEventListener("abort", onAbort);
      stdoutLines?.close();
      stderrLines?.close();
      if (!detachedForRestart) {
        brokerHandle?.release();
        sandboxWrapped.cleanup();
      }
    }
  }

  async reattach(
    state: BrokerAdapterAttachState,
    request: RuntimeLaunchRequest,
    emit: (event: RuntimeEvent) => void,
  ): Promise<void> {
    if (state.protocol === "acp") {
      await this.getAcpBridge().reattach(state, request, emit);
      return;
    }
    const cfg: CliProcessConfig = {
      ...(request.provider.config as CliProcessConfig),
      ...((request.agent.runtimeOverride ?? {}) as CliProcessConfig),
    };
    const safetyMode = request.executionSafetyMode ?? request.agent.executionSafetyMode ?? "workspace_write";
    if (state.protocol === "codex_app_server") {
      await runCodexViaAppServer(
        {
          executable: request.provider.command || "codex",
          cfg,
          request,
          fullPrompt: "",
          extraMcpServers: [],
          extraWritableDirs: [],
          env: extendedEnv(cfg.env ?? {}),
          safetyMode,
          signalProcessTree,
          killGracefully,
          appendCodexMcpServerFlags,
          formatCliFailureMessage,
          reattachState: state,
        },
        emit,
      );
      return;
    }
    if (state.protocol === "claude_stream") {
      await runClaudeStreamControl(
        {
          executable: request.provider.command || "claude",
          baseArgs: [],
          cfg,
          request,
          fullPrompt: "",
          env: extendedEnv(cfg.env ?? {}),
          safetyMode,
          extraWritableDirs: request.extraWritableDirs ?? [],
          ...(state.upstreamAutoReviewed ? { upstreamAutoReviewed: true } : {}),
          engineLabel: request.provider.name || "Claude Code",
          killGracefully,
          formatCliFailureMessage,
          reattachState: state,
        },
        emit,
      );
      return;
    }
    // Generic streaming CLI process reattach
    if (request.provider.preset === "agy") emit = withAgyPseudoSuccessCheck(emit);
    if (!request.brokerClient?.isConnected()) {
      emit({ type: "failed", error: "Runtime Broker 未连接，无法重新接管 CLI 进程。", recoverable: true });
      return;
    }
    const attached = await request.brokerClient.attachProcess(state.brokerProcId, state.lastSeq, {});
    const brokerHandle = attached.handle;
    const outputMode = state.outputMode === "jsonl" ? "jsonl" : (cfg.outputMode ?? "plain_text");
    const sessionRegex = (state.sessionIdPattern ?? cfg.sessionIdPattern)
      ? new RegExp((state.sessionIdPattern ?? cfg.sessionIdPattern)!)
      : undefined;
    let sessionBound = Boolean(state.externalSessionId);
    let boundSessionId = state.externalSessionId;
    const claudeContext = request.provider.preset === "claude" ? trackClaudeContextUsage(request.onContextUsage) : undefined;
    let collectedText = state.collectedText ?? "";
    let fallbackLastText = state.fallbackLastText ?? "";
    let finalJsonResult = state.finalJsonResult ?? "";
    let lastJsonError = "";
    let hadFatalResultError = false;
    let stderrTail = state.stderrTail ?? "";
    let timedOut = false;
    let detachedForRestart = false;
    let timeoutReason: RuntimeTimeoutReason | null = null;
    let bufferedThought = state.thoughtBuffer ?? "";
    const seenToolCallIds = new Set<string>(state.seenToolCallIds ?? []);
    const reattachToolNamesById = new Map<string, string>(Object.entries(state.toolNamesById ?? {}));
    let resolveDetached: (() => void) | undefined;

    const pauseableTimeout = new PauseableTimeout(
      request.timeoutMs,
      (reason) => {
        timedOut = true;
        timeoutReason = reason;
        brokerHandle.kill();
      },
      {
        ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
        ...(request.timeoutMinFloorMs ? { minTimeoutMs: request.timeoutMinFloorMs } : {}),
      },
    );
    request.onTimeoutControlReady?.({
      pause: () => pauseableTimeout.pause(),
      resume: () => pauseableTimeout.resume(),
      touch: () => pauseableTimeout.touch(),
    });
    const onAbort = () => {
      if (detachedForRestart) return;
      brokerHandle.kill();
    };
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });

    request.onBrokerDetachReady?.((): BrokerAdapterAttachState | null => {
      if (!brokerHandle.isAlive()) return null;
      detachedForRestart = true;
      const lastSeq = brokerHandle.detachForRestart();
      resolveDetached?.();
      return {
        protocol: "cli_process",
        brokerProcId: brokerHandle.procId,
        lastSeq,
        ...(boundSessionId ? { externalSessionId: boundSessionId } : {}),
        collectedText,
        fallbackLastText,
        ...(finalJsonResult ? { finalJsonResult } : {}),
        thoughtBuffer: bufferedThought,
        ...(stderrTail ? { stderrTail } : {}),
        outputMode: outputMode === "jsonl" ? "jsonl" : "text",
        ...(sessionRegex ? { sessionIdPattern: sessionRegex.source } : {}),
        seenToolCallIds: [...seenToolCallIds].slice(-256),
        ...(reattachToolNamesById.size > 0 ? { toolNamesById: Object.fromEntries([...reattachToolNamesById.entries()].slice(-256)) } : {}),
      };
    });

    const bindSession = (id: unknown, model?: string) => {
      if (!sessionBound && typeof id === "string" && id.trim()) {
        sessionBound = true;
        boundSessionId = id.trim();
        emit({ type: "session_bound", externalSessionId: boundSessionId, ...(model ? { model } : {}) });
      }
    };
    const flushThought = () => {
      const clean = bufferedThought.trim();
      bufferedThought = "";
      if (clean) emit({ type: "thinking", detail: boundText(clean, 1_600) });
    };
    const promotePreToolNarration = () => {
      const preText = collectedText.trim();
      if (!preText) return;
      fallbackLastText = preText;
      collectedText = "";
      emit({ type: "thinking", detail: boundText(preText, 1_600) });
    };
    const parseJsonLine = (line: string): boolean => {
      claudeContext?.observe(line, boundSessionId);
      const actions = parseStructuredCliLine(line, {
        resolveToolName: (id) => reattachToolNamesById.get(id),
      });
      if (actions === null) return false;
      for (const action of actions) {
        switch (action.type) {
          case "session":
            if (action.sessionId) bindSession(action.sessionId, action.model);
            if (action.model) emit({ type: "usage", usage: { model: action.model } });
            break;
          case "thinking":
            if (action.final) {
              bufferedThought = "";
              if (action.text.trim()) emit({ type: "thinking", detail: boundText(action.text.trim(), 1_600) });
            } else {
              bufferedThought = boundText(bufferedThought + action.text, 2_400);
            }
            break;
          case "tool_start": {
            const isUpdate = Boolean(action.isUpdate || (action.id && seenToolCallIds.has(action.id)));
            if (!isUpdate) {
              flushThought();
              promotePreToolNarration();
            }
            if (action.id) {
              seenToolCallIds.add(action.id);
              if (action.name) reattachToolNamesById.set(action.id, action.name);
            }
            emit({
              type: "tool_start",
              id: action.id,
              name: action.name,
              ...(action.label ? { label: action.label } : {}),
              ...(action.input ? { input: boundMediaAwareToolPayload(action.name, action.input, 1_600) } : {}),
              ...(isUpdate ? { isUpdate: true } : {}),
            });
            break;
          }
          case "tool_end": {
            flushThought();
            const resolvedToolName = action.name || (action.id ? reattachToolNamesById.get(action.id) : undefined) || "";
            if (action.id) {
              seenToolCallIds.add(action.id);
              reattachToolNamesById.delete(action.id);
            }
            emit({
              type: "tool_end",
              id: action.id,
              ...(action.name || resolvedToolName ? { name: action.name || resolvedToolName } : {}),
              ...(action.label ? { label: action.label } : {}),
              ...(action.input ? { input: boundMediaAwareToolPayload(resolvedToolName, action.input, 1_600) } : {}),
              status: action.status,
              ...(action.output ? { output: boundMediaAwareToolPayload(resolvedToolName, action.output, 2_400) } : {}),
              ...(action.error ? { error: boundText(action.error, 800) } : {}),
            });
            break;
          }
          case "text_delta":
            flushThought();
            collectedText = boundText(
              collectedText + (collectedText && action.isAgentMessage && !collectedText.endsWith("\n") && !action.text.startsWith("\n") ? "\n" : "") + action.text,
              MAX_OUTPUT_BYTES,
            );
            emit({ type: "text_delta", text: action.text });
            break;
          case "final_result":
            flushThought();
            finalJsonResult = action.text;
            break;
          case "usage":
            emit({ type: "usage", usage: action.usage });
            break;
          case "rate_limit":
            emit({
              type: "rate_limit",
              windows: action.windows,
              ...(action.limitReached ? { limitReached: true } : {}),
              ...(action.resetsAt ? { resetsAt: action.resetsAt } : {}),
              ...(action.message ? { message: action.message } : {}),
            });
            break;
          case "error":
            flushThought();
            if (!isTransientRetryMessage(action.message)) {
              if (action.raw || action.message) lastJsonError = action.raw || action.message;
              if (
                (action.raw?.includes('"type":"result"') && action.raw.includes('"is_error":true'))
                || (action.raw?.includes('"type":"final"') && action.raw.includes('"kind":"error"'))
                || (action.raw?.includes('"event":"result"') && action.raw.includes('"status":"ERROR"'))
              ) {
                hadFatalResultError = true;
              }
            }
            break;
        }
      }
      return true;
    };

    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        let settled = false;
        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          resolve(exitCode);
        };
        resolveDetached = () => finish(0);
        const reattachPlainTextFence = createMarkdownFenceTracker();
        brokerHandle.setListeners({
          onStdoutLine: (rawLine) => {
            if (detachedForRestart) return;
            if (rawLine.trim()) pauseableTimeout.touch();
            const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
            emit({ type: "cli_log", stream: "stdout", line });
            if (sessionRegex) {
              const m = sessionRegex.exec(rawLine);
              if (m?.[1]) bindSession(m[1]);
            }
            if (outputMode === "jsonl") {
              if (!parseJsonLine(rawLine) && rawLine.trim() && !isNoiseLogLine(rawLine)) {
                collectedText = boundText(collectedText + (collectedText ? "\n" : "") + rawLine, MAX_OUTPUT_BYTES);
                emit({ type: "text_delta", text: rawLine + "\n" });
              }
            } else {
              const insideCodeFence = reattachPlainTextFence.observeLine(rawLine);
              if (!insideCodeFence && rawLine.trim().startsWith("{") && parseJsonLine(rawLine)) return;
              collectedText = boundText(collectedText + (collectedText ? "\n" : "") + rawLine, MAX_OUTPUT_BYTES);
              emit({ type: "text_delta", text: rawLine + "\n" });
            }
          },
          onStderrLine: (rawLine) => {
            if (detachedForRestart) return;
            if (rawLine.trim()) pauseableTimeout.touch();
            const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
            emit({ type: "cli_log", stream: "stderr", line });
            stderrTail = boundText(stderrTail + (stderrTail ? "\n" : "") + line, 2_048);
          },
          onError: (msg) => {
            if (settled) return;
            settled = true;
            reject(new Error(msg));
          },
          onExit: (exitCode) => finish(exitCode),
        });
        for (const ev of attached.replayedEvents) {
          brokerHandle.dispatchEvent(ev);
        }
      });
      if (detachedForRestart) return;
      flushThought();
      if (request.signal.aborted) {
        emit({ type: "failed", error: "运行已停止。" });
        return;
      }
      if (timedOut) {
        emit({
          type: "failed",
          error: formatRuntimeTimeoutError("本地 CLI", timeoutReason, {
            timeoutMs: request.timeoutMs,
            idleTimeoutMs: request.idleTimeoutMs,
          }),
          recoverable: true,
        });
        return;
      }
      if (code !== 0 || (hadFatalResultError && !finalJsonResult)) {
        emit({
          type: "failed",
          error: formatCliFailureMessage(lastJsonError || stderrTail.trim(), code),
          recoverable: true,
        });
        return;
      }
      const finalText = finalJsonResult || collectedText.trim() || fallbackLastText.trim();
      claudeContext?.complete();
      emit({ type: "completed", finalText: finalText || "本地 CLI 已完成执行。" });
    } catch (error) {
      if (detachedForRestart) return;
      emit({ type: "failed", error: errorMessage(error), recoverable: true });
    } finally {
      request.onBrokerDetachReady?.(null);
      request.onTimeoutControlReady?.(null);
      pauseableTimeout.dispose();
      request.signal.removeEventListener("abort", onAbort);
      if (!detachedForRestart) {
        brokerHandle.release();
      }
    }
  }
}

export function resolveAcpPresetKey(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "name">,
): RuntimePreset | undefined {
  if (provider.preset && provider.preset !== "acp" && provider.preset !== "custom") {
    return provider.preset;
  }
  const catalogPreset = findRuntimeCatalogEntry(provider)?.preset;
  if (catalogPreset) return catalogPreset;
  const cmd = provider.command?.trim();
  if (cmd) {
    const exe = basename(cmd).toLowerCase().replace(/\.(exe|cmd|bat|mjs|cjs|js)$/i, "");
    if (exe === "qodercli" || exe === "qoder") return "qoder";
    if (exe === "crush") return "crush";
  }
  return undefined;
}

export function resolveAcpLaunchArgs(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "name">,
  cfg: AcpLocalConfig,
  opts?: { crushDataDir?: string },
): string[] {
  const matchedPreset = resolveAcpPresetKey(provider);
  const defaults = matchedPreset && BUILTIN_CLI_PRESETS[matchedPreset];
  const presetArgs = defaults?.kind === "acp_local" ? (defaults.config as AcpLocalConfig).args : undefined;
  const args = [...(Array.isArray(cfg.args) && cfg.args.length ? cfg.args : presetArgs ?? [])];
  // Grok reads its initial model before session/new; Qoder's ACP `session/set_model` persists
  // `model.name` into ~/.qoder/settings.json, so pass `--model` on launch args instead.
  const model = typeof cfg.model === "string" ? cfg.model.trim() : "";
  if ((matchedPreset === "grok" || matchedPreset === "qoder") && model && !hasModelFlag(args)) {
    args.unshift("--model", model);
  }
  if (matchedPreset === "crush") {
    if (opts?.crushDataDir && !args.includes("-D") && !args.includes("--data-dir")) {
      args.push("-D", opts.crushDataDir);
    }
    // Always force `--normal` so a user's global Crush `default_mode: yolo|sysadmin` cannot
    // bypass Keyline's per-partner safety policy and unified ACP permission gate.
    const hasCrushModeFlag = args.some((a) => (
      a === "--normal" || a === "-y" || a === "--yolo" || a === "-yy" || a === "--sysadmin"
    ));
    if (!hasCrushModeFlag) {
      args.push("--normal");
    }
  }
  return args;
}

function normalizeCrushKeylineMcpTitle(title: string): string {
  return title.replace(/^((?:Run\s+)?)mcp__keyline-[0-9a-f]{8}__([A-Za-z0-9_-]+)$/i, "$1mcp__keyline__$2");
}

export function extractAcpUsage(payload: unknown): RunUsage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const root = payload as Record<string, unknown>;
  const meta = root._meta && typeof root._meta === "object"
    ? (root._meta as Record<string, unknown>)
    : undefined;
  const agyMeta = meta?.antigravity && typeof meta.antigravity === "object"
    ? (meta.antigravity as Record<string, unknown>)
    : undefined;
  const agyTurnUsage = agyMeta?.turnUsage && typeof agyMeta.turnUsage === "object"
    ? (agyMeta.turnUsage as Record<string, unknown>)
    : undefined;
  const u = (root.usage && typeof root.usage === "object"
    ? root.usage
    : root.tokenUsage && typeof root.tokenUsage === "object"
      ? root.tokenUsage
      : root.tokens && typeof root.tokens === "object"
        ? root.tokens
        : agyTurnUsage ?? root) as Record<string, unknown>;
  const num = (...keys: string[]) => {
    for (const key of keys) {
      const val = u[key];
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
    }
    return undefined;
  };
  const inputTokens = num("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
  const outputTokens = num("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
  const cache = extractCacheUsage(u);
  const reasoningTokens = num("thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens", "thinking_tokens", "reasoning");
  const totalTokens = num("totalTokens", "total_tokens", "total");
  let costUsd = num("costUsd", "cost_usd", "totalCostUsd", "total_cost_usd");
  if (costUsd === undefined) {
    const costObj = (root.cost && typeof root.cost === "object"
      ? root.cost
      : u.cost && typeof u.cost === "object"
        ? u.cost
        : undefined) as Record<string, unknown> | undefined;
    if (costObj && typeof costObj.amount === "number" && Number.isFinite(costObj.amount) && costObj.amount >= 0) {
      const currency = typeof costObj.currency === "string" ? costObj.currency.trim().toUpperCase() : "USD";
      if (!currency || currency === "USD") {
        costUsd = costObj.amount;
      }
    }
  }
  const model = typeof u.model === "string" && u.model.trim()
    ? u.model.trim()
    : (typeof root.model === "string" && root.model.trim() ? root.model.trim() : undefined);
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cache.cachedInputTokens === undefined
    && cache.cacheWriteTokens === undefined
    && reasoningTokens === undefined
    && totalTokens === undefined
    && costUsd === undefined
    && !model
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...cache,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model ? { model } : {}),
  };
}

function geminiMcpMetadata(toolCall: Record<string, unknown>) {
  const meta = toolCall._meta as { "gemini-cli"?: { mcp?: { server_name?: string; tool_name?: string } } } | undefined;
  return meta?.["gemini-cli"]?.mcp;
}

function acpPromptStopReason(result: Record<string, unknown> | undefined): string {
  const raw = result?.stopReason ?? result?.stop_reason;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

export function formatAcpRpcError(err: Record<string, unknown>): string {
  const rawMessage = typeof err.message === "string" ? err.message.trim() : "";
  const code = typeof err.code === "number" && Number.isFinite(err.code) ? err.code : undefined;
  let detail = "";
  const data = err.data;
  if (typeof data === "string") {
    detail = data.trim();
  } else if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    const picked = [rec.details, rec.message, rec.error, rec.reason]
      .find((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (picked) {
      detail = picked.trim();
    } else {
      try {
        const serialized = JSON.stringify(data);
        if (serialized && serialized !== "{}" && serialized !== "[]") {
          detail = boundText(serialized, 500);
        }
      } catch { /* ignore */ }
    }
  }
  const base = rawMessage || "ACP 请求失败。";
  const parts: string[] = [];
  if (detail && !base.includes(detail)) {
    parts.push(code !== undefined ? `${base} (${code}): ${detail}` : `${base}: ${detail}`);
  } else if (code !== undefined && /^(?:internal error|invalid params|method not found|server error)$/i.test(base)) {
    parts.push(`${base} (${code})`);
  } else {
    parts.push(base);
  }
  return boundText(parts.join(" "), 800);
}

export function classifyAcpPermissionRequest(
  title: string,
  params: Record<string, unknown>,
  safetyMode: ExecutionSafetyMode = "workspace_write",
  cwd?: string,
  resolvePluginToolRisk?: PluginToolRiskResolver,
  extraWritableDirs?: readonly string[],
): { decision: "allow" | "reject" | "ask"; actionKind: ApprovalActionKind } {
  const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
  const kindRaw = String(toolCall.kind ?? params.kind ?? "");
  const rawInput = toolCall.rawInput ?? toolCall.args ?? params.input;
  const rawInputObj = (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput))
    ? rawInput as Record<string, unknown>
    : undefined;
  const mcp = geminiMcpMetadata(toolCall);
  if (mcp?.server_name === "keyline" && (mcp.tool_name === "workspace_read_command" || isKeylineOwnedTempTool(mcp.tool_name))) {
    const native = classifyKeylineNativeMcpPermission(`mcp__keyline__${mcp.tool_name}`, safetyMode, rawInput);
    if (native) return native;
  }
  if (/^(other|mcp|read|fetch|search|)$/.test(kindRaw) || (mcp && !extractShellCommandFromInput(rawInput))) {
    const server = mcp?.server_name ?? rawInputObj?.serverName ?? rawInputObj?.ServerName ?? rawInputObj?.server;
    const tool = mcp?.tool_name ?? rawInputObj?.toolName ?? rawInputObj?.ToolName ?? rawInputObj?.tool ?? rawInputObj?.name;
    const qualified = /^(?:Run\s+)?(?:mcp__keyline__|mcp_keyline_)([A-Za-z0-9_-]+)$/.exec(title.trim())?.[1];
    const named = server === "keyline" && typeof tool === "string" ? tool : undefined;
    if ((qualified && server && server !== "keyline") || (named && qualified && named !== qualified)) {
      return {decision:"reject",actionKind:"extension_write"};
    }
    // A model can put arbitrary server/tool fields into an unrelated tool's
    // arguments. Only an MCP envelope, qualified title or provider metadata
    // can establish the source of an approval request.
    if (qualified || mcp?.server_name === "keyline" || kindRaw === "mcp") {
      const dynamic = classifyPluginTool(named ?? qualified, safetyMode, resolvePluginToolRisk);
      if (dynamic) return dynamic;
    }
    if ((mcp?.server_name === "keyline" || kindRaw === "mcp") && named && /^[a-zA-Z0-9_]+$/.test(named)) {
      const native = classifyKeylineNativeMcpPermission(`mcp__keyline__${named}`, safetyMode, rawInput);
      if (native) return native;
    }
  }
  const locationPaths = Array.isArray(toolCall.locations)
    ? toolCall.locations
        .map((loc) => (loc && typeof loc === "object" ? String((loc as Record<string, unknown>).path ?? "") : ""))
        .filter(Boolean)
    : [];
  const extractedPaths = [...new Set([...locationPaths, ...extractFileEditPathsFromInput(rawInput)])];
  const resolvedCwd = cwd?.trim()
    || (typeof rawInputObj?.cwd === "string" && rawInputObj.cwd.trim() ? rawInputObj.cwd.trim() : undefined)
    || (typeof rawInputObj?.Cwd === "string" && rawInputObj.Cwd.trim() ? rawInputObj.Cwd.trim() : undefined);
  const foreignEnvelopeServer = hasForeignMcpServerAlias(rawInput)
    && (/^mcp tool\s/i.test(title.trim()) || kindRaw === "mcp" || Boolean(mcp));
  return classifyRuntimePermissionAction(title, kindRaw, rawInput, safetyMode, {
    foreignMcp: Boolean((mcp?.server_name && mcp.server_name !== "keyline") || foreignEnvelopeServer),
    editActionKind: "destructive_command",
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    ...(extraWritableDirs?.length ? { extraWritableDirs } : {}),
    ...(extractedPaths.length > 0 ? { paths: extractedPaths } : {}),
  });
}

interface AcpRejectionFeedback {
  kind: "user" | "policy";
  title: string;
  reason: string;
  note?: string;
  toolCallId?: string;
  fingerprint: string;
}

interface AcpToolCallMeta {
  title?: string;
  kind?: string;
  rawInput?: unknown;
  locations?: unknown;
}

interface AcpActiveTurn {
  emit: (event: RuntimeEvent) => void;
  request: RuntimeLaunchRequest;
  collectedText: string;
  fallbackLastText: string;
  thoughtBuffer: string;
  acceptingPromptUpdates: boolean;
  promptPending: () => boolean;
  contextUsage?: RuntimeContextUsage;
  detachedForRestart: boolean;
  seenToolCallIds: Set<string>;
  openToolCallIds: Set<string>;
  toolNamesById: Map<string, string>;
  toolCallMetaById: Map<string, AcpToolCallMeta>;
  rejectedToolCallIds: Set<string>;
  rejectedWithoutFollowup: boolean;
  pendingPermissions: Map<string, BrokerPendingPermissionBinding>;
  lastUserRejectedTitle?: string;
  lastPolicyRejectedTitle?: string;
  lastRejection?: AcpRejectionFeedback;
  pendingRejections: AcpRejectionFeedback[];
  consecutiveSameRejection?: { fingerprint: string; count: number };
  mixedQaRetry?: { note: string; toolCallId?: string };
  permissionDetached?: boolean;
  permissionCallbackError?: string;
  flushThought: () => void;
  promotePreToolNarration: () => void;
  pauseTimeout: () => void;
  resumeTimeout: () => void;
  touchTimeout: () => void;
  sessionId: () => string;
}

// Guard against a stubborn agent repeating the exact same rejected call in a tight loop,
// without imposing a low artificial cap on distinct user/policy denials across a long task.
const MAX_CONSECUTIVE_IDENTICAL_ACP_REJECTIONS = 2;
const MAX_TOTAL_ACP_REJECTION_HANDBACKS = 20;

function buildAcpRejectionFingerprint(
  kind: "user" | "policy",
  title: string,
  detail?: { command?: string; toolName?: string; rawInput?: unknown },
): string {
  const normTitle = title.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 160);
  const normCmd = detail?.command?.replace(/\s+/g, " ").trim().slice(0, 240) ?? "";
  const normTool = detail?.toolName?.trim().toLowerCase() ?? "";
  let inputPreview = "";
  if (detail?.rawInput !== undefined) {
    try {
      inputPreview = JSON.stringify(detail.rawInput).slice(0, 300);
    } catch {
      inputPreview = String(detail.rawInput).slice(0, 300);
    }
  }
  return `${kind}|${normTitle}|${normTool}|${normCmd || inputPreview}`;
}

function buildAcpRejectionContinuationPrompt(
  feedbacks: readonly AcpRejectionFeedback[],
  opts?: { quickMode?: boolean; repeatedSameCount?: number },
): string {
  const list = feedbacks.length > 0 ? feedbacks : [];
  if (list.length === 0) return "";
  if (opts?.quickMode) {
    const first = list[0]!;
    const safeTitle = boundText(first.title, 160);
    return [
      `[Keyline 工具执行反馈] 调用「${safeTitle}」已被安全策略拒绝，未执行（原因：${first.reason}）。`,
      "请不要调用任何工具，直接根据已有上下文输出最终文本结果。",
    ].join("\n");
  }
  if (list.length === 1) {
    const feedback = list[0]!;
    const safeTitle = boundText(feedback.title, 160);
    const repeatHint = (opts?.repeatedSameCount ?? 0) > 1
      ? "（注意：该相同调用此前已收到拒绝回答，请直接调整做法或回复用户，不要再次原样发起。）"
      : "";
    if (feedback.kind === "user") {
      return [
        `[Keyline 工具执行反馈] 上一步调用「${safeTitle}」已被用户拒绝，未执行。${repeatHint}`,
        ...(feedback.note ? [`用户附言：${boundText(feedback.note, 500)}`] : []),
        "这是用户对该操作的明确回答。请结合用户意愿自行决定下一步：按用户要求调整方案、改用其他无需该操作的方式继续完成，或直接向用户说明情况与可选方案。",
      ].join("\n");
    }
    return [
      `[Keyline 工具执行反馈] 上一步调用「${safeTitle}」已被安全策略拒绝，未执行。${repeatHint}`,
      `拒绝原因：${feedback.reason}`,
      "这是宿主对该调用的返回结果。请基于当前上下文自行决定下一步：改用当前允许的替代方式、跳过该步骤继续其余工作，或直接向用户说明限制与原因。",
    ].join("\n");
  }
  const lines = [
    `[Keyline 工具执行反馈] 上一步共 ${list.length} 项调用未获执行，以下是逐项结果：`,
  ];
  for (const [idx, feedback] of list.entries()) {
    const safeTitle = boundText(feedback.title, 140);
    if (feedback.kind === "user") {
      const notePart = feedback.note ? `（用户附言：${boundText(feedback.note, 400)}）` : "";
      lines.push(`${idx + 1}. 「${safeTitle}」已被用户拒绝，未执行${notePart}。`);
    } else {
      lines.push(`${idx + 1}. 「${safeTitle}」已被安全策略拒绝，未执行（原因：${feedback.reason}）。`);
    }
  }
  lines.push("请结合以上回答自行决定下一步：调整方案、改用允许的方式继续推进，或直接向用户说明情况。");
  return lines.join("\n");
}

function describeAcpPolicyRejectionReason(opts: {
  effectiveSafetyMode: ExecutionSafetyMode;
  privateChatTaskRouting?: boolean;
  keylineMcpToolName?: string;
  rawInput?: unknown;
  hasForeignEnvelopeServer?: boolean;
  hasMismatchedQualifiedTool?: boolean;
}): string {
  if (opts.effectiveSafetyMode === "readonly") {
    return opts.privateChatTaskRouting
      ? "当前处于伙伴私聊只读边界（readonly），禁止直接执行命令或写操作；如需推进需要修改或运行命令的任务，请调用 matter_create 转入后台任务，或改用只读方式直接回答。"
      : "当前任务或伙伴处于只读安全模式（readonly），禁止执行写操作、修改工作区或启动后台命令。";
  }
  if (opts.hasForeignEnvelopeServer || opts.hasMismatchedQualifiedTool) {
    return "MCP 工具来源校验未通过（服务名或工具名不匹配）。";
  }
  if (opts.keylineMcpToolName === "keyline_toolset_read" && opts.rawInput && typeof opts.rawInput === "object") {
    const obj = opts.rawInput as Record<string, unknown>;
    const argsObj = (obj.Arguments ?? obj.arguments ?? obj) as Record<string, unknown>;
    const innerTool = typeof argsObj?.tool === "string" ? argsObj.tool.trim() : "";
    if (innerTool) {
      return `工具「${innerTool}」当前参数属于写/执行操作，不能通过 keyline_toolset_read 调用；请改用 keyline_toolset_exec({ tool: "${innerTool}", input: ... })。`;
    }
  }
  return "当前安全策略不允许执行该操作。";
}

interface AcpPooledProcess {
  key: string;
  providerId?: string;
  child?: ChildProcessWithoutNullStreams;
  stdoutLines?: ReturnType<typeof createInterface>;
  stderrLines?: ReturnType<typeof createInterface>;
  brokerHandle?: BrokerProcessHandle;
  detachedForRestart?: boolean;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  nextRpcId: number;
  initialized: boolean;
  supportsSessionResume: boolean;
  supportsHttpMcp: boolean;
  knownSessions: Set<string>;
  sessionMcpTokens: Map<string, string>;
  sessionAllowedKeys: Map<string, Set<string>>;
  busy: boolean;
  alive: boolean;
  lastUsedAt?: number;
  idleTimer?: NodeJS.Timeout;
  activeTurn?: AcpActiveTurn;
  sandboxCleanup?: () => void;
  crushDataDir?: string;
}

export const ACP_POOL_IDLE_TTL_MS = 300_000;
// WorkBuddy / CodeBuddy CLI triggers an immediate single-use refresh-token rotation
// on every cold process start >30s after the previous refresh; keeping warm ACP workers
// alive longer avoids frequent cold restarts across normal conversation pauses.
export const CODEBUDDY_ACP_POOL_IDLE_TTL_MS = 2 * 60 * 60_000;
const ACP_POOL_MAX_PER_KEY = 3;
const ACP_POOL_MAX_TOTAL = 8;

export function resolveAcpPoolIdleTtlMs(
  provider: Pick<RuntimeProviderRecord, "id" | "preset">,
): number {
  const isCodeBuddy = provider.preset === "codebuddy"
    || provider.id === "rt:codebuddy"
    || provider.id.startsWith("rt:codebuddy:");
  return isCodeBuddy ? CODEBUDDY_ACP_POOL_IDLE_TTL_MS : ACP_POOL_IDLE_TTL_MS;
}

export class AcpLocalAdapter implements AgentRuntimeAdapter {
  readonly kind: RuntimeKind = "acp_local";
  private readonly pool = new Map<string, AcpPooledProcess[]>();
  private readonly liveEntries = new Set<AcpPooledProcess>();
  private readonly sessionLocks = new Map<string, Promise<void>>();

  probe(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult> {
    return probeLocalProvider(provider);
  }

  dispose(): void {
    for (const entry of [...this.liveEntries]) {
      this.destroyEntry(entry);
    }
    this.liveEntries.clear();
    this.pool.clear();
  }

  evictProvider(providerId: string): void {
    const target = providerId.trim();
    if (!target) return;
    for (const entry of [...this.liveEntries]) {
      if (entry.providerId === target || entry.key.startsWith(`["${target}",`)) {
        this.destroyEntry(entry);
      }
    }
  }

  clearSessionAllowedKeys(): void {
    for (const entry of this.liveEntries) {
      entry.sessionAllowedKeys.clear();
    }
  }

  /** Exposed for tests/diagnostics to observe live warm ACP worker count. */
  warmProcessCount(): number {
    let count = 0;
    for (const entry of this.liveEntries) {
      if (entry.alive) count += 1;
    }
    return count;
  }

  private removeFromPool(entry: AcpPooledProcess): void {
    const bucket = this.pool.get(entry.key);
    if (!bucket) return;
    const idx = bucket.indexOf(entry);
    if (idx >= 0) bucket.splice(idx, 1);
    if (bucket.length === 0) this.pool.delete(entry.key);
  }

  private isInPool(entry: AcpPooledProcess): boolean {
    const bucket = this.pool.get(entry.key);
    return Boolean(bucket && bucket.includes(entry));
  }

  private totalPooledEntries(): number {
    let total = 0;
    for (const bucket of this.pool.values()) total += bucket.length;
    return total;
  }

  private evictOldestIdleFromPool(exclude?: AcpPooledProcess): boolean {
    let oldest: AcpPooledProcess | undefined;
    for (const bucket of this.pool.values()) {
      for (const candidate of bucket) {
        if (candidate === exclude || candidate.busy || candidate.detachedForRestart) continue;
        if (!oldest || (candidate.lastUsedAt ?? 0) < (oldest.lastUsedAt ?? 0)) {
          oldest = candidate;
        }
      }
    }
    if (!oldest) return false;
    this.destroyEntry(oldest);
    return true;
  }

  private addToPool(entry: AcpPooledProcess): boolean {
    if (this.isInPool(entry)) return true;
    const bucket = this.pool.get(entry.key) ?? [];
    if (bucket.length >= ACP_POOL_MAX_PER_KEY) return false;
    while (this.totalPooledEntries() >= ACP_POOL_MAX_TOTAL) {
      if (!this.evictOldestIdleFromPool(entry)) return false;
    }
    bucket.push(entry);
    this.pool.set(entry.key, bucket);
    return true;
  }

  private destroyEntry(entry: AcpPooledProcess): void {
    entry.alive = false;
    entry.busy = false;
    entry.activeTurn = undefined;
    this.liveEntries.delete(entry);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    this.removeFromPool(entry);
    for (const waiter of entry.pending.values()) {
      waiter.reject(new Error("ACP 进程已关闭。"));
    }
    entry.pending.clear();
    try { entry.stdoutLines?.close(); } catch { /* ignore */ }
    try { entry.stderrLines?.close(); } catch { /* ignore */ }
    if (!entry.detachedForRestart) {
      try { entry.sandboxCleanup?.(); } catch { /* ignore */ }
      entry.sandboxCleanup = undefined;
      if (entry.brokerHandle) {
        entry.brokerHandle.kill();
        entry.brokerHandle.release();
      } else if (entry.child) {
        killGracefully(entry.child);
      }
    }
  }

  private sendFrame(entry: AcpPooledProcess, payload: object): void {
    if (!entry.alive || entry.detachedForRestart) return;
    if (entry.brokerHandle) {
      if (entry.brokerHandle.isAlive()) {
        entry.brokerHandle.writeLine(JSON.stringify(payload));
      }
      return;
    }
    if (entry.child && !entry.child.killed && entry.child.stdin.writable) {
      entry.child.stdin.write(JSON.stringify(payload) + "\n");
    }
  }

  private rpc(entry: AcpPooledProcess, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (!entry.alive) {
        reject(new Error("ACP 进程未运行。"));
        return;
      }
      const id = entry.nextRpcId++;
      entry.pending.set(id, { resolve, reject });
      this.sendFrame(entry, { jsonrpc: "2.0", id, method, params });
    });
  }

  private sendAcpPermissionOutcome(
    entry: AcpPooledProcess,
    rpcId: string | number,
    opts: {
      approved: boolean;
      sessionAllow: boolean;
      detachedDecision: boolean;
      aborted: boolean;
      actionKind: ApprovalActionKind;
      hasRmCommand: boolean;
      options: Array<{ optionId?: string; kind?: string; name?: string }>;
    },
  ): void {
    const { approved, detachedDecision, aborted, actionKind, hasRmCommand, options } = opts;
    const allowOnceOption = options.find((opt) => opt.kind === "allow_once")?.optionId;
    const allowAlwaysOption = options.find((opt) => opt.kind === "allow_always")?.optionId;
    // Always keep child ACP runtimes on `allow_once` so Keyline's host permission gate
    // (including newly learned `require_ask` tightening rules) stays authoritative across turns.
    const allowOption = allowOnceOption
      ?? (actionKind !== "external_send" && !hasRmCommand ? allowAlwaysOption : undefined)
      ?? "allow";
    const rejectOnceOption = options.find((opt) => opt.kind === "reject_once")?.optionId;
    const rejectAlwaysOption = options.find((opt) => opt.kind === "reject_always")?.optionId;
    const rejectOption = rejectOnceOption ?? rejectAlwaysOption;
    const permissionOutcome = approved
      ? { outcome: "selected", optionId: allowOption }
      : (aborted || detachedDecision || !rejectOption)
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId: rejectOption };
    this.sendFrame(entry, {
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        outcome: permissionOutcome,
      },
    });
  }

  private wireEntryTransport(entry: AcpPooledProcess): void {
    const onStderrLine = (line: string) => {
      if (entry.detachedForRestart) return;
      if (line.trim()) entry.activeTurn?.touchTimeout();
      entry.activeTurn?.emit({ type: "cli_log", stream: "stderr", line: boundText(line, MAX_LOG_LINE_BYTES) });
    };

    const onStdoutLine = (line: string) => {
      if (entry.detachedForRestart) return;
      if (!line.trim()) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        entry.activeTurn?.touchTimeout();
        entry.activeTurn?.emit({ type: "cli_log", stream: "stdout", line: boundText(line, MAX_LOG_LINE_BYTES) });
        return;
      }
      // JSON-RPC response to our request
      if (typeof frame.id === "number" && !frame.method) {
        const waiter = entry.pending.get(frame.id);
        if (!waiter) return;
        entry.activeTurn?.touchTimeout();
        entry.pending.delete(frame.id);
        if (frame.error && typeof frame.error === "object") {
          entry.activeTurn?.emit({
            type: "cli_log",
            stream: "stderr",
            line: boundText(`[acp-error] ${line}`, MAX_LOG_LINE_BYTES),
          });
          waiter.reject(new Error(formatAcpRpcError(frame.error as Record<string, unknown>)));
        } else {
          waiter.resolve(frame.result);
        }
        return;
      }
      const turn = entry.activeTurn;
      if (!turn || turn.detachedForRestart) return;
      // Incoming ACP notification: session/update
      if (frame.method === "session/update" && frame.params && typeof frame.params === "object") {
        // ACP `session/load` replays prior conversation history via `session/update` before resolving.
        // Drop notifications outside the active `session/prompt` window (or from unrelated sessions)
        // so replayed history never leaks into the current turn's reply, tool trace, or usage.
        if (!turn.acceptingPromptUpdates) return;
        const paramsObj = frame.params as Record<string, unknown>;
        const boundSid = turn.sessionId();
        if (typeof paramsObj.sessionId === "string" && paramsObj.sessionId && boundSid && paramsObj.sessionId !== boundSid) {
          return;
        }
        turn.touchTimeout();
        turn.emit({ type: "cli_log", stream: "stdout", line: boundText(line, MAX_LOG_LINE_BYTES) });
        const updateObj = (paramsObj.update && typeof paramsObj.update === "object" ? paramsObj.update : paramsObj) as Record<string, unknown>;
        const isCrushAcpTurn = resolveAcpPresetKey(turn.request.provider) === "crush";
        const updateKind = String(updateObj.sessionUpdate ?? updateObj.type ?? "");
        if ((updateKind === "tool_call" || updateKind === "tool_call_update") && typeof updateObj.toolCallId === "string" && updateObj.toolCallId) {
          const prev = turn.toolCallMetaById.get(updateObj.toolCallId) ?? {};
          const rawTitleUpdate = typeof updateObj.title === "string" && updateObj.title.trim()
            ? (isCrushAcpTurn ? normalizeCrushKeylineMcpTitle(updateObj.title.trim()) : updateObj.title.trim())
            : undefined;
          const nextMeta: AcpToolCallMeta = {
            ...prev,
            ...(rawTitleUpdate ? { title: rawTitleUpdate } : {}),
            ...(typeof updateObj.kind === "string" && updateObj.kind.trim() ? { kind: updateObj.kind.trim() } : {}),
            ...(updateObj.rawInput !== undefined ? { rawInput: updateObj.rawInput } : {}),
            ...(Array.isArray(updateObj.locations) ? { locations: updateObj.locations } : {}),
          };
          turn.toolCallMetaById.set(updateObj.toolCallId, nextMeta);
          if (turn.toolCallMetaById.size > 512) {
            const oldestKey = turn.toolCallMetaById.keys().next().value;
            if (oldestKey) turn.toolCallMetaById.delete(oldestKey);
          }
        }
        // session/prompt may have already resolved earlier in this stdout chunk.
        // Only usage_update describes the window. The final RPC usage is a turn total.
        if (turn.request.onContextUsage && updateObj.sessionUpdate === "usage_update"
          && boundSid && paramsObj.sessionId === boundSid && turn.promptPending()) {
          const { used, size } = updateObj;
          if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0
            && typeof size === "number" && Number.isSafeInteger(size) && size > 0 && used <= size) {
            turn.contextUsage = { inputTokens: used, windowTokens: size };
          }
        }
        const usage = extractAcpUsage(updateObj) ?? extractAcpUsage(paramsObj);
        if (usage) turn.emit({ type: "usage", usage });
        const actions = parseStructuredCliLine(line, {
          resolveToolName: (id) => turn.toolNamesById.get(id),
        }) ?? [];
        for (const action of actions) {
          switch (action.type) {
            case "text_delta":
              turn.flushThought();
              if (action.text.trim()) {
                turn.rejectedWithoutFollowup = false;
                turn.pendingRejections.length = 0;
              }
              turn.collectedText = boundText(turn.collectedText + action.text, MAX_OUTPUT_BYTES);
              turn.emit({ type: "text_delta", text: action.text });
              break;
            case "thinking":
              turn.thoughtBuffer = boundText(turn.thoughtBuffer + action.text, 2_400);
              break;
            case "tool_start": {
              if (action.id && turn.seenToolCallIds.has(action.id)) break;
              turn.seenToolCallIds.add(action.id);
              const normalizedStartName = isCrushAcpTurn ? normalizeCrushKeylineMcpTitle(action.name) : action.name;
              const normalizedStartLabel = action.label && isCrushAcpTurn
                ? normalizeCrushKeylineMcpTitle(action.label)
                : action.label;
              if (action.id && normalizedStartName) turn.toolNamesById.set(action.id, normalizedStartName);
              if (turn.mixedQaRetry?.toolCallId !== action.id) turn.mixedQaRetry = undefined;
              turn.flushThought();
              turn.promotePreToolNarration();
              turn.openToolCallIds.add(action.id);
              turn.emit({
                type: "tool_start",
                id: action.id,
                name: normalizedStartName,
                ...(normalizedStartLabel ? { label: normalizedStartLabel } : {}),
                ...(action.input ? { input: boundMediaAwareToolPayload(normalizedStartName, action.input, 1_600) } : {}),
              });
              break;
            }
            case "tool_end": {
              // A terminal tool_call may be echoed as tool_call_update. Allow
              // unseen late completions and every passive plan snapshot.
              if (action.id && action.id !== "acp-plan") {
                if (turn.seenToolCallIds.has(action.id) && !turn.openToolCallIds.has(action.id)) break;
                turn.seenToolCallIds.add(action.id);
              }
              turn.flushThought();
              // Only tool_start may promote already-streamed narration to thinking.
              turn.openToolCallIds.delete(action.id);
              const rawActionName = action.name && isCrushAcpTurn ? normalizeCrushKeylineMcpTitle(action.name) : action.name;
              const resolvedToolName = rawActionName || (action.id ? turn.toolNamesById.get(action.id) : undefined) || "";
              const normalizedEndLabel = action.label && isCrushAcpTurn
                ? normalizeCrushKeylineMcpTitle(action.label)
                : action.label;
              if (action.id) {
                turn.toolNamesById.delete(action.id);
                turn.toolCallMetaById.delete(action.id);
              }
              turn.emit({
                type: "tool_end",
                id: action.id,
                ...(rawActionName || resolvedToolName ? { name: rawActionName || resolvedToolName } : {}),
                ...(normalizedEndLabel ? { label: normalizedEndLabel } : {}),
                ...(action.input ? { input: boundMediaAwareToolPayload(resolvedToolName, action.input, 1_600) } : {}),
                status: action.status,
                ...(action.output ? { output: boundMediaAwareToolPayload(resolvedToolName, action.output, 2_400) } : {}),
                ...(action.error ? { error: boundText(action.error, 800) } : {}),
              });
              break;
            }
            case "usage":
              turn.emit({ type: "usage", usage: action.usage });
              break;
            case "rate_limit":
              turn.emit({
                type: "rate_limit",
                windows: action.windows,
                ...(action.limitReached ? { limitReached: true } : {}),
                ...(action.resetsAt ? { resetsAt: action.resetsAt } : {}),
                ...(action.message ? { message: action.message } : {}),
              });
              break;
          }
        }
        return;
      }
      // Incoming ACP permission request: classify accurately and enforce partner safety profile
      if (
        frame.method === "session/request_permission"
        && (typeof frame.id === "string" || typeof frame.id === "number")
      ) {
        turn.mixedQaRetry = undefined;
        turn.touchTimeout();
        turn.emit({ type: "cli_log", stream: "stdout", line: boundText(line, MAX_LOG_LINE_BYTES) });
        const rpcId: string | number = frame.id;
        const params = (frame.params && typeof frame.params === "object" ? frame.params : {}) as Record<string, unknown>;
        const rawToolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
        const toolCallId = typeof rawToolCall.toolCallId === "string" ? rawToolCall.toolCallId : undefined;
        const cachedMeta = toolCallId ? turn.toolCallMetaById.get(toolCallId) : undefined;
        const isCrushPermissionTurn = resolveAcpPresetKey(turn.request.provider) === "crush";
        // ACP agents such as Crush send title/kind/rawInput in preceding `tool_call`/`tool_call_update`
        // notifications and pass only `{ toolCallId }` inside `session/request_permission`.
        const toolCall: Record<string, unknown> = cachedMeta
          ? {
              ...rawToolCall,
              ...(rawToolCall.title === undefined && cachedMeta.title !== undefined ? { title: cachedMeta.title } : {}),
              ...(rawToolCall.kind === undefined && cachedMeta.kind !== undefined ? { kind: cachedMeta.kind } : {}),
              ...(rawToolCall.rawInput === undefined && cachedMeta.rawInput !== undefined ? { rawInput: cachedMeta.rawInput } : {}),
              ...(rawToolCall.locations === undefined && cachedMeta.locations !== undefined ? { locations: cachedMeta.locations } : {}),
            }
          : rawToolCall;
        const rawTitleUnnormalized = String(toolCall.title ?? params.title ?? "ACP 工具权限请求");
        const rawTitle = isCrushPermissionTurn
          ? normalizeCrushKeylineMcpTitle(rawTitleUnnormalized)
          : rawTitleUnnormalized;
        const effectiveParams = toolCall !== rawToolCall || rawTitle !== rawTitleUnnormalized
          ? { ...params, toolCall: { ...toolCall, title: rawTitle } }
          : params;
        const kindRaw = String(toolCall.kind ?? params.kind ?? "");
        const rawInput = toolCall.rawInput ?? toolCall.args ?? params.input;
        const rawInputObj = (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput))
          ? rawInput as Record<string, unknown>
          : undefined;
        const explicitCommand = extractShellCommandFromInput(rawInput);
        const command = explicitCommand
          ?? ((/^(?:execute|exec|bash|shell|terminal)$/i.test(kindRaw) || !kindRaw) && looksLikeShellCommandTitle(rawTitle)
            ? rawTitle.trim()
            : undefined);
        const cwd = typeof rawInputObj?.cwd === "string" && rawInputObj.cwd.trim()
          ? rawInputObj.cwd.trim()
          : (typeof rawInputObj?.Cwd === "string" && rawInputObj.Cwd.trim()
            ? rawInputObj.Cwd.trim()
            : turn.request.cwd);
        const locationPaths = Array.isArray(toolCall.locations)
          ? toolCall.locations
              .map((loc) => (loc && typeof loc === "object" ? String((loc as Record<string, unknown>).path ?? "") : ""))
              .filter(Boolean)
          : [];
        const paths = [...new Set([...locationPaths, ...extractFileEditPathsFromInput(rawInput)])];
        const options = Array.isArray(params.options)
          ? params.options as { optionId?: string; kind?: string; name?: string }[]
          : [];
        const effectiveSafetyMode = turn.request.executionSafetyMode ?? turn.request.agent.executionSafetyMode ?? "workspace_write";
        const acpWorktreeCommonDir = effectiveSafetyMode !== "readonly" ? linkedWorktreeMetadata(turn.request.cwd) : undefined;
        const acpAuthorizedDirs = expandAuthorizedDirsForWorktrees(turn.request.cwd, [
          turn.request.outputsDir?.trim() || join(turn.request.taskDir, "outputs"),
          ...(turn.request.stableWritableDir ? [turn.request.stableWritableDir] : []),
          ...(turn.request.orgSharedDir ? [turn.request.orgSharedDir] : []),
          ...(acpWorktreeCommonDir ? [acpWorktreeCommonDir, dirname(acpWorktreeCommonDir)] : []),
          ...(turn.request.extraWritableDirs ?? []),
          ...(turn.request.osSandbox?.extraAllowedWritePaths ?? []),
        ]);
        const classified = classifyAcpPermissionRequest(
          rawTitle,
          effectiveParams,
          effectiveSafetyMode,
          cwd,
          turn.request.resolvePluginToolRisk,
          acpAuthorizedDirs,
        );
        const mcp = geminiMcpMetadata(toolCall);
        const qualifiedKeylineTool = /^(?:Run\s+)?(?:mcp__keyline__|mcp_keyline_)([A-Za-z0-9_-]+)$/.exec(rawTitle.trim())?.[1];
        const hasForeignEnvelopeServer = hasForeignMcpServerAlias(rawInput)
          && (/^mcp tool\s/i.test(rawTitle.trim()) || kindRaw === "mcp" || Boolean(mcp) || Boolean(qualifiedKeylineTool));
        const hasConflictingEnvelopeTool = hasConflictingMcpToolAlias(rawInput);
        const isForeignMcp = Boolean((mcp?.server_name && mcp.server_name !== "keyline") || hasForeignEnvelopeServer);
        const permissionTitle = mcp?.server_name === "keyline" && mcp.tool_name && /^[a-zA-Z0-9_]+$/.test(mcp.tool_name)
          ? `mcp__keyline__${mcp.tool_name}` : rawTitle;
        const permissionKind = mcp?.server_name === "keyline"
          && (mcp.tool_name === "workspace_read_command" || isKeylineOwnedTempTool(mcp.tool_name)) ? "mcp" : kindRaw;
        const keylineMcpToolName = mcp?.server_name === "keyline"
          ? mcp.tool_name
          : (qualifiedKeylineTool
            ?? (kindRaw === "mcp" && !hasForeignEnvelopeServer && !hasConflictingEnvelopeTool && (rawInputObj?.serverName === "keyline" || rawInputObj?.ServerName === "keyline" || rawInputObj?.server === "keyline")
              ? (typeof rawInputObj?.toolName === "string" ? rawInputObj.toolName
                : typeof rawInputObj?.ToolName === "string" ? rawInputObj.ToolName
                : typeof rawInputObj?.tool === "string" ? rawInputObj.tool
                : typeof rawInputObj?.name === "string" ? rawInputObj.name : undefined)
              : undefined));
        const isKeylineNativeOrPlugin = !isForeignMcp && !hasConflictingEnvelopeTool && Boolean(
          isStrictKeylineMcpEnvelope(rawTitle, rawInput)
          || (keylineMcpToolName && classifyPluginTool(keylineMcpToolName, effectiveSafetyMode, turn.request.resolvePluginToolRisk))
          || classifyKeylineNativeMcpPermission(
            permissionTitle.toLowerCase(),
            effectiveSafetyMode,
            rawInput,
            permissionKind === "mcp",
            permissionKind === "other",
          ),
        );
        const envelopeToolName = extractKeylineMcpToolNameFromInput(rawInput);
        const mcpToolLower = mcp?.server_name === "keyline" && typeof mcp.tool_name === "string"
          ? mcp.tool_name.trim().toLowerCase() || undefined
          : undefined;
        const hasMismatchedQualifiedTool = Boolean(
          (qualifiedKeylineTool && envelopeToolName && qualifiedKeylineTool.toLowerCase() !== envelopeToolName)
          || (qualifiedKeylineTool && mcpToolLower && qualifiedKeylineTool.toLowerCase() !== mcpToolLower)
          || (mcpToolLower && envelopeToolName && mcpToolLower !== envelopeToolName),
        );
        // Only trust authentic ACP Keyline MCP transports for direct bridge handoff:
        // 1) Gemini provider metadata (`_meta["gemini-cli"].mcp.server_name === "keyline"`),
        // 2) Strict AGY pure MCP envelope (`MCP Tool <tool>` with only MCP envelope keys),
        // 3) Explicit non-execute MCP/other kind with qualified `mcp__keyline__*` or Keyline MCP envelope.
        const hasVerifiedAcpKeylineSource = Boolean(
          mcp?.server_name === "keyline"
          || isStrictKeylineMcpToolCallEnvelope(rawTitle, rawInput)
          || ((kindRaw === "mcp" || kindRaw === "other") && Boolean(qualifiedKeylineTool || (kindRaw === "mcp" && envelopeToolName))),
        );
        const isKeylineMcpBridgeTarget = Boolean(
          turn.request.mcpEndpoint
          && isKeylineNativeOrPlugin
          && hasVerifiedAcpKeylineSource
          && !isForeignMcp
          && !hasForeignEnvelopeServer
          && !hasConflictingEnvelopeTool
          && !hasMismatchedQualifiedTool
          && !explicitCommand,
        );
        const splitNote = !mcp && /^(?:execute|exec|bash|shell|terminal)/i.test(kindRaw)
          ? splitNativeQaRemovalRetryNoteForToolInput(rawInput, effectiveSafetyMode, { cwd, authorizedDirs: acpAuthorizedDirs }) : undefined;
        const deferToAiReviewer = effectiveSafetyMode === "auto_approve"
          && turn.request.aiAutoReviewEnabled === true
          && Boolean(turn.request.onPermissionRequest)
          && shouldDeferAutoApproveToAiReviewer(permissionTitle, permissionKind, rawInput, {
            cwd,
            extraWritableDirs: acpAuthorizedDirs,
            paths,
            foreignMcp: isForeignMcp,
          });
        const engineLabel = turn.request.provider.name || "ACP";
        const effectiveToolName = isForeignMcp && mcp?.server_name && mcp?.tool_name
          ? `mcp__${mcp.server_name}__${mcp.tool_name}`
          : (kindRaw || undefined);
        const inspection = inspectRuntimePermissionRequest({
          actionKind: classified.actionKind,
          engineLabel,
          rawTitle,
          command,
          toolName: effectiveToolName,
          rawInput,
          cwd,
          paths,
        });
        const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd, authorizedDirs: acpAuthorizedDirs }) : undefined;
        const isHighRiskCmd = commandRisk?.level === "high_risk";
        const manualRemoval = effectiveSafetyMode === "auto_approve" && Boolean(command && hasUnsafeShellRemovalForAutoApprove(command, { cwd, authorizedDirs: acpAuthorizedDirs }));
        const hasRmCommand = manualRemoval || (commandRisk !== undefined && commandRisk.level !== "none");
        const isShellLike = Boolean(command) || /^(?:execute|exec|bash|shell|terminal)/i.test(kindRaw);
        const headlessChromiumGuardNote = !mcp && isShellLike
          ? macOsHeadlessChromiumKeychainGuardNoteForToolInput(rawInput)
          : undefined;
        const isEditLike = /^(?:edit|write|create|multiedit|notebookedit|file_change|apply_patch)/i.test(kindRaw)
          || (!isShellLike && /\b(edit_file|write_file|create_file|patch|replace)\b/i.test(rawTitle));
        const isWebFetchLike = /^(?:fetch|webfetch)/i.test(kindRaw) || (!isShellLike && /\bwebfetch\b/i.test(rawTitle));
        const acpNetworkHost = (() => {
          const rawUrl = typeof rawInputObj?.url === "string"
            ? rawInputObj.url.trim()
            : (typeof rawInputObj?.URL === "string" ? rawInputObj.URL.trim() : "");
          if (!rawUrl) return undefined;
          try {
            return new URL(rawUrl).hostname.toLowerCase() || undefined;
          } catch {
            return undefined;
          }
        })();
        const inWorkspaceEdit = isEditLike
          && !isForeignMcp
          && (effectiveSafetyMode === "auto_approve" || effectiveSafetyMode === "workspace_write")
          && classified.decision !== "reject"
          && isFileEditWithinAuthorizedWorkspace(paths, undefined, cwd, acpAuthorizedDirs);
        const readOnlyFastAllow = !isKeylineNativeOrPlugin
          && !isEditLike
          && !isShellLike
          && !isForeignMcp
          && !isWebFetchLike
          && classified.decision === "allow"
          && !deferToAiReviewer
          && !manualRemoval;
        const staticAllowable = effectiveSafetyMode === "auto_approve"
          && !isForeignMcp
          && !manualRemoval
          && !isHighRiskCmd
          && !isSensitiveMetadataHost(acpNetworkHost)
          && classified.decision === "allow"
          && (inWorkspaceEdit || readOnlyFastAllow || isShellLike || isWebFetchLike);
        // Never collapse shell commands to a blanket `"destructive_command:execute"` session key.
        // Keyline host manages scoped project/session/global grants authoritatively.
        const permGroupKey = isShellLike || isForeignMcp || classified.actionKind === "external_send"
          ? (inspection.grantRule ? `${classified.actionKind}:${inspection.grantRule.exactKey}` : "")
          : `${classified.actionKind}:${(kindRaw || rawTitle).toLowerCase().slice(0, 64)}`;
        const approvalTitle = inspection.suggestedTitle
          ?? formatRuntimePermissionTitle(rawTitle, {
            engineLabel,
            command,
            fallback: "ACP 工具权限请求",
          });

        void (async () => {
          let approved = false;
          let sessionAllow = false;
          let rejectedByUser = false;
          let rejectedByPolicy = false;
          let detachedDecision = false;
          let callbackError: string | undefined;
          let rejectionNote: string | undefined;
          let policyRejectionReason: string | undefined;

          try {
            if (splitNote) {
              rejectedByPolicy = true;
              turn.collectedText = "";
              turn.emit({ type: "cli_log", stream: "stderr", line: `[acp-permission] ${splitNote}` });
            } else if (headlessChromiumGuardNote) {
              approved = false;
              rejectedByPolicy = true;
              policyRejectionReason = headlessChromiumGuardNote;
              turn.collectedText = "";
              turn.emit({ type: "cli_log", stream: "stderr", line: `[acp-permission] ${headlessChromiumGuardNote}` });
            } else if (
              hasMismatchedQualifiedTool
              || (hasConflictingEnvelopeTool && (Boolean(qualifiedKeylineTool) || Boolean(mcp) || kindRaw === "mcp" || /^mcp tool\s/i.test(rawTitle.trim())))
            ) {
              approved = false;
              rejectedByPolicy = true;
              policyRejectionReason = "MCP 工具来源校验未通过（服务名或工具名存在冲突）。";
            } else if (isKeylineMcpBridgeTarget) {
              // Authentic Keyline native/plugin MCP calls are enforced solely inside LocalMcpBridge,
              // which returns readonly, gateway, capability, and approval denials as normal tool answers
              // without triggering an ACP-level hard rejection / turn abort.
              approved = true;
            } else if (classified.decision === "reject") {
              approved = false;
              rejectedByPolicy = true;
              policyRejectionReason = describeAcpPolicyRejectionReason({
                effectiveSafetyMode,
                privateChatTaskRouting: turn.request.privateChatTaskRouting,
                keylineMcpToolName: keylineMcpToolName ?? envelopeToolName,
                rawInput,
                hasForeignEnvelopeServer,
                hasMismatchedQualifiedTool,
              });
            } else if (
              isKeylineNativeOrPlugin
              && classified.decision === "allow"
              && !hasForeignEnvelopeServer
              && !hasConflictingEnvelopeTool
              && !hasMismatchedQualifiedTool
            ) {
              // Keyline's own LocalMcpBridge enforces host-side permissions & approval cards directly.
              approved = true;
            } else if (effectiveSafetyMode === "full_auto" && !manualRemoval) {
              approved = true;
            } else if (turn.request.onPermissionRequest) {
              // Always route non-Keyline-native ACP actions through Keyline's unified permission gate so
              // workspace boundaries, external MCP rules, and cross-engine `require_ask` policies stay authoritative.
              turn.pauseTimeout();
              const permKey = String(rpcId);
              let detachedForRestartDecision = false;
              try {
                const decision = normalizePermissionDecision(
                  await turn.request.onPermissionRequest({
                    actionKind: classified.actionKind,
                    title: approvalTitle,
                    summary: inspection.instantSummary,
                    options: buildInspectedPermissionOptions(inspection, classified.actionKind)
                      .filter(option => !manualRemoval || option.id === "accept" || option.id === "decline"),
                    detail: sanitizeRuntimePermissionDetail({
                      engine: engineLabel,
                      requestType: isEditLike
                        ? "file_change"
                        : isWebFetchLike
                          ? "network"
                          : "command_execution",
                      ...(toolCallId ? { toolCallId } : {}),
                      ...(effectiveToolName ? { toolName: boundText(effectiveToolName, 160) } : {}),
                      ...(isForeignMcp && mcp?.server_name ? { mcpServerName: mcp.server_name } : {}),
                      ...(isForeignMcp && mcp?.tool_name ? { mcpToolName: mcp.tool_name } : {}),
                      ...(command ? { command } : {}),
                      ...(cwd ? { cwd } : {}),
                      ...(acpNetworkHost ? { networkHost: acpNetworkHost } : {}),
                      ...(paths.length > 0 ? { paths } : {}),
                      ...(rawInput !== undefined ? { toolInput: summarizeToolInputPreview(rawInput, 4_000) } : {}),
                      ...(inWorkspaceEdit ? { inWorkspaceEdit: true } : {}),
                      ...(readOnlyFastAllow ? { readOnlyFastAllow: true } : {}),
                      ...(staticAllowable ? { staticAutoApproveDecision: "allow" } : {}),
                      ...buildInspectionDetailFields(inspection),
                    }),
                    onApprovalCreated: (approvalId) => {
                      turn.pendingPermissions.set(permKey, {
                        rpcId,
                        approvalId,
                        approvalTitle,
                        actionKind: classified.actionKind,
                        ...(toolCallId ? { toolCallId } : {}),
                        permGroupKey,
                        hasRmCommand,
                        canSession: !manualRemoval && inspection.grantRule?.canSession !== false,
                        options,
                      });
                    },
                  }),
                );
                if (decision.detachedForRestart || turn.detachedForRestart || entry.detachedForRestart) {
                  detachedForRestartDecision = true;
                  return;
                }
                turn.pendingPermissions.delete(permKey);
                approved = decision.status === "approved";
                sessionAllow = !manualRemoval && isSessionApprovalChoice(decision);
                detachedDecision = Boolean(decision.detached);
                if (detachedDecision) turn.permissionDetached = true;
                if (!approved && !detachedDecision && !turn.request.signal.aborted) {
                  rejectedByUser = true;
                  rejectionNote = decision.note?.trim() || undefined;
                }
              } finally {
                if (!detachedForRestartDecision && !turn.detachedForRestart && !entry.detachedForRestart) {
                  turn.resumeTimeout();
                }
              }
            } else if (manualRemoval) {
              rejectedByPolicy = true;
              policyRejectionReason = "当前非交互安全策略禁止自动删除缺少本轮独占临时文件凭据的目标。";
            } else {
              approved = classified.decision === "allow" && !deferToAiReviewer;
              if (!approved) {
                rejectedByPolicy = true;
                policyRejectionReason = effectiveSafetyMode === "readonly"
                  ? "当前任务或伙伴处于只读安全模式（readonly），禁止执行写操作或外部命令。"
                  : "当前非交互运行环境不支持弹窗审批，安全策略拒绝了该受限操作。";
              }
            }
          } catch (err) {
            turn.pendingPermissions.delete(String(rpcId));
            if (turn.detachedForRestart || entry.detachedForRestart) return;
            approved = false;
            callbackError = errorMessage(err);
            turn.emit({
              type: "cli_log",
              stream: "stderr",
              line: boundText(`[acp-permission] 审批回调异常，已自动拒绝本次请求：${callbackError}`, MAX_LOG_LINE_BYTES),
            });
          }

          if (turn.detachedForRestart || entry.detachedForRestart) return;

          if (approved) {
            // Do not wipe pendingRejections from a sibling rejection in the same parallel batch;
            // only reset the identical-repeat breaker and clear rejectedWithoutFollowup when empty.
            if (turn.pendingRejections.length === 0) {
              turn.rejectedWithoutFollowup = false;
            }
            turn.consecutiveSameRejection = undefined;
          } else {
            // Promote and clear stale pre-tool narration so a rejected action is never presented
            // as completed and never suppresses transparent rejection-answer handback.
            turn.promotePreToolNarration();
            turn.collectedText = "";
            turn.fallbackLastText = "";
            turn.rejectedWithoutFollowup = true;
            if (toolCallId) {
              turn.rejectedToolCallIds.add(toolCallId);
            }
            if (rejectedByUser) {
              turn.lastUserRejectedTitle = approvalTitle;
              const feedback: AcpRejectionFeedback = {
                kind: "user",
                title: approvalTitle,
                reason: rejectionNote || "用户拒绝了本次操作。",
                ...(rejectionNote ? { note: rejectionNote } : {}),
                ...(toolCallId ? { toolCallId } : {}),
                fingerprint: buildAcpRejectionFingerprint("user", approvalTitle, {
                  command,
                  toolName: effectiveToolName,
                  rawInput,
                }),
              };
              turn.lastRejection = feedback;
              turn.pendingRejections.push(feedback);
            } else if (splitNote && rejectedByPolicy) {
              turn.mixedQaRetry = { note: splitNote, toolCallId };
            } else if (rejectedByPolicy) {
              turn.lastPolicyRejectedTitle = approvalTitle;
              const reason = policyRejectionReason || "当前安全策略不允许执行该操作。";
              const feedback: AcpRejectionFeedback = {
                kind: "policy",
                title: approvalTitle,
                reason,
                ...(toolCallId ? { toolCallId } : {}),
                fingerprint: buildAcpRejectionFingerprint("policy", approvalTitle, {
                  command,
                  toolName: effectiveToolName,
                  rawInput,
                }),
              };
              turn.lastRejection = feedback;
              turn.pendingRejections.push(feedback);
            } else if (callbackError) {
              turn.permissionCallbackError = callbackError;
            }
          }

          this.sendAcpPermissionOutcome(entry, rpcId, {
            approved,
            sessionAllow,
            detachedDecision,
            aborted: turn.request.signal.aborted,
            actionKind: classified.actionKind,
            hasRmCommand,
            options: (splitNote || headlessChromiumGuardNote) ? options.filter(option => option.kind !== "reject_always") : options,
          });
        })();
        return;
      }
      if (turn.acceptingPromptUpdates) {
        turn.emit({ type: "cli_log", stream: "stdout", line: boundText(line, MAX_LOG_LINE_BYTES) });
      }
    };

    const onError = (err?: unknown) => {
      if (entry.detachedForRestart) return;
      entry.alive = false;
      try { entry.sandboxCleanup?.(); } catch { /* ignore */ }
      entry.sandboxCleanup = undefined;
      const detail = err instanceof Error && err.message ? err.message : (typeof err === "string" && err.trim() ? err.trim() : "");
      if (entry.activeTurn && entry.pending.size > 0) {
        entry.activeTurn.emit({
          type: "cli_log",
          stream: "stderr",
          line: boundText(`[acp-error] ACP 进程启动失败${detail ? `：${detail}` : "。"}`, MAX_LOG_LINE_BYTES),
        });
      }
      for (const waiter of entry.pending.values()) waiter.reject(new Error(detail ? `ACP 进程启动失败：${detail}` : "ACP 进程启动失败。"));
      entry.pending.clear();
      this.liveEntries.delete(entry);
      this.removeFromPool(entry);
    };

    const onExit = (code?: number | null, signal?: NodeJS.Signals | null) => {
      if (entry.detachedForRestart) return;
      entry.alive = false;
      try { entry.sandboxCleanup?.(); } catch { /* ignore */ }
      entry.sandboxCleanup = undefined;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      const suffix = typeof code === "number"
        ? `（退出码 ${code}）`
        : signal
          ? `（信号 ${signal}）`
          : "";
      const exitMessage = `ACP 进程提前退出${suffix}。`;
      if (entry.activeTurn && entry.pending.size > 0) {
        entry.activeTurn.emit({
          type: "cli_log",
          stream: "stderr",
          line: `[acp-exit] ${exitMessage}`,
        });
      }
      for (const waiter of entry.pending.values()) waiter.reject(new Error(exitMessage));
      entry.pending.clear();
      this.liveEntries.delete(entry);
      this.removeFromPool(entry);
    };

    if (entry.brokerHandle) {
      entry.brokerHandle.setListeners({
        onStdoutLine,
        onStderrLine,
        onError: (err) => onError(err),
        onExit: (code, signal) => onExit(code, signal),
      });
    } else if (entry.child && entry.stdoutLines && entry.stderrLines) {
      entry.stderrLines.on("line", onStderrLine);
      entry.stdoutLines.on("line", onStdoutLine);
      entry.child.once("error", onError);
      entry.child.once("exit", onExit);
    }
  }

  private async acquireOrSpawn(
    key: string,
    providerId: string,
    executable: string,
    launchArgs: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    brokerClient?: RuntimeBrokerClient,
    runId?: string,
    quickMode?: boolean,
    osSandboxOptions?: MacOsSeatbeltProfileOptions & { enabled?: boolean },
    preferredSessionId?: string,
    forceFresh?: boolean,
    crushDataDir?: string,
    signal?: AbortSignal,
  ): Promise<AcpPooledProcess> {
    if (!forceFresh) {
      const bucket = this.pool.get(key) ?? [];
      const usable = bucket.filter((candidate) => (
        candidate.alive
        && !candidate.busy
        && !candidate.detachedForRestart
        && (candidate.brokerHandle ? candidate.brokerHandle.isAlive() : Boolean(candidate.child && !candidate.child.killed))
      ));
      const existing = usable.length > 0
        ? (
          (preferredSessionId ? usable.find((c) => c.knownSessions.has(preferredSessionId)) : undefined)
          ?? usable.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))[0]
        )
        : undefined;
      if (existing) {
        if (existing.idleTimer) {
          clearTimeout(existing.idleTimer);
          existing.idleTimer = undefined;
        }
        existing.busy = true;
        existing.lastUsedAt = Date.now();
        return existing;
      }
    }

    const sandboxWrapped = osSandboxOptions?.enabled
      ? wrapCommandWithOsSandbox(executable, launchArgs, osSandboxOptions)
      : { command: executable, args: launchArgs, active: false, engine: "none" as const, cleanup: () => {} };

    const codeBuddyLease: CodeBuddyColdStartLease | undefined = isCodeBuddyExecutableOrProvider(providerId, executable)
      ? await acquireCodeBuddyColdStartGate(env, { signal })
      : undefined;
    if (signal?.aborted) {
      codeBuddyLease?.release({ immediate: true });
      sandboxWrapped.cleanup();
      throw new Error("运行已停止。");
    }

    let brokerHandle: BrokerProcessHandle | undefined;
    if (brokerClient?.isConnected() && !quickMode) {
      try {
        brokerHandle = await brokerClient.spawnProcess({
          executable: sandboxWrapped.command,
          args: sandboxWrapped.args,
          cwd,
          env,
          runId,
        });
      } catch {
        brokerHandle = undefined;
      }
    }

    let entry: AcpPooledProcess;
    if (brokerHandle) {
      entry = {
        key,
        providerId,
        brokerHandle,
        pending: new Map(),
        nextRpcId: 1,
        initialized: false,
        supportsSessionResume: false,
        supportsHttpMcp: false,
        knownSessions: new Set(),
        sessionMcpTokens: new Map(),
        sessionAllowedKeys: new Map(),
        busy: true,
        alive: true,
        ...(crushDataDir ? { crushDataDir } : {}),
        ...(sandboxWrapped.active ? { sandboxCleanup: sandboxWrapped.cleanup } : {}),
      };
    } else {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawnRuntime(sandboxWrapped.command, sandboxWrapped.args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
      } catch (err) {
        codeBuddyLease?.release({ immediate: true });
        sandboxWrapped.cleanup();
        throw err;
      }
      child.once("exit", () => codeBuddyLease?.release({ immediate: true }));
      child.once("error", () => codeBuddyLease?.release({ immediate: true }));
      const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      entry = {
        key,
        providerId,
        child,
        stdoutLines,
        stderrLines,
        pending: new Map(),
        nextRpcId: 1,
        initialized: false,
        supportsSessionResume: false,
        supportsHttpMcp: false,
        knownSessions: new Set(),
        sessionMcpTokens: new Map(),
        sessionAllowedKeys: new Map(),
        busy: true,
        alive: true,
        ...(crushDataDir ? { crushDataDir } : {}),
        ...(sandboxWrapped.active ? { sandboxCleanup: sandboxWrapped.cleanup } : {}),
      };
    }
    codeBuddyLease?.markSpawned();

    entry.lastUsedAt = Date.now();
    this.liveEntries.add(entry);
    this.wireEntryTransport(entry);
    this.addToPool(entry);
    return entry;
  }

  async reattach(
    state: BrokerAdapterAttachState,
    request: RuntimeLaunchRequest,
    emit: (event: RuntimeEvent) => void,
  ): Promise<void> {
    await this.runWithOptionalReattach(request, emit, state);
  }

  async run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void> {
    await this.runWithOptionalReattach(request, emit);
  }

  private async runWithOptionalReattach(
    request: RuntimeLaunchRequest,
    emit: (event: RuntimeEvent) => void,
    reattachState?: BrokerAdapterAttachState,
  ): Promise<void> {
    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
      return;
    }
    const resumeSid = (reattachState?.externalSessionId ?? request.resumeSessionId)?.trim();
    const sessionLockKey = resumeSid ? `${request.provider.id}:${resumeSid}` : "";
    let releaseSessionLock: (() => void) | undefined;
    if (sessionLockKey) {
      let waited = false;
      while (this.sessionLocks.has(sessionLockKey)) {
        if (!waited) {
          waited = true;
          emit({
            type: "cli_log",
            stream: "stderr",
            line: "[acp] 同一会话已有活跃执行，正在排队等待前序步骤释放会话…",
          });
        }
        const prev = this.sessionLocks.get(sessionLockKey)!;
        const aborted = await new Promise<boolean>((resolve) => {
          if (request.signal.aborted) {
            resolve(true);
            return;
          }
          const onWaitAbort = () => resolve(true);
          request.signal.addEventListener("abort", onWaitAbort, { once: true });
          void prev.finally(() => {
            request.signal.removeEventListener("abort", onWaitAbort);
            resolve(false);
          });
        });
        if (aborted || request.signal.aborted) {
          emit({ type: "failed", error: "运行已停止。" });
          return;
        }
      }
      let resolveLock!: () => void;
      const lockPromise = new Promise<void>((resolve) => { resolveLock = resolve; });
      this.sessionLocks.set(sessionLockKey, lockPromise);
      releaseSessionLock = () => {
        if (this.sessionLocks.get(sessionLockKey) === lockPromise) {
          this.sessionLocks.delete(sessionLockKey);
        }
        resolveLock();
      };
    }

    try {
      const outcome = await this.runUnlocked(request, emit, reattachState, {
        allowColdStartRetry: !reattachState,
      });
      if (outcome === "retry_cold_start" && !request.signal.aborted) {
        await this.runUnlocked(request, emit, undefined, {
          allowColdStartRetry: false,
          forceFreshProcess: true,
        });
      }
    } finally {
      releaseSessionLock?.();
    }
  }

  private async runUnlocked(
    request: RuntimeLaunchRequest,
    forward: (event: RuntimeEvent) => void,
    reattachState?: BrokerAdapterAttachState,
    options?: { allowColdStartRetry?: boolean; forceFreshProcess?: boolean },
  ): Promise<"done" | "retry_cold_start"> {
    let completedUsage: RuntimeContextUsage | undefined;
    const deliver = (event: RuntimeEvent) => {
      if (event.type === "completed" && completedUsage) {
        try { request.onContextUsage?.(completedUsage); } catch { /* Optional telemetry. */ }
      }
      forward(event);
    };
    // An apparent completion may still be an AGY credit or executor-init failure.
    const emit = request.provider.preset === "agy" ? withAgyPseudoSuccessCheck(deliver) : deliver;
    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
      return "done";
    }
    const cfg: AcpLocalConfig = {
      ...(request.provider.config as AcpLocalConfig),
      ...((request.agent.runtimeOverride ?? {}) as AcpLocalConfig),
    };
    const extraMcpList = (request.mcpServers ?? request.agent.mcpPolicy?.servers ?? []).filter((s) => s.enabled !== false);

    let entry: AcpPooledProcess;
    let replayedEvents: RuntimeBrokerEvent[] = [];

    if (reattachState) {
      if (!request.brokerClient?.isConnected()) {
        emit({ type: "failed", error: "Runtime Broker 未连接，无法重新接管 ACP 进程。", recoverable: true });
        return "done";
      }
      const attached = await request.brokerClient.attachProcess(
        reattachState.brokerProcId,
        reattachState.lastSeq,
        {},
      );
      replayedEvents = attached.replayedEvents;
      const reattachKey = `reattach:${reattachState.brokerProcId}`;
      entry = {
        key: reattachKey,
        brokerHandle: attached.handle,
        pending: new Map(),
        nextRpcId: reattachState.nextRpcId ?? 10,
        initialized: true,
        supportsSessionResume: Boolean(reattachState.supportsSessionResume),
        supportsHttpMcp: Boolean(reattachState.supportsHttpMcp),
        knownSessions: new Set(reattachState.externalSessionId ? [reattachState.externalSessionId] : []),
        sessionMcpTokens: new Map(
          reattachState.externalSessionId && request.mcpEndpoint?.token
            ? [[reattachState.externalSessionId, request.mcpEndpoint.token]]
            : [],
        ),
        sessionAllowedKeys: new Map(
          reattachState.sessionAllowedKeys?.length
            ? [[reattachState.externalSessionId || "__default__", new Set(reattachState.sessionAllowedKeys)]]
            : [],
        ),
        busy: true,
        alive: true,
      };
      this.liveEntries.add(entry);
      this.wireEntryTransport(entry);
    } else {
      const rawCommand = request.provider.command?.trim();
      if (!rawCommand) throw new Error("ACP 执行器未配置命令。");
      const executable = resolveExecutable(rawCommand, extraPathsForCommand(rawCommand, request.provider.preset));
      if (!executable) throw new Error(`找不到 ACP 可执行文件：${rawCommand}`);

      const acpOutputDir = request.outputsDir?.trim() || join(request.taskDir, "outputs");
      const acpStableWritableDir = request.stableWritableDir?.trim() || undefined;
      const effectiveSafetyMode: ExecutionSafetyMode = request.executionSafetyMode ?? request.agent.executionSafetyMode ?? "workspace_write";
      const matchedAcpPreset = resolveAcpPresetKey(request.provider);
      let crushDataDir: string | undefined;
      if (matchedAcpPreset === "crush") {
        // Crush holds an exclusive PID lock per `-D <data-dir>` process. Scope the durable
        // data dir by provider/agent/safetyMode/cwd/model so different modes or agents never
        // collide on the lock, and fall back to a per-run dir if another live Crush process
        // currently holds the lock (e.g. concurrent runs or cold-start retry).
        const scopeHash = createHash("sha256")
          .update(JSON.stringify([request.provider.id, request.agent.id, effectiveSafetyMode, request.cwd, cfg.model ?? ""]))
          .digest("hex")
          .slice(0, 12);
        const preferredDir = acpStableWritableDir
          ? join(acpStableWritableDir, `crush-data-${scopeHash}`)
          : join(request.taskDir, "crush-data");
        const heldByBusyOrForced = [...this.liveEntries].some(
          (live) => live.alive && live.crushDataDir === preferredDir && (live.busy || options?.forceFreshProcess),
        );
        crushDataDir = heldByBusyOrForced ? join(request.taskDir, "crush-data") : preferredDir;
        mkdirSync(crushDataDir, { recursive: true, mode: 0o700 });
      }
      const launchArgs = resolveAcpLaunchArgs(request.provider, cfg, {
        ...(crushDataDir ? { crushDataDir } : {}),
      });
      const mcpFingerprint = JSON.stringify({
        hasKeyline: Boolean(request.mcpEndpoint),
        keylineUrl: request.mcpEndpoint?.url ?? "",
        extra: extraMcpList.map((s) => ({ id: s.id, transport: s.transport, command: s.command, url: s.url })),
      });
      const hostProfile = resolveRuntimeHostProfile(request.provider);
      // Avoid double-nesting macOS Seatbelt when a CLI/ACP launch already enables its own `--sandbox`
      // (e.g. `agy acp --stdio --sandbox` in readonly mode).
      const childHasNativeSandbox = hasNativeSandboxLaunchFlag(launchArgs);
      const useHostOsSandbox = Boolean(
        hostProfile.needsHostOsSandbox
        && !childHasNativeSandbox
        && request.osSandbox?.enabled
        && request.osSandbox.applyToCliRuntimes
        && isMacOsSandboxAvailable(),
      );
      const acpWorktreeGitCommonDir = effectiveSafetyMode !== "readonly" ? linkedWorktreeMetadata(request.cwd) : undefined;
      const acpRuntimeStateDirs = resolveRuntimeSandboxStateDirs({
        ...(cfg.env ?? {}),
        ...(request.extraEnv ?? {}),
      });
      const acpSandboxOptions: (MacOsSeatbeltProfileOptions & { enabled?: boolean }) | undefined = useHostOsSandbox
        ? {
            enabled: true,
            safetyMode: effectiveSafetyMode,
            protectSensitivePaths: request.osSandbox!.protectSensitivePaths,
            allowHostKeychain: true,
            allowPseudoTty: true,
            allowedWriteDirs: [
              ...(effectiveSafetyMode === "readonly" || request.privateChatTaskRouting
                ? []
                : [
                    request.cwd,
                    request.taskDir,
                    acpOutputDir,
                    ...(acpStableWritableDir ? [acpStableWritableDir] : []),
                    ...(request.orgSharedDir ? [request.orgSharedDir] : []),
                    ...(acpWorktreeGitCommonDir ? [acpWorktreeGitCommonDir] : []),
                    ...(request.extraWritableDirs ?? []),
                    ...(request.osSandbox?.extraAllowedWritePaths ?? []),
                  ]),
              ...(crushDataDir ? [crushDataDir] : []),
              ...acpRuntimeStateDirs,
            ],
            deniedPaths: request.osSandbox!.extraDeniedPaths,
            networkPolicy: "allow",
          }
        : undefined;
      const osSandboxFingerprint = useHostOsSandbox
        ? {
            active: true,
            allowHostKeychain: true,
            allowPseudoTty: true,
            protectSensitivePaths: request.osSandbox!.protectSensitivePaths,
            extraAllowedWritePaths: [...(request.osSandbox!.extraAllowedWritePaths ?? [])].sort(),
            extraDeniedPaths: [...(request.osSandbox!.extraDeniedPaths ?? [])].sort(),
            extraWritableDirs: [...(request.extraWritableDirs ?? [])].sort(),
            writableScope: acpStableWritableDir ?? request.taskDir,
          }
        : { active: false };
      const poolKey = JSON.stringify([
        request.provider.id,
        executable,
        launchArgs,
        request.cwd,
        effectiveSafetyMode,
        osSandboxFingerprint,
        mcpFingerprint,
        cfg.env ?? {},
        request.extraEnv ?? {},
      ]);

      if (crushDataDir) {
        const conflictingIdle = [...this.liveEntries].filter(
          (live) => live.alive && !live.busy && live.crushDataDir === crushDataDir && live.key !== poolKey,
        );
        if (conflictingIdle.length > 0) {
          await Promise.all(conflictingIdle.map((live) => new Promise<void>((resolve) => {
            const child = live.child;
            const timer = setTimeout(resolve, 600);
            child?.once("exit", () => { clearTimeout(timer); resolve(); });
            this.destroyEntry(live);
            if (!child) { clearTimeout(timer); resolve(); }
          })));
        }
      }

      entry = await this.acquireOrSpawn(
        poolKey,
        request.provider.id,
        executable,
        launchArgs,
        request.cwd,
        extendedEnv({
          ...(cfg.env ?? {}),
          ...(request.extraEnv ?? {}),
          KEYLINE_RUN_ID: request.runId,
          KEYLINE_CHANNEL_ID: request.channelId,
          KEYLINE_AGENT_ID: request.agent.id,
          KEYLINE_TASK_DIR: request.taskDir,
          KEYLINE_OUTPUT_DIR: acpOutputDir,
          ...(request.mcpEndpoint ? {
            KEYLINE_MCP_URL: request.mcpEndpoint.url,
            KEYLINE_MCP_TOKEN: request.mcpEndpoint.token,
          } : {}),
        }),
        request.brokerClient,
        request.runId,
        request.quickMode,
        acpSandboxOptions,
        request.resumeSessionId?.trim(),
        options?.forceFreshProcess,
        crushDataDir,
        request.signal,
      );
    }

    let activeSessionId = reattachState?.externalSessionId ?? "";
    let timedOut = false;
    let timeoutReason: RuntimeTimeoutReason | null = null;
    let shouldEvict = Boolean(reattachState);
    let activePromptRpcId = reattachState?.promptRpcId ?? 0;
    let setModelRejectedUnknownId = false;
    let sessionReportedEmptyModels = false;

    const onAbort = () => {
      if (entry.detachedForRestart) return;
      shouldEvict = true;
      if (activeSessionId) {
        this.sendFrame(entry, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: activeSessionId } });
      }
      this.destroyEntry(entry);
    };

    const pauseableTimeout = new PauseableTimeout(
      request.timeoutMs,
      (reason) => {
        timedOut = true;
        timeoutReason = reason;
        onAbort();
      },
      {
        ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
        ...(request.timeoutMinFloorMs ? { minTimeoutMs: request.timeoutMinFloorMs } : {}),
      },
    );
    request.onTimeoutControlReady?.({
      pause: () => pauseableTimeout.pause(),
      resume: () => pauseableTimeout.resume(),
      touch: () => pauseableTimeout.touch(),
    });

    const turn: AcpActiveTurn = {
      emit,
      request,
      collectedText: reattachState?.collectedText ?? "",
      fallbackLastText: reattachState?.fallbackLastText ?? "",
      thoughtBuffer: reattachState?.thoughtBuffer ?? "",
      acceptingPromptUpdates: Boolean(reattachState),
      promptPending: () => entry.pending.has(activePromptRpcId),
      detachedForRestart: false,
      seenToolCallIds: new Set(reattachState?.seenToolCallIds ?? reattachState?.openToolCallIds ?? []),
      openToolCallIds: new Set(reattachState?.openToolCallIds ?? []),
      toolNamesById: new Map(Object.entries(reattachState?.toolNamesById ?? {})),
      toolCallMetaById: new Map(),
      rejectedToolCallIds: new Set(reattachState?.rejectedToolCallIds ?? []),
      rejectedWithoutFollowup: false,
      pendingPermissions: new Map(),
      pendingRejections: [],
      flushThought: () => {
        const clean = turn.thoughtBuffer.trim();
        turn.thoughtBuffer = "";
        if (clean) emit({ type: "thinking", detail: boundText(clean, 1_600) });
      },
      promotePreToolNarration: () => {
        const preText = turn.collectedText.trim();
        if (!preText) return;
        turn.fallbackLastText = preText;
        turn.collectedText = "";
        emit({ type: "thinking", detail: boundText(preText, 1_600) });
      },
      pauseTimeout: () => pauseableTimeout.pause(),
      resumeTimeout: () => pauseableTimeout.resume(),
      touchTimeout: () => pauseableTimeout.touch(),
      sessionId: () => activeSessionId,
    };
    entry.activeTurn = turn;

    const registerBrokerDetach = () => {
      if (!entry.brokerHandle) return;
      request.onBrokerDetachReady?.((): BrokerAdapterAttachState | null => {
        if (!entry.brokerHandle || !entry.brokerHandle.isAlive() || !activePromptRpcId) return null;
        entry.detachedForRestart = true;
        turn.detachedForRestart = true;
        const lastSeq = entry.brokerHandle.detachForRestart();
        this.removeFromPool(entry);
        const promptWaiter = entry.pending.get(activePromptRpcId);
        if (promptWaiter) {
          entry.pending.delete(activePromptRpcId);
          promptWaiter.resolve({ __detachedForRestart: true });
        }
        const sessAllowed = entry.sessionAllowedKeys.get(activeSessionId || "__default__");
        return {
          protocol: "acp",
          brokerProcId: entry.brokerHandle.procId,
          lastSeq,
          ...(activeSessionId ? { externalSessionId: activeSessionId } : {}),
          promptRpcId: activePromptRpcId,
          nextRpcId: entry.nextRpcId,
          supportsSessionResume: entry.supportsSessionResume,
          supportsHttpMcp: entry.supportsHttpMcp,
          collectedText: turn.collectedText,
          fallbackLastText: turn.fallbackLastText,
          thoughtBuffer: turn.thoughtBuffer,
          seenToolCallIds: [...turn.seenToolCallIds],
          openToolCallIds: [...turn.openToolCallIds],
          ...(turn.toolNamesById.size > 0 ? { toolNamesById: Object.fromEntries([...turn.toolNamesById.entries()].slice(-256)) } : {}),
          rejectedToolCallIds: [...turn.rejectedToolCallIds],
          ...(sessAllowed?.size ? { sessionAllowedKeys: [...sessAllowed] } : {}),
          ...(turn.pendingPermissions.size > 0 ? { pendingPermissions: [...turn.pendingPermissions.values()] } : {}),
        };
      });
    };

    const promptActiveSession = async (prompt: Record<string, unknown>[]) => {
      turn.contextUsage = undefined;
      turn.acceptingPromptUpdates = true;
      activePromptRpcId = entry.nextRpcId;
      registerBrokerDetach();
      try {
        request.signal.throwIfAborted();
        if (entry.detachedForRestart || turn.detachedForRestart) return { __detachedForRestart: true };
        return await this.rpc(entry, "session/prompt", { sessionId: activeSessionId, prompt }) as Record<string, unknown> | undefined;
      } finally {
        turn.acceptingPromptUpdates = false;
        activePromptRpcId = 0;
      }
    };

    if (request.signal.aborted) {
      onAbort();
    } else {
      request.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const acpSystemInstructions = composeSystemInstructions(request);
      const acpSystemDigest = digestSystemInstructions(acpSystemInstructions);
      let result: Record<string, unknown> | undefined;

      if (reattachState) {
        const promptPromise = new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
          if (!activePromptRpcId) {
            reject(new Error("缺少可接管的 ACP session/prompt RPC ID。"));
            return;
          }
          entry.pending.set(activePromptRpcId, {
            resolve: (v) => resolve(v as Record<string, unknown> | undefined),
            reject,
          });
        });

        registerBrokerDetach();

        // Re-bind any pending ACP permission approvals from before the restart.
        if (reattachState.pendingPermissions?.length && request.onReattachApprovalWaiter) {
          for (const binding of reattachState.pendingPermissions) {
            const permKey = String(binding.rpcId);
            turn.pendingPermissions.set(permKey, binding);
            turn.pauseTimeout();
            void (async () => {
              let detachedDecision = false;
              try {
                const decision = normalizePermissionDecision(
                  await request.onReattachApprovalWaiter!(binding.approvalId),
                );
                if (decision.detachedForRestart || turn.detachedForRestart || entry.detachedForRestart) {
                  detachedDecision = true;
                  return;
                }
                turn.pendingPermissions.delete(permKey);
                const approved = decision.status === "approved";
                const sessionAllow = isSessionApprovalChoice(decision);
                if (approved) {
                  if (turn.pendingRejections.length === 0) {
                    turn.rejectedWithoutFollowup = false;
                  }
                  turn.consecutiveSameRejection = undefined;
                  if (sessionAllow && binding.permGroupKey && binding.canSession !== false) {
                    const sk = activeSessionId || "__default__";
                    let set = entry.sessionAllowedKeys.get(sk);
                    if (!set) {
                      set = new Set();
                      entry.sessionAllowedKeys.set(sk, set);
                    }
                    set.add(binding.permGroupKey);
                  }
                } else {
                  turn.promotePreToolNarration();
                  turn.collectedText = "";
                  turn.fallbackLastText = "";
                  turn.rejectedWithoutFollowup = true;
                  if (binding.toolCallId) turn.rejectedToolCallIds.add(binding.toolCallId);
                  if (!decision.detached && !request.signal.aborted) {
                    const note = decision.note?.trim() || undefined;
                    turn.lastUserRejectedTitle = binding.approvalTitle;
                    const feedback: AcpRejectionFeedback = {
                      kind: "user",
                      title: binding.approvalTitle,
                      reason: note || "用户拒绝了本次操作。",
                      ...(note ? { note } : {}),
                      ...(binding.toolCallId ? { toolCallId: binding.toolCallId } : {}),
                      fingerprint: buildAcpRejectionFingerprint("user", binding.approvalTitle),
                    };
                    turn.lastRejection = feedback;
                    turn.pendingRejections.push(feedback);
                  }
                }
                this.sendAcpPermissionOutcome(entry, binding.rpcId, {
                  approved,
                  sessionAllow,
                  detachedDecision: Boolean(decision.detached),
                  aborted: request.signal.aborted,
                  actionKind: binding.actionKind,
                  hasRmCommand: Boolean(binding.hasRmCommand),
                  options: binding.options ?? [],
                });
              } catch {
                turn.pendingPermissions.delete(permKey);
              } finally {
                if (!detachedDecision && !turn.detachedForRestart && !entry.detachedForRestart) {
                  turn.resumeTimeout();
                }
              }
            })();
          }
        }

        // Replay buffered events emitted during the restart gap (may already resolve promptPromise!).
        for (const ev of replayedEvents) {
          entry.brokerHandle!.dispatchEvent(ev);
        }

        try {
          result = await promptPromise;
        } finally {
          turn.acceptingPromptUpdates = false;
        }
      } else {
        if (!entry.initialized) {
          const initResult = await this.rpc(entry, "initialize", {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: "keyline", version: "0.5.1" },
          }) as Record<string, unknown> | undefined;
          const agentCaps = (initResult?.agentCapabilities ?? initResult?.agent_capabilities) as Record<string, unknown> | undefined;
          const sessionCaps = (agentCaps?.sessionCapabilities ?? agentCaps?.session_capabilities) as Record<string, unknown> | undefined;
          const mcpCaps = (agentCaps?.mcpCapabilities ?? agentCaps?.mcp_capabilities) as Record<string, unknown> | undefined;
          entry.supportsSessionResume = Boolean(sessionCaps && typeof sessionCaps === "object" && "resume" in sessionCaps);
          entry.supportsHttpMcp = Boolean(mcpCaps && typeof mcpCaps === "object" && mcpCaps.http === true);
          entry.initialized = true;
        }

        const mcpServers: Record<string, unknown>[] = [];
        if (request.mcpEndpoint) {
          if (entry.supportsHttpMcp) {
            mcpServers.push({
              type: "http",
              name: "keyline",
              url: request.mcpEndpoint.url,
              headers: [
                { name: "Authorization", value: `Bearer ${request.mcpEndpoint.token}` },
              ],
            });
          } else {
            mcpServers.push({
              name: "keyline",
              command: request.mcpEndpoint.stdioBridgeCommand,
              args: request.mcpEndpoint.stdioBridgeArgs,
              env: [
                { name: "KEYLINE_MCP_URL", value: request.mcpEndpoint.url },
                { name: "KEYLINE_MCP_TOKEN", value: request.mcpEndpoint.token },
                { name: "KEYLINE_MCP_TIMEOUT_MS", value: String(((request.mcpEndpoint.toolTimeoutSeconds ?? 900) + 60) * 1000) },
              ],
            });
          }
        }
        for (const server of extraMcpList) {
          if (!server.id || server.id === "keyline") continue;
          if (server.transport === "http" && server.url) {
            mcpServers.push({
              type: "http",
              name: server.id,
              url: server.url,
              headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
            });
          } else if (server.transport === "stdio" && server.command) {
            mcpServers.push({
              name: server.id,
              command: server.command,
              args: server.args ?? [],
              env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
            });
          }
        }

        const currentMcpToken = request.mcpEndpoint?.token ?? "";
        const alreadyKnown = Boolean(request.resumeSessionId && entry.knownSessions.has(request.resumeSessionId));
        const mcpTokenUnchanged = !alreadyKnown
          || !currentMcpToken
          || entry.sessionMcpTokens.get(request.resumeSessionId!) === currentMcpToken;

        let resumedSession = false;
        // A warm worker can retain the session after an unsuccessful MCP reload.
        // Keep that fallback's full instructions even when its ID is unchanged.
        let confirmedSessionId: string | undefined;
        const inspectSessionModels = (res: unknown) => {
          const modelsObj = (res as { models?: { availableModels?: unknown } } | undefined)?.models;
          if (Array.isArray(modelsObj?.availableModels) && modelsObj.availableModels.length === 0) {
            sessionReportedEmptyModels = true;
          }
        };
        if (alreadyKnown && mcpTokenUnchanged) {
          activeSessionId = request.resumeSessionId!;
          confirmedSessionId = activeSessionId;
          resumedSession = true;
        } else if (request.resumeSessionId) {
          if (entry.supportsSessionResume) {
            try {
              const resumed = await this.rpc(entry, "session/resume", {
                sessionId: request.resumeSessionId,
                cwd: request.cwd,
                mcpServers,
              }) as { sessionId?: string } | undefined;
              inspectSessionModels(resumed);
              activeSessionId = String(resumed?.sessionId || request.resumeSessionId);
              confirmedSessionId = resumed?.sessionId ?? request.resumeSessionId;
              resumedSession = true;
            } catch {
              // Fall through to `session/load` below.
            }
          }
          if (!resumedSession) {
            try {
              const loaded = await this.rpc(entry, "session/load", {
                sessionId: request.resumeSessionId, cwd: request.cwd, mcpServers,
              }) as { sessionId?: string } | undefined;
              inspectSessionModels(loaded);
              confirmedSessionId = loaded?.sessionId ?? request.resumeSessionId;
              activeSessionId = request.resumeSessionId;
              resumedSession = true;
            } catch {
              if (alreadyKnown) {
                activeSessionId = request.resumeSessionId;
                resumedSession = true;
              } else {
                const created = await this.rpc(entry, "session/new", { cwd: request.cwd, mcpServers }) as { sessionId?: string };
                inspectSessionModels(created);
                activeSessionId = String(created?.sessionId ?? "");
              }
            }
          }
        } else {
          const created = await this.rpc(entry, "session/new", { cwd: request.cwd, mcpServers }) as { sessionId?: string };
          inspectSessionModels(created);
          activeSessionId = String(created?.sessionId ?? "");
        }
        if (!activeSessionId) throw new Error("ACP Agent 未返回有效的 sessionId。");
        entry.knownSessions.add(activeSessionId);
        if (currentMcpToken) {
          entry.sessionMcpTokens.set(activeSessionId, currentMcpToken);
        }

        // Gemini and Crush ACP can finish session/new (or session/resume) before their MCP
        // client finishes tools/list. Wait once for this grant before sending the prompt.
        const matchedAcpPresetForSession = resolveAcpPresetKey(request.provider);
        if (
          (request.provider.preset === "gemini" || matchedAcpPresetForSession === "crush")
          && request.mcpEndpoint?.waitForCatalog
          && !await request.mcpEndpoint.waitForCatalog(request.signal)
        ) {
          const engineName = matchedAcpPresetForSession === "crush" ? "Crush" : "Gemini";
          throw new Error(request.signal.aborted ? "运行已停止。" : `${engineName} 未完成 Keyline 工具加载，未提交本轮请求。请检查 MCP 连接后重试。`);
        }
        const acpModelOverride = typeof cfg.model === "string" ? cfg.model.trim() : "";
        let appliedModel: string | undefined;
        if (acpModelOverride) {
          if (matchedAcpPresetForSession === "qoder") {
            // Qoder ACP's `session/set_model` persists `model.name` into ~/.qoder/settings.json.
            // The model is already bound per-process via `--model` launch args in `resolveAcpLaunchArgs`.
            appliedModel = acpModelOverride;
          } else {
            try {
              const selected = await this.rpc(entry, "session/set_model", {
                sessionId: activeSessionId, modelId: acpModelOverride,
              }) as { currentModelId?: string; modelId?: string; success?: boolean } | undefined;
              // An empty successful response acknowledges the requested model.
              if (selected && typeof selected === "object" && selected.success !== false) {
                appliedModel = selected.currentModelId?.trim() || selected.modelId?.trim() || acpModelOverride;
              }
            } catch (error) {
              const errMsg = errorMessage(error);
              if (/method not found|-32601/i.test(errMsg)) {
                try {
                  const cfgRes = await this.rpc(entry, "session/set_config_option", {
                    sessionId: activeSessionId, configId: "model", value: acpModelOverride,
                  }) as { configOptions?: Array<{ id?: string; currentValue?: string }> } | undefined;
                  const modelOpt = cfgRes?.configOptions?.find((opt) => opt?.id === "model");
                  appliedModel = modelOpt?.currentValue?.trim() || acpModelOverride;
                } catch (cfgError) {
                  if (/\bunknown model(?:\s+(?:id|key))?\b|\bmodel not found\b/i.test(errorMessage(cfgError))) {
                    setModelRejectedUnknownId = true;
                  }
                }
              } else if (/\bunknown model(?:\s+(?:id|key))?\b|\bmodel not found\b/i.test(errMsg)) {
                setModelRejectedUnknownId = true;
                if (request.provider.preset === "agy" && sessionReportedEmptyModels) {
                  shouldEvict = true;
                }
              }
              // Some ACP servers configure the model through their local settings.
            }
          }
        }
        emit({ type: "session_bound", externalSessionId: activeSessionId, ...(appliedModel ? { model: appliedModel } : {}) });
        if (request.resumeSessionId) {
          emit({
            type: "session_resume_status",
            resumed: resumedSession,
            requestedSessionId: request.resumeSessionId,
            activeSessionId,
          });
        }

        const acpSysDecision = shouldSendSystemContextOnTurn(
          request.provider.id,
          resumedSession ? activeSessionId : undefined,
          acpSystemDigest,
        );
        const effectiveAcpRequest = !resumedSession ? withResumeFallback(request)
          : confirmedSessionId && confirmedSessionId === request.resumeSessionId && request.resumedPrompt?.trim()
            ? { ...request, prompt: request.resumedPrompt }
            : request;
        const promptBlocks: Record<string, unknown>[] = [
          {
            type: "text",
            text: composeTurnPrompt(effectiveAcpRequest, {
              includeSystemContext: acpSysDecision.include,
              systemContextUpdateNotice: acpSysDecision.isUpdate,
            }),
          },
        ];
        if (request.inlineImages?.length) {
          for (const img of request.inlineImages) {
            promptBlocks.push({
              type: "image",
              data: img.base64,
              mimeType: img.mimeType,
            });
          }
        }
        result = await promptActiveSession(promptBlocks);
      }

      const closeOrphanedToolsOnPromptEnd = (includeNonRejected = false) => {
        for (const rejectedId of turn.rejectedToolCallIds) {
          if (turn.openToolCallIds.has(rejectedId)) {
            turn.openToolCallIds.delete(rejectedId);
            emit({
              type: "tool_end",
              id: rejectedId,
              status: "failed",
              error: "操作已被拒绝",
            });
          }
        }
        if (includeNonRejected) {
          for (const openId of [...turn.openToolCallIds]) {
            turn.openToolCallIds.delete(openId);
            // Allow a late real completion update in a subsequent prompt window if this
            // non-rejected tool actually finishes after the cancelled prompt.
            turn.seenToolCallIds.delete(openId);
            emit({
              type: "tool_end",
              id: openId,
              status: "failed",
              error: "前序调用因本轮中断而未完成",
            });
          }
        }
      };

      // ACP's permission outcome only returns the selected option. Older
      // agents may end the prompt without seeing why this command was refused.
      // Give the same authorized turn one chance to split its remaining work.
      const retry = turn.mixedQaRetry;
      if (retry && ["cancelled", "canceled", "end_turn"].includes(acpPromptStopReason(result))
        && !reattachState && entry.alive && entry.activeTurn === turn
        && !request.signal.aborted && !timedOut && !entry.detachedForRestart && !turn.detachedForRestart
        && !turn.lastUserRejectedTitle && !turn.permissionDetached && turn.pendingPermissions.size === 0
        && [...turn.openToolCallIds].every(id => turn.rejectedToolCallIds.has(id))) {
        const text = [
          retry.note,
          "沿用当前会话里已完成的工作，只继续原任务中尚未完成的操作。保持步骤的原有顺序和依赖。",
          "如果必须先删除，先提交单独的删除请求，等待批准后再继续。已经完成的操作无需重做。",
        ].join("\n");
        closeOrphanedToolsOnPromptEnd(false);
        turn.collectedText = "";
        turn.fallbackLastText = "";
        try {
          const resumed = await promptActiveSession([{ type: "text", text }]);
          const previousUsage = extractAcpUsage(result);
          if (previousUsage && !entry.detachedForRestart && !turn.detachedForRestart) {
            emit({ type: "usage", usage: previousUsage });
          }
          result = resumed;
        } catch (error) {
          if (!turn.mixedQaRetry || request.signal.aborted || timedOut || entry.detachedForRestart || turn.detachedForRestart) throw error;
        }
      }

      // ACP's `session/request_permission` protocol has no denial-message / user-note field, and
      // upstream engines (such as AGY) abort `session/prompt` with `stopReason: "cancelled"` upon
      // rejection instead of delivering the refusal as a normal tool result. Transparently hand
      // every denial answer (including user notes & policy reasons) back to the same ACP session
      // so the agent can decide its next move—only breaking if the agent consecutively repeats the
      // exact same rejected call without changing approach.
      let rejectionContinuations = 0;
      while (rejectionContinuations < MAX_TOTAL_ACP_REJECTION_HANDBACKS) {
        const pendingBatch = turn.pendingRejections.length > 0 ? [...turn.pendingRejections] : [];
        const currentDirectReply = (typeof result?.text === "string" && result.text.trim())
          || turn.collectedText.trim()
          || "";
        const currentStopReason = acpPromptStopReason(result);
        if (
          pendingBatch.length === 0
          || currentDirectReply
          || turn.mixedQaRetry
          || currentStopReason === "max_tokens"
          || currentStopReason === "max_turn_requests"
          || !entry.alive
          || entry.activeTurn !== turn
          || !activeSessionId
          || request.signal.aborted
          || timedOut
          || entry.detachedForRestart
          || turn.detachedForRestart
          || turn.permissionDetached
          || turn.pendingPermissions.size > 0
        ) {
          break;
        }
        const batchFingerprint = pendingBatch.map((f) => f.fingerprint).sort().join("||");
        const nextSameCount = turn.consecutiveSameRejection?.fingerprint === batchFingerprint
          ? turn.consecutiveSameRejection.count + 1
          : 1;
        if (nextSameCount > MAX_CONSECUTIVE_IDENTICAL_ACP_REJECTIONS) {
          turn.rejectedWithoutFollowup = true;
          break;
        }
        turn.consecutiveSameRejection = { fingerprint: batchFingerprint, count: nextSameCount };
        rejectionContinuations += 1;
        const closeNonRejectedOrphans = currentStopReason === "cancelled" || currentStopReason === "canceled";
        closeOrphanedToolsOnPromptEnd(closeNonRejectedOrphans);
        turn.flushThought();
        turn.pendingRejections.length = 0;
        turn.rejectedWithoutFollowup = false;
        turn.collectedText = "";
        turn.fallbackLastText = "";
        const previousUsage = extractAcpUsage(result);
        const continuationText = buildAcpRejectionContinuationPrompt(pendingBatch, {
          quickMode: request.quickMode,
          repeatedSameCount: nextSameCount,
        });
        try {
          const resumed = await promptActiveSession([{ type: "text", text: continuationText }]);
          if (previousUsage && !entry.detachedForRestart && !turn.detachedForRestart) {
            emit({ type: "usage", usage: previousUsage });
          }
          result = resumed;
        } catch (error) {
          if (request.signal.aborted || timedOut || entry.detachedForRestart || turn.detachedForRestart) {
            throw error;
          }
          turn.rejectedWithoutFollowup = true;
          break;
        }
      }

      if (entry.detachedForRestart || turn.detachedForRestart || result?.__detachedForRestart === true) {
        return "done";
      }
      turn.flushThought();
      closeOrphanedToolsOnPromptEnd(false);

      const resultUsage = extractAcpUsage(result);
      if (resultUsage) emit({ type: "usage", usage: resultUsage });

      if (request.signal.aborted) {
        shouldEvict = true;
        emit({ type: "failed", error: "运行已停止。" });
        return "done";
      }
      if (timedOut) {
        shouldEvict = true;
        emit({
          type: "failed",
          error: formatRuntimeTimeoutError("ACP", timeoutReason, {
            timeoutMs: request.timeoutMs,
            idleTimeoutMs: request.idleTimeoutMs,
          }),
          recoverable: true,
        });
        return "done";
      }

      const stopReason = acpPromptStopReason(result);
      const directReplyText = (typeof result?.text === "string" && result.text.trim())
        || turn.collectedText.trim()
        || "";
      const agyPseudoFailure = request.provider.preset === "agy"
        ? classifyAgyPseudoSuccessReply(directReplyText)
        : null;
      if (agyPseudoFailure) {
        if (agyPseudoFailure.evictProcess || setModelRejectedUnknownId) {
          shouldEvict = true;
        }
        const canColdStartRetry = Boolean(
          options?.allowColdStartRetry
          && !reattachState
          && agyPseudoFailure.retryColdStart
          && turn.seenToolCallIds.size === 0
          && !turn.fallbackLastText.trim()
          && !request.signal.aborted
          && !timedOut,
        );
        if (canColdStartRetry) {
          deliver({
            type: "cli_log",
            stream: "stderr",
            line: `[acp] ${agyPseudoFailure.error} 正在销毁异常进程并重启新进程自动重试（1/1）…`,
          });
          return "retry_cold_start";
        }
        deliver({ type: "failed", error: agyPseudoFailure.error, recoverable: true });
        return "done";
      }

      if (turn.mixedQaRetry && !turn.lastUserRejectedTitle) {
        recordDeliveredSystemContext(request.provider.id, activeSessionId, acpSystemDigest);
        emit({ type: "completed", finalText: turn.mixedQaRetry.note });
        return "done";
      }

      const engineLabel = request.provider.name || "执行引擎";
      const formatRejectionFallback = (kind: "user" | "policy", title: string, reason?: string): string => {
        const safeTitle = boundText(title, 90);
        if (kind === "user") {
          return `已拒绝「${safeTitle}」，执行引擎未继续输出后续答复。如需调整方案，请直接告诉我。`;
        }
        return reason
          ? `当前安全策略已拒绝「${safeTitle}」（${reason}），且执行引擎未继续输出后续答复。`
          : `当前安全策略已拒绝「${safeTitle}」，且执行引擎未继续输出后续答复。`;
      };

      if (stopReason === "cancelled" || stopReason === "canceled") {
        if (directReplyText) {
          recordDeliveredSystemContext(request.provider.id, activeSessionId, acpSystemDigest);
          emit({ type: "completed", finalText: directReplyText });
          return "done";
        }
        if (turn.lastRejection) {
          recordDeliveredSystemContext(request.provider.id, activeSessionId, acpSystemDigest);
          emit({
            type: "completed",
            finalText: formatRejectionFallback(turn.lastRejection.kind, turn.lastRejection.title, turn.lastRejection.reason),
          });
          return "done";
        }
        if (turn.lastUserRejectedTitle) {
          recordDeliveredSystemContext(request.provider.id, activeSessionId, acpSystemDigest);
          emit({
            type: "completed",
            finalText: formatRejectionFallback("user", turn.lastUserRejectedTitle),
          });
          return "done";
        }
        if (turn.lastPolicyRejectedTitle) {
          recordDeliveredSystemContext(request.provider.id, activeSessionId, acpSystemDigest);
          emit({
            type: "completed",
            finalText: formatRejectionFallback("policy", turn.lastPolicyRejectedTitle),
          });
          return "done";
        }
        if (turn.permissionCallbackError) {
          emit({
            type: "failed",
            error: `审批处理失败，本次运行已中止：${turn.permissionCallbackError}`,
            recoverable: true,
          });
          return "done";
        }
        emit({ type: "failed", error: "运行已中断。", recoverable: true });
        return "done";
      }

      recordDeliveredSystemContext(request.provider.id, activeSessionId, acpSystemDigest);

      // Cancellation can deliver partial text as a completed reply above.
      if (stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "max_turn_requests") {
        completedUsage = turn.contextUsage;
      }
      if (directReplyText) {
        emit({ type: "completed", finalText: directReplyText });
        return "done";
      }
      if ((turn.rejectedWithoutFollowup || rejectionContinuations > 0) && turn.lastRejection) {
        emit({
          type: "completed",
          finalText: formatRejectionFallback(turn.lastRejection.kind, turn.lastRejection.title, turn.lastRejection.reason),
        });
        return "done";
      }
      if (turn.rejectedWithoutFollowup && turn.lastUserRejectedTitle) {
        emit({
          type: "completed",
          finalText: formatRejectionFallback("user", turn.lastUserRejectedTitle),
        });
        return "done";
      }
      if (turn.rejectedWithoutFollowup && turn.lastPolicyRejectedTitle) {
        emit({
          type: "completed",
          finalText: formatRejectionFallback("policy", turn.lastPolicyRejectedTitle),
        });
        return "done";
      }
      if (turn.rejectedWithoutFollowup && turn.permissionCallbackError) {
        emit({
          type: "failed",
          error: `审批处理失败，本次运行已中止：${turn.permissionCallbackError}`,
          recoverable: true,
        });
        return "done";
      }
      if (stopReason === "refusal") {
        emit({ type: "completed", finalText: "模型拒绝继续处理当前请求。" });
        return "done";
      }
      if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
        emit({
          type: "completed",
          finalText: turn.fallbackLastText.trim() || "达到单轮输出或步骤上限，当前执行已停止。",
        });
        return "done";
      }
      const finalText = turn.fallbackLastText.trim() || `${engineLabel} 已完成执行。`;
      emit({ type: "completed", finalText });
      return "done";
    } catch (error) {
      if (entry.detachedForRestart || turn.detachedForRestart) return "done";
      shouldEvict = true;
      if (request.signal.aborted) {
        emit({ type: "failed", error: "运行已停止。" });
        return "done";
      }
      if (timedOut) {
        emit({
          type: "failed",
          error: formatRuntimeTimeoutError("ACP", timeoutReason, {
            timeoutMs: request.timeoutMs,
            idleTimeoutMs: request.idleTimeoutMs,
          }),
          recoverable: true,
        });
        return "done";
      }
      const errText = errorMessage(error);
      const canColdStartRetry = Boolean(
        request.provider.preset === "agy"
        && options?.allowColdStartRetry
        && !reattachState
        && turn.seenToolCallIds.size === 0
        && !turn.fallbackLastText.trim()
        && (isAgyExecutorOrModelCatalogError(errText) || (setModelRejectedUnknownId && /model|executor/i.test(errText))),
      );
      if (canColdStartRetry) {
        deliver({
          type: "cli_log",
          stream: "stderr",
          line: `[acp] Antigravity 执行器初始化失败（${boundText(errText, 160)}），正在销毁异常进程并重启新进程自动重试（1/1）…`,
        });
        return "retry_cold_start";
      }
      emit({ type: "failed", error: errText, recoverable: true });
      return "done";
    } finally {
      request.onBrokerDetachReady?.(null);
      request.onTimeoutControlReady?.(null);
      pauseableTimeout.dispose();
      request.signal.removeEventListener("abort", onAbort);
      entry.activeTurn = undefined;
      if (entry.detachedForRestart) {
        // Leave remote broker-hosted process running undisturbed.
      } else if (shouldEvict || !entry.alive || (!this.isInPool(entry) && !this.addToPool(entry))) {
        this.destroyEntry(entry);
      } else {
        entry.busy = false;
        entry.lastUsedAt = Date.now();
        entry.idleTimer = setTimeout(() => {
          if (!entry.busy) this.destroyEntry(entry);
        }, resolveAcpPoolIdleTtlMs(request.provider));
        entry.idleTimer.unref();
      }
    }
  }
}
