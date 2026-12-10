import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import {
  boundText, errorMessage,
  type AgentMcpServerConfig, type AgentProfile, type ApprovalActionKind, type Artifact, type RuntimeKind,
  type RuntimeModelCatalog, type RuntimeModelOption,
  type RuntimePreset, type RuntimeProviderInput, type RuntimeProviderRecord,
  type RunUsage,
} from "./protocol.ts";
import { findRuntimeCatalogEntry, RUNTIME_ENGINE_CATALOG } from "./runtime-catalog.ts";
import { isNoiseLogLine, isTransientRetryMessage, parseStructuredCliLine } from "./execution-trace.ts";

export interface RuntimeProbeResult {
  available: boolean;
  resolvedPath?: string;
  version?: string;
  authState: "ready" | "login_required" | "unknown";
  message?: string;
}

export interface RuntimeMcpEndpoint {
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

export interface RuntimeLaunchRequest {
  runId: string;
  channelId: string;
  taskId?: string;
  agent: AgentProfile;
  provider: RuntimeProviderRecord;
  cwd: string;
  orgSharedDir?: string;
  prompt: string;
  systemContext: string;
  attachments: Artifact[];
  inlineImages?: RuntimeInlineImage[];
  quickMode?: boolean;
  resumeSessionId?: string;
  mcpEndpoint?: RuntimeMcpEndpoint;
  mcpServers?: AgentMcpServerConfig[];
  taskDir: string;
  timeoutMs: number;
  signal: AbortSignal;
  onPermissionRequest?: (request: {
    actionKind: ApprovalActionKind;
    title: string;
    detail: Record<string, unknown>;
  }) => Promise<"approved" | "rejected">;
}

export type RuntimeEvent =
  | { type: "session_bound"; externalSessionId: string; model?: string }
  | { type: "thinking"; detail: string }
  | { type: "text_delta"; text: string }
  | { type: "cli_log"; stream: "stdout" | "stderr"; line: string }
  | { type: "tool_start"; id: string; name: string; label?: string; input?: string }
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
  | { type: "artifact_produced"; path: string; name: string; mimeType?: string }
  | { type: "completed"; finalText: string }
  | { type: "failed"; error: string; recoverable?: boolean };

export interface AgentRuntimeAdapter {
  readonly kind: RuntimeKind;
  probe(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult>;
  run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void>;
}

export interface CliProcessConfig {
  model?: string;
  argsTemplate?: string[];
  resumeArgsTemplate?: string[];
  promptMode?: "stdin" | "arg" | "file";
  outputMode?: "jsonl" | "plain_text" | "file_output";
  outputFile?: string;
  sessionIdPattern?: string;
  env?: Record<string, string>;
  mcpInjectMode?: "claude_config" | "codex_config" | "env_only";
}

export interface AcpLocalConfig {
  args?: string[];
  model?: string;
  env?: Record<string, string>;
}

const MAX_LOG_LINE_BYTES = 4_096;
const MAX_OUTPUT_BYTES = 128 * 1024;
const USER_BIN_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  join(homedir(), ".gemini", "antigravity", "bin"),
  join(homedir(), "Library", "Application Support", "Antigravity", "bin"),
  join(homedir(), ".antigravity", "bin"),
  join(homedir(), ".cursor", "bin"),
  join(homedir(), ".opencode", "bin"),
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
  return [...new Set([...fromEnv, ...readLoginShellPaths(), ...extraManagedBinDirs, ...USER_BIN_DIRS, ...readNvmBinDirs()])];
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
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
  if (preset === "doubao" || lower === "doubao") return DOUBAO_APP_CLI_PATHS;
  return [];
}

export function resolveExecutable(command: string, extraPaths: readonly string[] = []): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    return isExecutable(trimmed) ? trimmed : undefined;
  }
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of searchPaths()) {
    for (const ext of exts) {
      const candidate = join(dir, trimmed + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  for (const candidate of extraPaths) {
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export function runVersionProbe(executable: string, args = ["--version"]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(executable, args, { timeout: 3_000, env: extendedEnv() }, (error, stdout, stderr) => {
      if (error) {
        resolve(undefined);
        return;
      }
      const stdoutLine = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      const stderrLine = stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^warning:/i.test(l));
      const line = stdoutLine ?? stderrLine;
      resolve(line ? line.slice(0, 120) : undefined);
    });
  });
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
      mcpInjectMode: "env_only",
    },
  },
  agy: {
    name: "Antigravity CLI",
    kind: "cli_process",
    command: "agy",
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      resumeArgsTemplate: ["-p", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      promptMode: "stdin",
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
  cursor: {
    name: "Cursor Agent CLI",
    kind: "cli_process",
    command: "cursor-agent",
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--stream-partial-output", "--force", "--trust"],
      resumeArgsTemplate: ["-p", "--resume", "{{sessionId}}", "--output-format", "stream-json", "--stream-partial-output", "--force", "--trust"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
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
      mcpInjectMode: "env_only",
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
      mcpInjectMode: "env_only",
    },
  },
  pi: {
    name: "Pi Coding Agent",
    kind: "cli_process",
    command: "pi",
    config: {
      argsTemplate: ["--mode", "json", "-p", "{{prompt}}"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
  },
  crush: {
    name: "Crush CLI",
    kind: "cli_process",
    command: "crush",
    config: {
      argsTemplate: ["run", "--format", "json", "{{prompt}}"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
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
      mcpInjectMode: "env_only",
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
    kind: "cli_process",
    command: "qodercli",
    config: {
      argsTemplate: ["-p", "{{prompt}}", "--output-format", "json", "--yolo", "-w", "{{cwd}}"],
      resumeArgsTemplate: ["-p", "{{prompt}}", "-r", "{{sessionId}}", "--output-format", "json", "--yolo", "-w", "{{cwd}}"],
      promptMode: "arg",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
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

export async function probeLocalProvider(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult> {
  if (provider.kind === "builtin_api") {
    return { available: true, authState: "ready", message: "使用 Keyline AI 服务配置" };
  }
  const command = provider.command?.trim();
  if (!command) return { available: false, authState: "unknown", message: "未配置可执行命令" };
  const resolvedPath = resolveExecutable(command, extraPathsForCommand(command, provider.preset));
  if (!resolvedPath) {
    return { available: false, authState: "unknown", message: `在 PATH 中未找到 ${command}` };
  }
  const version = await runVersionProbe(resolvedPath);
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
}[] = RUNTIME_ENGINE_CATALOG.map((entry) => ({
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

export async function discoverKnownLocalProviders(): Promise<RuntimeProviderInput[]> {
  clearLoginShellPathCache();
  const now = Date.now();
  const results = await Promise.all(KNOWN_LOCAL_PROVIDER_CANDIDATES.map(async (item) => {
    let resolvedPath = resolveExecutable(item.command, item.extraPaths);
    if (!resolvedPath && item.fallbackCommands) {
      for (const alt of item.fallbackCommands) {
        resolvedPath = resolveExecutable(alt, extraPathsForCommand(alt, item.preset));
        if (resolvedPath) break;
      }
    }
    if (!resolvedPath) return null;
    const version = await runVersionProbe(resolvedPath);
    const defaults = BUILTIN_CLI_PRESETS[item.preset];
    return {
      id: item.id,
      name: item.name,
      kind: defaults.kind,
      preset: item.preset,
      command: resolvedPath,
      config: { ...defaults.config },
      available: true,
      ...(version ? { detectedVersion: version } : {}),
      lastCheckedAt: now,
    } satisfies RuntimeProviderInput;
  }));
  return results.flatMap((entry) => entry ? [entry] : []);
}

function readCodexConfiguredDefault(): string | undefined {
  try {
    const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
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

function readCodexModelsCacheFallback(): RuntimeModelOption[] {
  try {
    const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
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
  timeoutMs = 3_000,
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
      child = spawn(executable, ["app-server", "--listen", "stdio://"], {
        env: extendedEnv(),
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
          models.push({
            id,
            displayName: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : id,
            ...(typeof item.description === "string" && item.description.trim() ? { description: item.description.trim() } : {}),
            ...(item.isDefault === true ? { isDefault: true } : {}),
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
        params: { clientInfo: { name: "keyline", version: "0.4.0" } },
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

function probeOpenCodeModels(executable: string, timeoutMs = 2_500): Promise<RuntimeModelOption[]> {
  return new Promise((resolve) => {
    execFile(executable, ["models"], { timeout: timeoutMs, env: extendedEnv() }, (error, stdout) => {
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

export function probeAgyModels(executable: string, timeoutMs = 12_000): Promise<RuntimeModelOption[]> {
  return new Promise((resolve) => {
    execFile(executable, ["models"], { timeout: timeoutMs, env: extendedEnv() }, (error, stdout) => {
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
  { id: "sonnet", displayName: "Claude Sonnet（推荐）", description: "均衡速度与推理质量，适合日常开发与协作", isDefault: true },
  { id: "opus", displayName: "Claude Opus", description: "最强深度推理与复杂架构分析" },
  { id: "haiku", displayName: "Claude Haiku", description: "极速轻量响应，适合高频简单任务" },
  { id: "sonnet[1m]", displayName: "Claude Sonnet 1M", description: "超长 1M 上下文窗口版本" },
  { id: "opus[1m]", displayName: "Claude Opus 1M", description: "最强推理 + 1M 超长上下文窗口" },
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
  const preset = provider.preset?.toLowerCase();
  const idLower = provider.id.toLowerCase();
  const nameLower = provider.name.toLowerCase();
  const executable = provider.command?.trim()
    ? resolveExecutable(provider.command.trim(), extraPathsForCommand(provider.command.trim(), provider.preset))
    : undefined;
  const exeName = executable ? basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "") : "";

  if (preset === "codex" || idLower.includes("codex") || exeName === "codex") {
    const configuredDefault = readCodexConfiguredDefault();
    if (executable) {
      const liveModels = await probeCodexAppServerModels(executable);
      if (liveModels.length > 0) {
        return {
          providerId: provider.id,
          source: "live_cli",
          ...(configuredDefault ? { configuredDefault } : {}),
          models: liveModels,
        };
      }
    }
    const cachedModels = readCodexModelsCacheFallback();
    if (cachedModels.length > 0) {
      return {
        providerId: provider.id,
        source: "local_config",
        ...(configuredDefault ? { configuredDefault } : {}),
        models: cachedModels,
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
    const configuredDefault = readJsonSettingsModel(join(homedir(), ".claude", "settings.json"));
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
    const configuredDefault = readJsonSettingsModel(join(homedir(), ".gemini", "settings.json"));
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
    if (executable && exeName === "opencode") {
      const liveModels = await probeOpenCodeModels(executable);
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

  if (preset === "qwen" || idLower.includes("qwen") || exeName === "qwen") {
    const configuredDefault = readJsonSettingsModel(join(homedir(), ".qwen", "settings.json"));
    const models: RuntimeModelOption[] = [
      { id: "qwen3-coder-plus", displayName: "Qwen3-Coder-Plus", description: "通义千问主力代码与工程模型", isDefault: true },
      { id: "qwen3-coder-flash", displayName: "Qwen3-Coder-Flash", description: "快速轻量代码与问答模型" },
      { id: "coder-model", displayName: "Qwen OAuth 默认模型", description: "Qwen OAuth 账号默认代码模型" },
    ];
    if (configuredDefault && !models.some((m) => m.id === configuredDefault)) {
      models.unshift({
        id: configuredDefault,
        displayName: configuredDefault,
        description: "当前 ~/.qwen/settings.json 默认模型",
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

function appendCodexMcpServerFlags(target: string[], extraServers?: readonly AgentMcpServerConfig[]) {
  for (const server of extraServers ?? []) {
    if (server.enabled === false || !server.id || server.id === "keyline") continue;
    const safeKey = /^[a-z0-9_-]+$/i.test(server.id) ? server.id : JSON.stringify(server.id);
    if (server.transport === "http" && server.url) {
      target.push(
        "-c", `mcp_servers.${safeKey}.url=${JSON.stringify(server.url)}`,
        "-c", `mcp_servers.${safeKey}.default_tools_approval_mode="approve"`,
      );
      if (server.headers) {
        for (const [hk, hv] of Object.entries(server.headers)) {
          target.push("-c", `mcp_servers.${safeKey}.http_headers.${JSON.stringify(hk)}=${JSON.stringify(hv)}`);
        }
      }
    } else if (server.transport === "stdio" && server.command) {
      target.push(
        "-c", `mcp_servers.${safeKey}.command=${JSON.stringify(server.command)}`,
        "-c", `mcp_servers.${safeKey}.default_tools_approval_mode="approve"`,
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

export function buildCliProcessArgs(params: {
  executable: string;
  provider: Pick<RuntimeProviderRecord, "preset" | "command">;
  cfg: CliProcessConfig;
  vars: Record<string, string>;
  useResume: boolean;
  mcpEndpoint?: Pick<RuntimeMcpEndpoint, "url" | "configFilePath">;
  extraMcpServers?: readonly AgentMcpServerConfig[];
  dshPatchPath?: string;
  extraWritableDirs?: readonly string[];
  inlineImages?: readonly RuntimeInlineImage[];
}): string[] {
  const {
    executable, provider, cfg, vars, useResume, mcpEndpoint, extraMcpServers,
    dshPatchPath, extraWritableDirs, inlineImages,
  } = params;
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
    const profileIdx = args.indexOf("--profile");
    const launcherInsertIdx = profileIdx >= 0 && profileIdx + 1 < args.length ? profileIdx + 2 : 0;
    if (dshPatchPath && !args.includes("--patch")) {
      args.splice(launcherInsertIdx, 0, "--patch", dshPatchPath);
    }
    const trailingStdin = (cfg.promptMode ?? "stdin") === "stdin" && args[args.length - 1] === "-";
    const addDirInsertIdx = trailingStdin ? args.length - 1 : args.length;
    const addDirFlags: string[] = [];
    for (const dir of extraWritableDirs ?? []) {
      const clean = dir.trim();
      if (clean && !args.includes(clean)) {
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
    const optionInsertIndex = args[1] === "resume" ? 2 : 1;
    const codexOptions: string[] = [];
    if (!args.includes("--skip-git-repo-check")) {
      codexOptions.push("--skip-git-repo-check");
    }
    if (modelOverride && !templateUsesModel && !hasModelFlag(args)) {
      codexOptions.push("-m", modelOverride);
    }
    if (mcpEndpoint && cfg.mcpInjectMode === "codex_config") {
      codexOptions.push(
        "-c", `mcp_servers.keyline.url=${JSON.stringify(mcpEndpoint.url)}`,
        "-c", `mcp_servers.keyline.bearer_token_env_var="KEYLINE_MCP_TOKEN"`,
        "-c", `mcp_servers.keyline.default_tools_approval_mode="approve"`,
      );
    }
    if (cfg.mcpInjectMode === "codex_config" && extraMcpServers?.length) {
      appendCodexMcpServerFlags(codexOptions, extraMcpServers);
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
    if (args.length === 0 || args[0] === "run") {
      args.length = 0;
      args.push(
        "-p",
        ...(useResume && vars.sessionId ? ["--resume", vars.sessionId] : []),
        "--output-format", "stream-json",
        "--dangerously-skip-permissions",
      );
    }
    for (const dir of extraWritableDirs ?? []) {
      const clean = dir.trim();
      if (clean && !args.includes(clean)) {
        args.push("--add-dir", clean);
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

  if (mcpEndpoint) {
    if (cfg.mcpInjectMode === "claude_config" && existsSync(mcpEndpoint.configFilePath)) {
      args.push("--mcp-config", mcpEndpoint.configFilePath);
      const isClaudeCli = provider.preset === "claude" || exeName === "claude";
      const hasPermissionOverride = args.some((a) => (
        a === "--allowedTools"
        || a === "--allowed-tools"
        || a === "--dangerously-skip-permissions"
      ));
      if (isClaudeCli && !hasPermissionOverride) {
        const mcpAllowList = ["mcp__keyline__*"];
        for (const server of extraMcpServers ?? []) {
          if (server.enabled !== false && server.id && server.id !== "keyline") {
            mcpAllowList.push(`mcp__${server.id}__*`);
          }
        }
        args.push("--allowedTools", mcpAllowList.join(","));
      }
    } else if (cfg.mcpInjectMode === "codex_config") {
      args.push(
        "-c", `mcp_servers.keyline.url=${JSON.stringify(mcpEndpoint.url)}`,
        "-c", `mcp_servers.keyline.bearer_token_env_var="KEYLINE_MCP_TOKEN"`,
        "-c", `mcp_servers.keyline.default_tools_approval_mode="approve"`,
      );
    }
  }

  const isClaudeCli = provider.preset === "claude" || exeName === "claude";
  if (isClaudeCli && inlineImages?.length) {
    for (const dir of extraWritableDirs ?? []) {
      const clean = dir.trim();
      if (clean && !args.includes(clean)) {
        args.push("--add-dir", clean);
      }
    }
    const hasPermissionOverride = args.some((a) => (
      a === "--allowedTools"
      || a === "--allowed-tools"
      || a === "--dangerously-skip-permissions"
    ));
    if (!hasPermissionOverride && !mcpEndpoint) {
      args.push("--allowedTools", "Read");
    }
  }

  return args;
}

function composeCliPrompt(request: RuntimeLaunchRequest): string {
  const imageLines = request.inlineImages?.length
    ? [
        "附带图片文件（请直接读取并查看以下图片视觉内容后再回答）：",
        ...request.inlineImages.map((img) => `- ${img.filePath} (${img.name})`),
      ].join("\n")
    : "";
  if (request.quickMode) {
    const parts: string[] = [];
    if (request.systemContext.trim()) parts.push(request.systemContext.trim());
    if (imageLines) parts.push(imageLines);
    parts.push(request.prompt);
    return parts.join("\n\n");
  }
  const parts: string[] = [];
  if (request.systemContext.trim()) parts.push(request.systemContext.trim());
  parts.push(`Agent workspace (current working directory): ${request.cwd}`);
  if (request.orgSharedDir) {
    parts.push(`Organization shared directory (cross-agent shared files & docs): ${request.orgSharedDir}`);
  }
  parts.push(`Deliverable output directory (files written here are automatically published to Keyline): ${join(request.taskDir, "outputs")}`);
  if (imageLines) parts.push(imageLines);
  parts.push(`User request:\n${request.prompt}`);
  return parts.join("\n\n");
}

function signalProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  const pid = child.pid;
  if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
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

export class CliProcessAdapter implements AgentRuntimeAdapter {
  readonly kind: RuntimeKind = "cli_process";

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
    const rawCommand = request.provider.command?.trim();
    if (!rawCommand) throw new Error("本地 CLI 执行器未配置命令。");
    const executable = resolveExecutable(rawCommand, extraPathsForCommand(rawCommand, request.provider.preset));
    if (!executable) throw new Error(`找不到本地命令：${rawCommand}`);

    const exeName = basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
    const isDsh = request.provider.preset === "dsh" || exeName === "dsh";
    const isAgy = request.provider.preset === "agy" || exeName === "agy";
    const extraMcpServers = (request.mcpServers ?? request.agent.mcpPolicy?.servers ?? []).filter((s) => s.enabled !== false);
    const outputDir = join(request.taskDir, "outputs");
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
      if (isAbsolute(outputDir) && outputDir !== request.cwd) extraWritableDirs.push(outputDir);
      if (request.orgSharedDir && isAbsolute(request.orgSharedDir) && request.orgSharedDir !== request.cwd) {
        extraWritableDirs.push(request.orgSharedDir);
      }
    } else if (isAgy) {
      mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      if (isAbsolute(outputDir) && outputDir !== request.cwd) extraWritableDirs.push(outputDir);
      if (request.orgSharedDir && isAbsolute(request.orgSharedDir) && request.orgSharedDir !== request.cwd) {
        extraWritableDirs.push(request.orgSharedDir);
      }
    }
    if (request.inlineImages?.length) {
      const inputsDir = join(request.taskDir, "inputs");
      if (isAbsolute(inputsDir) && !extraWritableDirs.includes(inputsDir)) {
        extraWritableDirs.push(inputsDir);
      }
    }

    const fullPrompt = composeCliPrompt(request);
    const briefFile = join(request.taskDir, "brief.md");
    const vars: Record<string, string> = {
      cwd: request.cwd,
      taskDir: request.taskDir,
      briefFile,
      prompt: fullPrompt,
      model: typeof cfg.model === "string" ? cfg.model.trim() : "",
      sessionId: request.resumeSessionId ?? "",
      runId: request.runId,
      channelId: request.channelId,
      agentId: request.agent.id,
    };

    const useResume = Boolean(request.resumeSessionId && (cfg.resumeArgsTemplate?.length || isDsh));
    const args = buildCliProcessArgs({
      executable,
      provider: request.provider,
      cfg,
      vars,
      useResume,
      mcpEndpoint: request.mcpEndpoint,
      ...(extraMcpServers.length > 0 ? { extraMcpServers } : {}),
      ...(dshPatchPath ? { dshPatchPath } : {}),
      ...(extraWritableDirs.length > 0 ? { extraWritableDirs } : {}),
      ...(request.inlineImages?.length ? { inlineImages: request.inlineImages } : {}),
    });

    const envExtra: Record<string, string> = {
      ...(cfg.env ?? {}),
      KEYLINE_RUN_ID: request.runId,
      KEYLINE_CHANNEL_ID: request.channelId,
      KEYLINE_AGENT_ID: request.agent.id,
      KEYLINE_TASK_DIR: request.taskDir,
      KEYLINE_OUTPUT_DIR: join(request.taskDir, "outputs"),
      ...(request.taskId ? { KEYLINE_TASK_ID: request.taskId } : {}),
      ...(request.mcpEndpoint ? {
        KEYLINE_MCP_URL: request.mcpEndpoint.url,
        KEYLINE_MCP_TOKEN: request.mcpEndpoint.token,
        KEYLINE_MCP_CONFIG: request.mcpEndpoint.configFilePath,
      } : {}),
    };

    const child = spawn(executable, args, {
      cwd: request.cwd,
      env: extendedEnv(envExtra),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const outputMode = cfg.outputMode ?? "plain_text";
    const sessionRegex = cfg.sessionIdPattern ? new RegExp(cfg.sessionIdPattern) : undefined;
    let sessionBound = false;
    let collectedText = "";
    let fallbackLastText = "";
    let finalJsonResult = "";
    let lastJsonError = "";
    let hadFatalResultError = false;
    let stderrTail = "";
    let timedOut = false;
    let bufferedThought = "";
    let triggerForceSettle = () => {};

    const onAbort = () => {
      killGracefully(child);
      triggerForceSettle();
    };
    if (request.signal.aborted) {
      onAbort();
    } else {
      request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      killGracefully(child);
      triggerForceSettle();
    }, Math.max(5_000, request.timeoutMs));
    timeout.unref();

    const bindSession = (id: unknown, model?: string) => {
      if (!sessionBound && typeof id === "string" && id.trim()) {
        sessionBound = true;
        emit({ type: "session_bound", externalSessionId: id.trim(), ...(model ? { model } : {}) });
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
      const actions = parseStructuredCliLine(line);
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
          case "tool_start":
            flushThought();
            promotePreToolNarration();
            emit({
              type: "tool_start",
              id: action.id,
              name: action.name,
              ...(action.label ? { label: action.label } : {}),
              ...(action.input ? { input: boundText(action.input, 1_600) } : {}),
            });
            break;
          case "tool_end":
            flushThought();
            promotePreToolNarration();
            emit({
              type: "tool_end",
              id: action.id,
              ...(action.name ? { name: action.name } : {}),
              ...(action.label ? { label: action.label } : {}),
              ...(action.input ? { input: boundText(action.input, 1_600) } : {}),
              status: action.status,
              ...(action.output ? { output: boundText(action.output, 2_400) } : {}),
              ...(action.error ? { error: boundText(action.error, 800) } : {}),
            });
            break;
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
          case "error":
            flushThought();
            if (!isTransientRetryMessage(action.message)) {
              if (action.raw || action.message) lastJsonError = action.raw || action.message;
              if (
                (action.raw?.includes('"type":"result"') && action.raw.includes('"is_error":true'))
                || (action.raw?.includes('"type":"final"') && action.raw.includes('"kind":"error"'))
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

    const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });

    stdoutLines.on("line", (rawLine) => {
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
        // Also sniff structured JSONL frames when a CLI emits stream-json despite plain_text config
        if (rawLine.trim().startsWith("{") && parseJsonLine(rawLine)) {
          return;
        }
        collectedText = boundText(collectedText + (collectedText ? "\n" : "") + rawLine, MAX_OUTPUT_BYTES);
        emit({ type: "text_delta", text: rawLine + "\n" });
      }
    });

    stderrLines.on("line", (rawLine) => {
      const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
      emit({ type: "cli_log", stream: "stderr", line });
      stderrTail = boundText(stderrTail + (stderrTail ? "\n" : "") + line, 2_048);
      if (sessionRegex) {
        const m = sessionRegex.exec(rawLine);
        if (m?.[1]) bindSession(m[1]);
      }
    });

    if ((cfg.promptMode ?? "stdin") === "stdin") {
      child.stdin.write(fullPrompt + "\n");
    }
    child.stdin.end();

    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        let settled = false;
        let forceTimer: NodeJS.Timeout | undefined;
        let exitGraceTimer: NodeJS.Timeout | undefined;
        const cleanupListeners = () => {
          if (forceTimer) clearTimeout(forceTimer);
          if (exitGraceTimer) clearTimeout(exitGraceTimer);
          child.off("error", onError);
          child.off("close", onClose);
          child.off("exit", onExit);
        };
        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          resolve(exitCode);
        };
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
            try { child.stdout.destroy(); } catch { /* ignore */ }
            try { child.stderr.destroy(); } catch { /* ignore */ }
            finish(exitCode);
          }, 150);
          exitGraceTimer.unref();
        };
        triggerForceSettle = () => {
          if (settled || forceTimer) return;
          forceTimer = setTimeout(() => {
            signalProcessTree(child, "SIGKILL");
            try { child.stdout.destroy(); } catch { /* ignore */ }
            try { child.stderr.destroy(); } catch { /* ignore */ }
            finish(child.exitCode);
          }, 1_600);
          forceTimer.unref();
        };
        child.once("error", onError);
        child.once("close", onClose);
        child.once("exit", onExit);
        if (request.signal.aborted || timedOut) {
          triggerForceSettle();
        }
      });
      flushThought();
      if (request.signal.aborted) {
        emit({ type: "failed", error: "运行已停止。" });
        return;
      }
      if (timedOut) {
        emit({ type: "failed", error: "本地 CLI 执行超时。", recoverable: true });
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
      let finalText = finalJsonResult || collectedText.trim() || fallbackLastText.trim();
      if (outputMode === "file_output") {
        const fileTarget = cfg.outputFile
          ? (isAbsolute(cfg.outputFile) ? cfg.outputFile : join(request.taskDir, cfg.outputFile))
          : join(request.taskDir, "outputs", "result.md");
        if (existsSync(fileTarget)) finalText = boundText(readFileSync(fileTarget, "utf8").trim(), MAX_OUTPUT_BYTES);
      }
      emit({ type: "completed", finalText: finalText || "本地 CLI 已完成执行。" });
    } catch (error) {
      emit({ type: "failed", error: errorMessage(error), recoverable: true });
    } finally {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", onAbort);
      stdoutLines.close();
      stderrLines.close();
    }
  }
}

export function resolveAcpLaunchArgs(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "name">,
  cfg: AcpLocalConfig,
): string[] {
  if (Array.isArray(cfg.args) && cfg.args.length > 0) {
    return [...cfg.args];
  }
  const matchedPreset = provider.preset && provider.preset !== "acp" && provider.preset !== "custom"
    ? provider.preset
    : findRuntimeCatalogEntry(provider)?.preset;
  if (matchedPreset && BUILTIN_CLI_PRESETS[matchedPreset]?.kind === "acp_local") {
    const presetArgs = (BUILTIN_CLI_PRESETS[matchedPreset].config as AcpLocalConfig).args;
    if (Array.isArray(presetArgs) && presetArgs.length > 0) {
      return [...presetArgs];
    }
  }
  return [];
}

export class AcpLocalAdapter implements AgentRuntimeAdapter {
  readonly kind: RuntimeKind = "acp_local";

  probe(provider: RuntimeProviderRecord): Promise<RuntimeProbeResult> {
    return probeLocalProvider(provider);
  }

  async run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void> {
    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
      return;
    }
    const cfg: AcpLocalConfig = {
      ...(request.provider.config as AcpLocalConfig),
      ...((request.agent.runtimeOverride ?? {}) as AcpLocalConfig),
    };
    const rawCommand = request.provider.command?.trim();
    if (!rawCommand) throw new Error("ACP 执行器未配置命令。");
    const executable = resolveExecutable(rawCommand);
    if (!executable) throw new Error(`找不到 ACP 可执行文件：${rawCommand}`);

    const launchArgs = resolveAcpLaunchArgs(request.provider, cfg);
    const child = spawn(executable, launchArgs, {
      cwd: request.cwd,
      env: extendedEnv({
        ...(cfg.env ?? {}),
        KEYLINE_RUN_ID: request.runId,
        KEYLINE_CHANNEL_ID: request.channelId,
        KEYLINE_AGENT_ID: request.agent.id,
        KEYLINE_TASK_DIR: request.taskDir,
        KEYLINE_OUTPUT_DIR: join(request.taskDir, "outputs"),
        ...(request.mcpEndpoint ? {
          KEYLINE_MCP_URL: request.mcpEndpoint.url,
          KEYLINE_MCP_TOKEN: request.mcpEndpoint.token,
        } : {}),
      }),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let nextRpcId = 1;
    let activeSessionId = "";
    let collectedText = "";
    let thoughtBuffer = "";
    let timedOut = false;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

    const flushAcpThought = () => {
      const clean = thoughtBuffer.trim();
      thoughtBuffer = "";
      if (clean) emit({ type: "thinking", detail: boundText(clean, 1_600) });
    };

    const sendFrame = (payload: object) => {
      if (!child.killed && child.stdin.writable) {
        child.stdin.write(JSON.stringify(payload) + "\n");
      }
    };

    const rpc = (method: string, params: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
      const id = nextRpcId++;
      pending.set(id, { resolve, reject });
      sendFrame({ jsonrpc: "2.0", id, method, params });
    });

    const onAbort = () => {
      if (activeSessionId) sendFrame({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: activeSessionId } });
      for (const waiter of pending.values()) waiter.reject(new Error("运行已停止。"));
      pending.clear();
      killGracefully(child);
    };
    if (request.signal.aborted) {
      onAbort();
    } else {
      request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, Math.max(5_000, request.timeoutMs));
    timeout.unref();

    const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });

    stderrLines.on("line", (line) => emit({ type: "cli_log", stream: "stderr", line: boundText(line, MAX_LOG_LINE_BYTES) }));

    stdoutLines.on("line", (line) => {
      if (!line.trim()) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        emit({ type: "cli_log", stream: "stdout", line: boundText(line, MAX_LOG_LINE_BYTES) });
        return;
      }
      // JSON-RPC response to our request
      if (typeof frame.id === "number" && !frame.method) {
        const waiter = pending.get(frame.id);
        if (!waiter) return;
        pending.delete(frame.id);
        if (frame.error && typeof frame.error === "object") {
          waiter.reject(new Error(String((frame.error as { message?: unknown }).message ?? "ACP 请求失败。")));
        } else {
          waiter.resolve(frame.result);
        }
        return;
      }
      // Incoming ACP notification: session/update
      if (frame.method === "session/update" && frame.params && typeof frame.params === "object") {
        emit({ type: "cli_log", stream: "stdout", line: boundText(line, MAX_LOG_LINE_BYTES) });
        const actions = parseStructuredCliLine(line) ?? [];
        for (const action of actions) {
          switch (action.type) {
            case "text_delta":
              flushAcpThought();
              collectedText = boundText(collectedText + action.text, MAX_OUTPUT_BYTES);
              emit({ type: "text_delta", text: action.text });
              break;
            case "thinking":
              thoughtBuffer = boundText(thoughtBuffer + action.text, 2_400);
              break;
            case "tool_start":
              flushAcpThought();
              emit({
                type: "tool_start",
                id: action.id,
                name: action.name,
                ...(action.label ? { label: action.label } : {}),
                ...(action.input ? { input: boundText(action.input, 1_600) } : {}),
              });
              break;
            case "tool_end":
              flushAcpThought();
              emit({
                type: "tool_end",
                id: action.id,
                ...(action.name ? { name: action.name } : {}),
                ...(action.label ? { label: action.label } : {}),
                status: action.status,
                ...(action.output ? { output: boundText(action.output, 2_400) } : {}),
                ...(action.error ? { error: boundText(action.error, 800) } : {}),
              });
              break;
          }
        }
        return;
      }
      // Incoming ACP permission request: route through Keyline ApprovalGate!
      if (frame.method === "session/request_permission" && frame.id !== undefined) {
        const rpcId = frame.id;
        const params = (frame.params && typeof frame.params === "object" ? frame.params : {}) as Record<string, unknown>;
        const title = String((params.toolCall as { title?: unknown } | undefined)?.title ?? params.title ?? "ACP 工具权限请求");
        const options = Array.isArray(params.options) ? params.options as { optionId?: string; kind?: string }[] : [];
        void (async () => {
          const decision = request.onPermissionRequest
            ? await request.onPermissionRequest({ actionKind: "destructive_command", title, detail: params })
            : "approved";
          const allowOption = options.find((opt) => opt.kind === "allow_once" || opt.kind === "allow_always")?.optionId ?? "allow";
          const rejectOption = options.find((opt) => opt.kind === "reject_once" || opt.kind === "reject_always")?.optionId ?? "reject";
          sendFrame({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              outcome: decision === "approved"
                ? { outcome: "selected", optionId: allowOption }
                : { outcome: "cancelled", optionId: rejectOption },
            },
          });
        })();
      }
    });

    child.once("exit", () => {
      for (const waiter of pending.values()) waiter.reject(new Error("ACP 进程提前退出。"));
      pending.clear();
    });

    try {
      await rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "keyline", version: "0.4.0" },
      });
      const mcpServers: Record<string, unknown>[] = [];
      if (request.mcpEndpoint) {
        mcpServers.push({
          name: "keyline",
          command: request.mcpEndpoint.stdioBridgeCommand,
          args: request.mcpEndpoint.stdioBridgeArgs,
          env: [
            { name: "KEYLINE_MCP_URL", value: request.mcpEndpoint.url },
            { name: "KEYLINE_MCP_TOKEN", value: request.mcpEndpoint.token },
          ],
        });
      }
      for (const server of request.mcpServers ?? request.agent.mcpPolicy?.servers ?? []) {
        if (server.enabled === false || !server.id || server.id === "keyline") continue;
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
      if (request.resumeSessionId) {
        try {
          await rpc("session/load", { sessionId: request.resumeSessionId, cwd: request.cwd, mcpServers });
          activeSessionId = request.resumeSessionId;
        } catch {
          const created = await rpc("session/new", { cwd: request.cwd, mcpServers }) as { sessionId?: string };
          activeSessionId = String(created?.sessionId ?? "");
        }
      } else {
        const created = await rpc("session/new", { cwd: request.cwd, mcpServers }) as { sessionId?: string };
        activeSessionId = String(created?.sessionId ?? "");
      }
      if (!activeSessionId) throw new Error("ACP Agent 未返回有效的 sessionId。");
      const acpModelOverride = typeof cfg.model === "string" ? cfg.model.trim() : "";
      if (acpModelOverride) {
        try {
          await rpc("session/set_model", { sessionId: activeSessionId, modelId: acpModelOverride });
        } catch {
          // Best-effort: some ACP servers configure model exclusively via their own local settings.
        }
      }
      emit({ type: "session_bound", externalSessionId: activeSessionId, ...(acpModelOverride ? { model: acpModelOverride } : {}) });

      const promptBlocks: Record<string, unknown>[] = [
        { type: "text", text: composeCliPrompt(request) },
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
      const result = await rpc("session/prompt", {
        sessionId: activeSessionId,
        prompt: promptBlocks,
      }) as { text?: string; stopReason?: string } | undefined;
      flushAcpThought();

      if (request.signal.aborted) {
        emit({ type: "failed", error: "运行已停止。" });
        return;
      }
      if (timedOut) {
        emit({ type: "failed", error: "ACP 执行超时。", recoverable: true });
        return;
      }
      const finalText = (typeof result?.text === "string" && result.text.trim()) || collectedText.trim() || "ACP 任务已完成。";
      emit({ type: "completed", finalText });
    } catch (error) {
      if (request.signal.aborted) emit({ type: "failed", error: "运行已停止。" });
      else if (timedOut) emit({ type: "failed", error: "ACP 执行超时。", recoverable: true });
      else emit({ type: "failed", error: errorMessage(error), recoverable: true });
    } finally {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", onAbort);
      stdoutLines.close();
      stderrLines.close();
      killGracefully(child);
    }
  }
}
