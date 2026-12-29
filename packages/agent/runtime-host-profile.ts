import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { REASONING_EFFORT_PRESETS } from "./reasoning-effort.ts";
import { KEYLINE_RUNTIME_ID, findRuntimeCatalogEntry } from "./runtime-catalog.ts";
import type { RuntimeProviderRecord } from "./protocol.ts";

export type RuntimeSandboxTier =
  | "native_sandbox"
  | "builtin_host"
  | "host_sandbox_fallback";

export interface RuntimeHostProfile {
  /** Normalized preset or executable key (e.g. "codex", "claude", "agy", "opencode", "keyline"). */
  preset: string;
  sandboxTier: RuntimeSandboxTier;
  /**
   * Whether Keyline should inject the `workspace_read_command` detour MCP tool by default.
   * Retired across all engines: read-only git/file inspection commands are auto-approved
   * directly in `runtime-permissions.ts`, and non-native-sandbox external CLIs/ACPs are
   * already contained by Keyline's host macOS Seatbelt fallback.
   */
  injectDetourInspectionTool: boolean;
  /**
   * Whether Keyline should wrap an ACP / external process with its host macOS Seatbelt
   * OS sandbox fallback when OS sandbox enforcement is enabled.
   */
  needsHostOsSandbox: boolean;
  /** Whether the adapter maps unified `reasoningEffort` to native flags/RPC fields. */
  supportsReasoningEffort: boolean;
  /** Whether the adapter supports branching/forking a prior session (`forkSessionId`). */
  supportsSessionFork: boolean;
}

// Doubao CLI ships its own macOS Seatbelt sbox (`sbox/audit/bin/libsandbox.dylib`) and
// spawns a detached shared `js-service` daemon (`doubao --type=service`); wrapping it in
// Keyline's host Seatbelt causes `mkdir ~/Doubao/chats` EPERM (surfacing as `auth_unavailable`)
// and breaks nested `sandbox_init` / cross-workspace daemon reuse.
// DeepSeek Harness (`dsh`) enforces fail-closed macOS Seatbelt internally via
// `@deepseek-ai/dsh-sandbox-local` (`PLATFORM_CHAINS.darwin = ["seatbelt"]`); nesting it
// inside Keyline's host Seatbelt causes inner `sandbox-exec` calls to fail with EPERM.
const NATIVE_SANDBOX_PRESETS = new Set(["codex", "claude", "gemini", "doubao", "dsh"]);
const SESSION_FORK_PRESETS = new Set(["codex"]);

function normalizeProviderKey(provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null): string {
  if (!provider) return "custom";
  if (provider.id === KEYLINE_RUNTIME_ID || provider.preset === "keyline") return "keyline";
  const explicitPreset = (provider.preset ?? "").trim().toLowerCase();
  if (explicitPreset && explicitPreset !== "custom" && explicitPreset !== "acp") return explicitPreset;
  const catalogPreset = findRuntimeCatalogEntry(provider)?.preset;
  if (catalogPreset) return catalogPreset;
  if (explicitPreset) return explicitPreset;
  const cmd = provider.command?.trim();
  if (cmd) {
    const exe = basename(cmd).toLowerCase().replace(/\.(exe|cmd|bat|mjs|cjs|js)$/i, "");
    if (exe === "claude" || exe === "codex" || exe === "gemini" || exe === "agy") return exe;
    if (exe) return exe;
  }
  return provider.kind === "acp_local" ? "acp" : "custom";
}

/**
 * Single Source of Truth for how Keyline integrates with every runtime engine
 * (built-in Pi Harness, native-sandbox CLIs, and external CLIs / ACP engines).
 */
export function resolveRuntimeHostProfile(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): RuntimeHostProfile {
  const preset = normalizeProviderKey(provider);
  if (preset === "keyline") {
    return {
      preset,
      sandboxTier: "builtin_host",
      injectDetourInspectionTool: false,
      needsHostOsSandbox: false,
      supportsReasoningEffort: true,
      supportsSessionFork: false,
    };
  }
  if (NATIVE_SANDBOX_PRESETS.has(preset)) {
    return {
      preset,
      sandboxTier: "native_sandbox",
      injectDetourInspectionTool: false,
      needsHostOsSandbox: false,
      supportsReasoningEffort: REASONING_EFFORT_PRESETS.has(preset),
      supportsSessionFork: SESSION_FORK_PRESETS.has(preset),
    };
  }
  return {
    preset,
    sandboxTier: "host_sandbox_fallback",
    injectDetourInspectionTool: false,
    needsHostOsSandbox: true,
    supportsReasoningEffort: REASONING_EFFORT_PRESETS.has(preset),
    supportsSessionFork: false,
  };
}

/**
 * Resolves the sanitized `X-Keyline-Media-Source` identifier for any runtime engine
 * inside Keyline that supports Keyline's local MCP bridge (built-in Keyline AI plus
 * all MCP-capable CLI and ACP runtimes). Engines that cannot receive Keyline MCP
 * tools return `undefined`.
 */
export function resolveMediaSourceForRuntime(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null | undefined,
  supportsMcp: boolean,
): string | undefined {
  if (!supportsMcp || !provider) return undefined;
  if (provider.id === KEYLINE_RUNTIME_ID || provider.preset === "keyline") return "keyline-ai";
  const profile = resolveRuntimeHostProfile(provider);
  const normalized = profile.preset
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return normalized && /^[a-z0-9]/.test(normalized) ? normalized : "cli";
}

/**
 * Detects prompts that genuinely need Keyline's host-owned temporary QA file tools
 * (`workspace_create_temp_file` / `workspace_cleanup_temp_file`) such as visual
 * screenshots, disposable UI/Playwright probes, or explicit temp-script requests.
 */
const SCREENSHOT_OR_DISPOSABLE_QA_RE =
  /(?:截图|截屏|视觉验证|页面渲染|画面检查|临时文件|临时脚本|测试截图|playwright|screenshot|visual\s*(?:check|verify|qa)|e2e\s*(?:test|screenshot)|workspace_create_temp_file|workspace_cleanup_temp_file)/i;

export function isScreenshotOrDisposableQaPrompt(promptText?: string | null): boolean {
  if (!promptText || !promptText.trim()) return false;
  return SCREENSHOT_OR_DISPOSABLE_QA_RE.test(promptText);
}

/**
 * Opt-out patterns for focused external coding mode: whenever the owner asks for
 * Keyline-native workbench capabilities (micro-tools, plugins, partners, connectors,
 * browser, wiki, schedules, team delegation, office artifacts, Apple apps, etc.),
 * keep the full Layer-1 host MCP catalog & full autonomy protocol active.
 */
const HOST_WORKFLOW_INTENT_RE = new RegExp(
  [
    // Micro-tools, plugins, packs, UI cards
    "(?:小工具|台账工具|工具箱|工具面板|插件包|插件市场|套装|micro[ _-]?tool|ktool|kplugin|kpack|a2ui|keyline-card|keyline_render_tool|keyline_run_tool)",
    // Partners, channels, connectors, external platforms
    "(?:(?:新建|创建|配置|修改|新增).{0,14}伙伴|伙伴.{0,8}(?:引擎|模型|技能|权限)|切换.{0,6}引擎|接入飞书|接入钉钉|接入企微|绑定机器人|外部\\s*mcp|飞书|钉钉|企微|企业微信|微信群|slack|discord|telegram|reddit|github\\s*(?:issue|pr|pull|repo|仓库)|feishu|connector|partner)",
    // Browser & web URLs
    "(?:内置浏览器|侧边栏浏览器|打开网页|浏览器打开|访问网页|网页截图|帮我登录|https?://)",
    // Project Wiki / ADR / knowledge base / office documents & deliverables
    "(?:项目\\s*wiki|知识库|project_wiki|adr|沉淀文档|导出.{0,6}(?:ppt|word|excel|pdf|docx|xlsx)|做一份.{0,6}(?:ppt|汇报|简报|报告|纪要|表格)|artifact_publish|artifact_materialize)",
    // Automations, schedules, watchers, async wakeups, staged actions
    "(?:定时任务|每天|每周|每月|工作日|监听目录|目录监听|网页监听|自动提醒|自动复检|cron|schedule|watcher|wakeup_watch|action_stage)",
    // Multi-agent team orchestration & independent verification
    "(?:转派|分派|交接给|派给|让.{1,10}(?:伙伴|专家|同事)|独立复核|独立评审|从头独立评估|team_handoff|team_plan_subtasks|independent_verify)",
    // Apple apps & channel history search
    "(?:苹果日历|apple\\s*(?:calendar|mail|reminders)|日历提醒|提醒事项|聊天记录|历史消息|channel_history)",
  ].join("|"),
  "i",
);

const CODING_INTENT_RE = new RegExp(
  [
    "(?:代码|源码|函数|方法|类|接口|模块|组件|脚本|报错|错误|异常|堆栈|崩溃|卡顿|性能|内存|修一下|修复|改一下|修改|改造|重构|实现|新增|加上|补上|补充|优化|排查|定位|调试|审查|评审|review|单测|单元测试|集成测试|测试|构建|编译|打包|类型|分支|提交|合并|冲突|工作树|依赖|配置)",
    "(?:\\b(?:code|bug|fix|debug|refactor|implement|patch|diff|git|commit|branch|worktree|merge|rebase|cherry-pick|test|unit\\s*test|spec|build|compile|bundle|typecheck|lint|format|tsc|eslint|vitest|jest|pytest|cargo|rustc|go\\s+test|npm|pnpm|yarn|bun|sql|schema|migration|api|rpc|cli|acp|mcp|sdk|regex|css|html|dom|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|sh)\\b)",
    "(?:(?:src|packages|apps|libs|scripts|tests|crates|cmd|internal)/[\\w./-]+)",
    "(?:\\.[a-z0-9]{1,5}\\b(?=.*(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cpp|h|hpp|css|scss|html|json|yaml|yml|toml|sql|sh|md)))",
  ].join("|"),
  "i",
);

export function hasGitMarkerInDir(cwd?: string | null): boolean {
  if (!cwd || !cwd.trim()) return false;
  try {
    return existsSync(join(cwd, ".git"));
  } catch {
    return false;
  }
}

export interface DetectFocusedExternalCodingInput {
  builtin: boolean;
  supportsMcp: boolean;
  localOwner: boolean;
  automated: boolean;
  privateChatTaskRouting: boolean;
  isStandaloneGreeting: boolean;
  hasAttachments: boolean;
  isMatterFanoutTurn: boolean;
  isRelayTurn: boolean;
  hasExplicitHostToolset: boolean;
  hasProjectOrGitWorkspace: boolean;
  promptText: string;
}

/**
 * Determines whether an external CLI / ACP turn is a focused local coding / engineering run
 * that benefits from lean host prompts and deferred non-coding Layer-1 MCP schemas
 * (still 100% accessible on demand through `keyline_toolset_help/read/exec`).
 */
export function detectFocusedExternalCodingRun(input: DetectFocusedExternalCodingInput): boolean {
  if (
    input.builtin
    || !input.supportsMcp
    || !input.localOwner
    || input.automated
    || input.privateChatTaskRouting
    || input.isStandaloneGreeting
    || input.hasAttachments
    || input.isMatterFanoutTurn
    || input.isRelayTurn
    || input.hasExplicitHostToolset
  ) {
    return false;
  }
  const text = input.promptText.trim();
  if (!text) return false;
  if (HOST_WORKFLOW_INTENT_RE.test(text)) return false;
  return input.hasProjectOrGitWorkspace || CODING_INTENT_RE.test(text);
}
