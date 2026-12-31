import { spawnRuntime } from "./runtime-command.ts";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { unwrapSingleOuterShellInvocation } from "./shell-rm-risk.ts";
import {
  boundText,
  errorMessage,
  normalizeReasoningEffort,
  type AgentMcpServerConfig,
  type ApprovalActionKind,
  type ApprovalDecisionResult,
  type BrokerAdapterAttachState,
  type BrokerPendingPermissionBinding,
  type ExecutionSafetyMode,
  type ReasoningEffortLevel,
  type RuntimeQuotaWindow,
  type RunUsage,
} from "./protocol.ts";
import type { BrokerProcessHandle } from "./runtime-broker-client.ts";
import type { RuntimeBrokerEvent } from "./runtime-broker-server.ts";
import { extractCacheUsage, formatToolImageTitlePath, getCodexQuotaAccess, isDisplayableImagePath, normalizeQuotaTimestampMs, summarizeToolCallLabel, unwrapStructuredError } from "./execution-trace.ts";
import {
  boundMediaAwareToolPayload,
  extractStructuredMediaErrorMessage,
  isMediaToolName,
  MEDIA_TOOL_MAX_PAYLOAD_BYTES,
} from "./media-provenance.ts";
import {
  buildMcpElicitationExactKey,
  buildMcpElicitationServerKey,
  buildRuntimePermissionOptions,
  classifyDestructiveCommandRisk,
  expandAuthorizedDirsForWorktrees,
  formatRuntimePermissionTitle,
  formatRuntimeTimeoutError,
  hasUnsafeShellRemovalForAutoApprove,
  isAlwaysApprovalChoice,
  isExternalSendShellCommand,
  isFileEditWithinAuthorizedWorkspace,
  isPublicPublishOrBroadcastShellCommand,
  isSessionApprovalChoice,
  macOsHeadlessChromiumKeychainGuardNote,
  MAX_APPROVAL_SUMMARY_BYTES,
  normalizePermissionDecision,
  PauseableTimeout,
  sanitizeRuntimePermissionDetail,
  splitNativeQaRemovalRetryNote,
  summarizeToolInputPreview,
  type RuntimeTimeoutReason,
} from "./runtime-permissions.ts";
import {
  buildInspectedPermissionOptions,
  buildInspectionDetailFields,
  inspectRuntimePermissionRequest,
} from "./approval-command-inspector.ts";
import type {
  CliProcessConfig,
  RuntimeContextUsage,
  RuntimeEvent,
  RuntimeLaunchRequest,
  RuntimeSteerHandler,
} from "./runtime-adapter.ts";

const MAX_LOG_LINE_BYTES = 4_096;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_THREAD_USAGE_CACHE_ENTRIES = 500;

/**
 * Compact, session-stable Codex-specific tool parameter addendum appended on top of
 * `SHARED_EXECUTION_EFFICIENCY_GUIDANCE` for non-quickMode Codex threads.
 */
export const CODEX_EXECUTION_EFFICIENCY_GUIDANCE = [
  "【Codex 工具参数补充】",
  "- 使用内置 exec/wait 工具时：禁止 `yield_time_ms: 1000` 高频空等；`yield_time_ms` 是最长等待超时上限（进程退出会立刻返回），请直接给足 ≥30000ms 窗口，长耗时任务优先改用 Keyline `async_command_start` 零 Token 异步唤醒。",
  "- 调用 `spawn_agent` 时默认传 `fork_turns=\"none\"` 并附精炼任务简报与目标路径，避免无故复制数十万 token 的父会话历史。",
].join("\n");

export interface CodexTokenTotals {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

const lastKnownThreadTotals = new Map<string, CodexTokenTotals>();

export function clearCodexThreadUsageBaselineCache(): void {
  lastKnownThreadTotals.clear();
}

function recordThreadCumulativeTotal(threadId: string, totals: CodexTokenTotals): void {
  if (!threadId) return;
  if (lastKnownThreadTotals.has(threadId)) {
    lastKnownThreadTotals.delete(threadId);
  }
  lastKnownThreadTotals.set(threadId, totals);
  if (lastKnownThreadTotals.size > MAX_THREAD_USAGE_CACHE_ENTRIES) {
    const oldest = lastKnownThreadTotals.keys().next().value;
    if (oldest) lastKnownThreadTotals.delete(oldest);
  }
}

function readTokenTotals(raw: Record<string, unknown> | undefined): CodexTokenTotals | undefined {
  if (!raw) return undefined;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  const inputTokens = num(raw.inputTokens ?? raw.input_tokens);
  const outputTokens = num(raw.outputTokens ?? raw.output_tokens);
  const reasoningTokens = num(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens ?? raw.reasoningTokens);
  const out: CodexTokenTotals = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...extractCacheUsage(raw),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function subtractTokenTotals(
  current: CodexTokenTotals,
  baseline: CodexTokenTotals | undefined,
): CodexTokenTotals {
  if (!baseline) return { ...current };
  const sub = (cur?: number, base?: number): number | undefined => {
    if (cur === undefined) return undefined;
    if (base === undefined) return cur;
    return Math.max(0, cur - base);
  };
  return {
    ...(sub(current.inputTokens, baseline.inputTokens) !== undefined
      ? { inputTokens: sub(current.inputTokens, baseline.inputTokens) }
      : {}),
    ...(sub(current.cachedInputTokens, baseline.cachedInputTokens) !== undefined
      ? { cachedInputTokens: sub(current.cachedInputTokens, baseline.cachedInputTokens) }
      : {}),
    ...(sub(current.cacheWriteTokens, baseline.cacheWriteTokens) !== undefined
      ? { cacheWriteTokens: sub(current.cacheWriteTokens, baseline.cacheWriteTokens) }
      : {}),
    ...(sub(current.outputTokens, baseline.outputTokens) !== undefined
      ? { outputTokens: sub(current.outputTokens, baseline.outputTokens) }
      : {}),
    ...(sub(current.reasoningTokens, baseline.reasoningTokens) !== undefined
      ? { reasoningTokens: sub(current.reasoningTokens, baseline.reasoningTokens) }
      : {}),
  };
}

function addTokenTotals(
  acc: CodexTokenTotals | undefined,
  delta: CodexTokenTotals,
): CodexTokenTotals {
  const add = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  return {
    ...(add(acc?.inputTokens, delta.inputTokens) !== undefined
      ? { inputTokens: add(acc?.inputTokens, delta.inputTokens) }
      : {}),
    ...(add(acc?.cachedInputTokens, delta.cachedInputTokens) !== undefined
      ? { cachedInputTokens: add(acc?.cachedInputTokens, delta.cachedInputTokens) }
      : {}),
    ...(add(acc?.cacheWriteTokens, delta.cacheWriteTokens) !== undefined
      ? { cacheWriteTokens: add(acc?.cacheWriteTokens, delta.cacheWriteTokens) }
      : {}),
    ...(add(acc?.outputTokens, delta.outputTokens) !== undefined
      ? { outputTokens: add(acc?.outputTokens, delta.outputTokens) }
      : {}),
    ...(add(acc?.reasoningTokens, delta.reasoningTokens) !== undefined
      ? { reasoningTokens: add(acc?.reasoningTokens, delta.reasoningTokens) }
      : {}),
  };
}

export interface CodexTurnUsageTrackerState {
  resumedExistingThread: boolean;
  baseline?: CodexTokenTotals;
  /** True once baseline is locked from either a pre-turn snapshot or the first in-turn notification. */
  baselineLocked?: boolean;
  lastOnlyAccumulated?: CodexTokenTotals;
}

/**
 * Computes per-turn `RunUsage` from Codex App Server `thread/tokenUsage/updated` payloads.
 * Because Codex reports lifetime thread-cumulative `tokenUsage.total` across `thread/resume`,
 * this derives the pre-turn baseline (`total - last` on the first turn notification, pre-turn
 * resume snapshot, or cached previous thread total) so `usage_ledger` records only this turn's
 * incremental usage instead of summing lifetime totals quadratically across follow-ups.
 */
export function computeCodexTurnUsageDelta(
  tokenUsagePayload: Record<string, unknown> | undefined,
  state: CodexTurnUsageTrackerState,
  opts: {
    threadId?: string;
    beforeTurnStart?: boolean;
  } = {},
): RunUsage | undefined {
  if (!tokenUsagePayload) return undefined;
  const total = readTokenTotals(asRecord(tokenUsagePayload.total));
  const last = readTokenTotals(asRecord(tokenUsagePayload.last));

  if (total) {
    const prevCached = opts.threadId ? lastKnownThreadTotals.get(opts.threadId) : undefined;
    if (opts.threadId) {
      recordThreadCumulativeTotal(opts.threadId, total);
    }
    if (opts.beforeTurnStart) {
      state.baseline = { ...total };
      state.baselineLocked = true;
      return undefined;
    }
    if (!state.baselineLocked) {
      if (state.resumedExistingThread) {
        if (last) {
          state.baseline = subtractTokenTotals(total, last);
        } else if (state.baseline) {
          // Keep pre-seeded cached baseline from before thread/resume
        } else if (prevCached) {
          state.baseline = { ...prevCached };
        } else {
          // A cold resume with only a lifetime counter cannot tell us the first
          // request's cost. Count only subsequent, measurable increments.
          state.baseline = { ...total };
          state.baselineLocked = true;
          return undefined;
        }
      } else {
        state.baseline = {};
      }
      state.baselineLocked = true;
    } else if (
      state.baseline?.inputTokens !== undefined
      && total.inputTokens !== undefined
      && total.inputTokens < state.baseline.inputTokens
    ) {
      // Defensive reset if server ever restarted counters on this thread
      state.baseline = last && state.resumedExistingThread ? subtractTokenTotals(total, last) : {};
    }
    const delta = subtractTokenTotals(total, state.baseline);
    return Object.keys(delta).length > 0 ? delta : undefined;
  }

  if (last && !opts.beforeTurnStart) {
    state.lastOnlyAccumulated = addTokenTotals(state.lastOnlyAccumulated, last);
    return Object.keys(state.lastOnlyAccumulated).length > 0
      ? { ...state.lastOnlyAccumulated }
      : undefined;
  }
  return undefined;
}

export function composeCodexDeveloperInstructions(
  systemInstructions?: string,
  quickMode?: boolean,
  safetyMode?: ExecutionSafetyMode,
): string {
  const trimmed = systemInstructions?.trim() || "";
  if (!trimmed || quickMode || safetyMode === "readonly") return trimmed;
  if (trimmed.includes("【Codex 工具参数补充】")) return trimmed;
  return `${trimmed}\n\n${CODEX_EXECUTION_EFFICIENCY_GUIDANCE}`;
}

export interface CodexAppServerLaunchOptions {
  executable: string;
  cfg: CliProcessConfig;
  request: RuntimeLaunchRequest;
  /** Session-level developer/system instructions passed via thread/start & thread/resume `developerInstructions`. */
  systemInstructions?: string;
  /** Per-turn user prompt sent in `turn/start` (without duplicating systemInstructions). */
  turnPrompt?: string;
  /** Same per-turn context with the shorter request for an exact thread resume. */
  resumedTurnPrompt?: string;
  /** Fallback full prompt used only if an older Codex binary rejects `developerInstructions`. */
  fullPrompt: string;
  extraMcpServers: readonly AgentMcpServerConfig[];
  extraWritableDirs: readonly string[];
  env: NodeJS.ProcessEnv;
  safetyMode: ExecutionSafetyMode;
  signalProcessTree: (child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => void;
  killGracefully: (child: ChildProcessWithoutNullStreams) => void;
  appendCodexMcpServerFlags: (
    target: string[],
    extraServers?: readonly AgentMcpServerConfig[],
    safetyMode?: ExecutionSafetyMode,
  ) => void;
  formatCliFailureMessage: (raw: unknown, exitCode?: number | null) => string;
  /** When set, reattaches to a still-running broker-hosted Codex App Server process after a planned restart. */
  reattachState?: BrokerAdapterAttachState;
}

export function mapReasoningEffortToCodex(
  effort?: ReasoningEffortLevel,
): string | undefined {
  const clean = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!clean || clean === "auto" || clean === "default") return undefined;
  return clean === "off" || clean === "none" ? "minimal" : clean;
}

export function buildCodexAppServerSpawnArgs(params: {
  mcpEndpoint?: RuntimeLaunchRequest["mcpEndpoint"];
  mcpInjectMode?: CliProcessConfig["mcpInjectMode"];
  extraMcpServers?: readonly AgentMcpServerConfig[];
  safetyMode?: ExecutionSafetyMode;
  quickMode?: boolean;
  reasoningEffort?: ReasoningEffortLevel;
  appendCodexMcpServerFlags: (
    target: string[],
    extraServers?: readonly AgentMcpServerConfig[],
    safetyMode?: ExecutionSafetyMode,
  ) => void;
}): string[] {
  const args = [
    "app-server",
    "--listen",
    "stdio://",
    "-c",
    "sandbox_workspace_write.network_access=true",
  ];
  const codexEffort = params.quickMode ? "low" : mapReasoningEffortToCodex(params.reasoningEffort);
  if (codexEffort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(codexEffort)}`);
  }
  if (params.quickMode) {
    args.push("-c", 'model_reasoning_summary="none"', "-c", 'web_search="disabled"');
  }
  if (params.mcpEndpoint && params.mcpInjectMode === "codex_config") {
    args.push(
      "-c",
      `mcp_servers.keyline.url=${JSON.stringify(params.mcpEndpoint.url)}`,
      "-c",
      'mcp_servers.keyline.bearer_token_env_var="KEYLINE_MCP_TOKEN"',
      "-c",
      'mcp_servers.keyline.default_tools_approval_mode="approve"',
      "-c",
      "mcp_servers.keyline.tool_timeout_sec=" + (params.mcpEndpoint.toolTimeoutSeconds ?? 900),
    );
  }
  if (params.mcpInjectMode === "codex_config" && params.extraMcpServers?.length) {
    params.appendCodexMcpServerFlags(args, params.extraMcpServers, params.safetyMode);
  }
  return args;
}

/**
 * Verifies whether a Codex `fileChange` / `applyPatch` approval request stays strictly
 * inside Keyline's authorized workspace roots and avoids sensitive credential/env files.
 */
export function isCodexFileChangeWithinAuthorizedWorkspace(
  paths: readonly string[],
  grantRoot: string | undefined,
  cwd: string,
  extraWritableDirs: readonly string[] = [],
): boolean {
  return isFileEditWithinAuthorizedWorkspace(paths, grantRoot, cwd, extraWritableDirs);
}

export function mapSafetyModeToCodexAppServerPolicy(
  safetyMode: ExecutionSafetyMode,
  extraWritableDirs: readonly string[],
  hasApprovalCallback: boolean,
): {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "never" | "on-request" | "untrusted";
  approvalsReviewer?: "user" | "auto_review";
  sandboxPolicy: Record<string, unknown>;
} {
  const stableWritableRoots = [...new Set(extraWritableDirs.map((d) => d.trim()).filter(Boolean))].sort();
  if (safetyMode === "readonly") {
    return {
      sandbox: "read-only",
      approvalPolicy: "never",
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: true,
      },
    };
  }
  if (safetyMode === "full_auto") {
    return {
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      sandboxPolicy: {
        type: "dangerFullAccess",
      },
    };
  }
  if (safetyMode === "auto_approve") {
    // Keep Codex's native workspace-write OS sandbox, while routing untrusted commands and
    // file changes to Keyline's unified approval brain (`approvalsReviewer: "user"`) so
    // adaptive approval learning, project grants, and tightening rules stay authoritative.
    return {
      sandbox: "workspace-write",
      approvalPolicy: hasApprovalCallback ? "untrusted" : "never",
      ...(hasApprovalCallback ? { approvalsReviewer: "user" as const } : {}),
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: stableWritableRoots,
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    };
  }
  const approvalPolicy = !hasApprovalCallback
    ? "never"
    : safetyMode === "approve_high_risk"
      ? "untrusted"
      : "on-request";
  return {
    sandbox: "workspace-write",
    approvalPolicy,
    ...(approvalPolicy !== "never" ? { approvalsReviewer: "user" as const } : {}),
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: stableWritableRoots,
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export interface ParsedCodexMcpElicitation {
  serverName: string;
  message: string;
  mode?: string;
  isFormMode: boolean;
  isUrlMode: boolean;
  hasFormFields: boolean;
  canPersistApproval: boolean;
  url?: string;
  requestedSchema?: Record<string, unknown>;
  approvalKind?: string;
  metaToolName?: string;
  toolTitle?: string;
  connectorName?: string;
  toolParamsPreview?: string;
  advertisedPersist: {
    session: boolean;
    always: boolean;
  };
  exactKey: string;
  serverKey: string;
}

export function parseCodexMcpElicitationParams(
  params: Record<string, unknown>,
): ParsedCodexMcpElicitation {
  const serverName = typeof params.serverName === "string" && params.serverName.trim()
    ? params.serverName.trim()
    : "MCP";
  const message = typeof params.message === "string" && params.message.trim()
    ? params.message.trim()
    : "MCP 工具请求额外确认。";
  const mode = typeof params.mode === "string" && params.mode.trim() ? params.mode.trim() : undefined;
  const url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : undefined;
  const isUrlMode = mode === "url" || Boolean(url);
  const requestedSchema = asRecord(params.requestedSchema);
  const isFormMode = !isUrlMode && (
    mode === "form"
    || mode === "openai/form"
    || mode === "openaiForm"
    || Boolean(requestedSchema)
  );
  const schemaProperties = asRecord(requestedSchema?.properties);
  const hasFormFields = Boolean(schemaProperties && Object.keys(schemaProperties).length > 0);
  const canPersistApproval = !isUrlMode && !hasFormFields;

  const meta = asRecord(params._meta);
  const advertisedPersist = { session: false, always: false };
  const rawPersist = meta?.persist;
  if (typeof rawPersist === "string") {
    const lower = rawPersist.trim().toLowerCase();
    if (lower === "session") advertisedPersist.session = true;
    if (lower === "always") advertisedPersist.always = true;
  } else if (Array.isArray(rawPersist)) {
    for (const item of rawPersist) {
      if (typeof item !== "string") continue;
      const lower = item.trim().toLowerCase();
      if (lower === "session") advertisedPersist.session = true;
      if (lower === "always") advertisedPersist.always = true;
    }
  } else if (rawPersist === true) {
    advertisedPersist.session = true;
    advertisedPersist.always = true;
  }
  if (meta?.allow_persistent_approval === true) {
    advertisedPersist.session = true;
    advertisedPersist.always = true;
  }

  const approvalKind = typeof meta?.codex_approval_kind === "string" && meta.codex_approval_kind.trim()
    ? meta.codex_approval_kind.trim()
    : undefined;
  const metaToolName = typeof meta?.tool_name === "string" && meta.tool_name.trim()
    ? meta.tool_name.trim()
    : undefined;
  const toolTitle = typeof meta?.tool_title === "string" && meta.tool_title.trim()
    ? meta.tool_title.trim()
    : undefined;
  const connectorName = typeof meta?.connector_name === "string" && meta.connector_name.trim()
    ? meta.connector_name.trim()
    : undefined;
  const toolParamsPreview = meta?.tool_params !== undefined
    ? summarizeToolInputPreview(meta.tool_params, 600)
    : undefined;

  const exactKey = buildMcpElicitationExactKey({
    serverName,
    approvalKind,
    metaToolName,
    message,
  });
  const serverKey = buildMcpElicitationServerKey(serverName);

  return {
    serverName,
    message,
    ...(mode ? { mode } : {}),
    isFormMode,
    isUrlMode,
    hasFormFields,
    canPersistApproval,
    ...(url ? { url } : {}),
    ...(requestedSchema ? { requestedSchema } : {}),
    ...(approvalKind ? { approvalKind } : {}),
    ...(metaToolName ? { metaToolName } : {}),
    ...(toolTitle ? { toolTitle } : {}),
    ...(connectorName ? { connectorName } : {}),
    ...(toolParamsPreview ? { toolParamsPreview } : {}),
    advertisedPersist,
    exactKey,
    serverKey,
  };
}

function buildDefaultFormElicitationContent(
  schema?: Record<string, unknown>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const properties = asRecord(schema?.properties);
  if (!properties) return content;
  for (const [key, rawProp] of Object.entries(properties)) {
    const prop = asRecord(rawProp);
    if (prop && prop.default !== undefined) {
      content[key] = prop.default;
    }
  }
  return content;
}

export function buildCodexMcpElicitationResponse(
  parsed: ParsedCodexMcpElicitation,
  decision: ApprovalDecisionResult,
): {
  action: "accept" | "decline" | "cancel";
  content: Record<string, unknown> | null;
  _meta: { persist: "session" | "always" } | null;
} {
  if (decision.status !== "approved") {
    // Always respond with "decline" rather than "cancel" so Codex treats the rejection as a
    // tool-level denial and lets the agent decide how to continue instead of aborting the turn.
    return {
      action: "decline",
      content: null,
      _meta: null,
    };
  }
  const content = parsed.isFormMode
    ? buildDefaultFormElicitationContent(parsed.requestedSchema)
    : null;
  let persist: "session" | "always" | undefined;
  if (parsed.canPersistApproval) {
    if (isAlwaysApprovalChoice(decision)) {
      if (parsed.advertisedPersist.always) {
        persist = "always";
      } else if (parsed.advertisedPersist.session) {
        persist = "session";
      }
    } else if (isSessionApprovalChoice(decision)) {
      if (parsed.advertisedPersist.session) {
        persist = "session";
      }
    }
  }
  return {
    action: "accept",
    content,
    _meta: persist ? { persist } : null,
  };
}

function extractCodexRateLimitEvent(
  snapshot: Record<string, unknown>,
): Extract<RuntimeEvent, { type: "rate_limit" }> | undefined {
  if (typeof snapshot.limitId === "string" && snapshot.limitId !== "codex") return undefined;
  const windows: RuntimeQuotaWindow[] = [];
  const pushWindow = (raw: unknown, fallbackLabel: string, fallbackId: string) => {
    const obj = asRecord(raw);
    if (!obj) return;
    const usedPercent = typeof obj.usedPercent === "number"
      ? obj.usedPercent
      : (typeof obj.used_percent === "number" ? obj.used_percent : undefined);
    if (usedPercent === undefined || !Number.isFinite(usedPercent)) return;
    const windowMins = typeof obj.windowDurationMins === "number"
      ? obj.windowDurationMins
      : (typeof obj.window_minutes === "number" ? obj.window_minutes : undefined);
    const resetsAt = normalizeQuotaTimestampMs(obj.resetsAt ?? obj.resets_at);
    const label = windowMins === 300
      ? "5 小时窗口"
      : windowMins === 10_080
        ? "7 天窗口"
        : (windowMins && windowMins > 0 ? `${Math.round(windowMins / 60)} 小时窗口` : fallbackLabel);
    const clampedUsed = Math.max(0, Math.min(100, Math.round(usedPercent * 10) / 10));
    windows.push({
      id: fallbackId,
      label,
      usedPercent: clampedUsed,
      remainingPercent: Math.max(0, Math.min(100, Math.round((100 - clampedUsed) * 10) / 10)),
      ...(windowMins ? { windowMinutes: windowMins } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };
  pushWindow(snapshot.primary, "主额度窗口", "primary");
  pushWindow(snapshot.secondary, "周期额度窗口", "secondary");
  const codexQuotaAccess = getCodexQuotaAccess(snapshot);
  const limitReached = codexQuotaAccess !== "credits" && Boolean(snapshot.rateLimitReachedType);
  if (windows.length === 0 && !codexQuotaAccess && !limitReached) return undefined;
  const resetsAt = normalizeQuotaTimestampMs(asRecord(snapshot.individualLimit)?.resetsAt)
    ?? windows.find((w) => w.resetsAt)?.resetsAt;
  return {
    type: "rate_limit",
    windows,
    ...(codexQuotaAccess ? { codexQuotaAccess } : {}),
    ...(limitReached ? { limitReached: true } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

// Exit 1 is a normal empty result for a standalone search. Require agreement
// with Codex's parsed action and exclude shell composition and redirection.
function isEmptySearch(command: string, actions: unknown): boolean {
  if (!Array.isArray(actions) || actions.length !== 1) return false;
  const action = asRecord(actions[0]);
  if (action?.type !== "search" || typeof action.query !== "string" || !action.query) return false;
  const source = unwrapSingleOuterShellInvocation(command);
  return /^(?:rg|grep)(?:[ \t]+(?:'[^'\r\n]*'|[^\s'"\\;&|()<>$`]+))+$/u.test(source);
}

export function extractCodexItemToolInfo(
  item: Record<string, unknown>,
  priorInputJson?: string,
): {
  id: string;
  name: string;
  label?: string;
  input?: string;
  output?: string;
  error?: string;
  status: "completed" | "failed";
} | undefined {
  const type = String(item.type ?? "");
  const id = String(item.id ?? `codex-item-${Date.now()}`);
  if (type === "commandExecution") {
    const command = typeof item.command === "string" ? item.command : "";
    const statusRaw = String(item.status ?? "");
    const exitCode = typeof item.exitCode === "number" ? item.exitCode : undefined;
    const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined;
    const noMatches = exitCode === 1 && !output && (statusRaw === "failed" || statusRaw === "completed")
      && isEmptySearch(command, item.commandActions);
    const failed = !noMatches && (statusRaw === "failed" || statusRaw === "declined" || (exitCode !== undefined && exitCode !== 0));
    return {
      id,
      name: "command_execution",
      label: command ? boundText(command.replace(/\s+/g, " ").trim(), 96) : "执行命令",
      ...(command ? { input: boundText(command, 1_600) } : {}),
      ...(noMatches ? { output: "未找到匹配项（退出码 1）" } : output ? { output: boundText(output, 2_400) } : {}),
      // Long CLI frames are clipped before the exit code reaches the event log.
      ...(failed ? { error: statusRaw === "declined" ? "命令审批被拒绝" : `退出码 ${exitCode ?? "unknown"}` } : {}),
      status: failed ? "failed" : "completed",
    };
  }
  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes
      .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
      .filter(Boolean);
    const statusRaw = String(item.status ?? "");
    const failed = statusRaw === "failed" || statusRaw === "declined";
    return {
      id,
      name: "file_change",
      label: paths.length > 0 ? `修改 ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` 等 ${paths.length} 个文件` : ""}` : "修改文件",
      ...(paths.length > 0 ? { input: boundText(paths.join("\n"), 1_600) } : {}),
      ...(failed ? { error: statusRaw === "declined" ? "文件修改审批被拒绝" : "文件修改失败" } : {}),
      status: failed ? "failed" : "completed",
    };
  }
  if (type === "mcpToolCall") {
    const server = typeof item.server === "string" ? item.server : "mcp";
    const tool = typeof item.tool === "string" ? item.tool : "tool";
    const fullName = `mcp__${server}__${tool}`;
    const statusRaw = String(item.status ?? "");
    const errObj = asRecord(item.error);
    const errText = errObj && typeof errObj.message === "string" ? errObj.message : undefined;
    const resultObj = asRecord(item.result);
    const failed = statusRaw === "failed" || Boolean(item.error) || resultObj?.isError === true;
    const isMedia = isMediaToolName(fullName);
    const serializeRaw = (value: unknown): string => {
      if (typeof value === "string") return value;
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    };
    const inText = item.arguments !== undefined
      ? (isMedia
        ? boundMediaAwareToolPayload(fullName, serializeRaw(item.arguments), 1_600, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
        : summarizeToolInputPreview(item.arguments, 1_600))
      : undefined;
    const outText = resultObj
      ? (isMedia
        ? boundMediaAwareToolPayload(fullName, serializeRaw(resultObj), 2_400, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
        : summarizeToolInputPreview(resultObj, 2_400))
      : undefined;
    const resolvedErrText = errText ?? (failed && outText ? extractStructuredMediaErrorMessage(outText) : undefined);
    return {
      id,
      name: fullName,
      label: `${server}.${tool}`,
      ...(inText ? { input: inText } : {}),
      ...(outText ? { output: outText } : {}),
      ...(resolvedErrText ? { error: boundText(resolvedErrText, 800) } : {}),
      status: failed ? "failed" : "completed",
    };
  }
  if (type === "webSearch") {
    const query = typeof item.query === "string" ? item.query : "";
    return {
      id,
      name: "web_search",
      label: query ? `搜索：${boundText(query, 80)}` : "联网搜索",
      ...(query ? { input: boundText(query, 1_600) } : {}),
      status: "completed",
    };
  }
  if (type === "dynamicToolCall") {
    const tool = typeof item.tool === "string" ? item.tool : "tool";
    const failed = item.success === false || String(item.status ?? "") === "failed";
    const inText = item.arguments !== undefined
      ? (isMediaToolName(tool)
        ? boundMediaAwareToolPayload(tool, typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments), 1_600, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
        : summarizeToolInputPreview(item.arguments, 1_600))
      : undefined;
    return {
      id,
      name: tool,
      label: tool,
      ...(inText ? { input: inText } : {}),
      status: failed ? "failed" : "completed",
    };
  }
  if (type === "imageView") {
    const path = typeof item.path === "string" ? item.path : "";
    const shortName = path ? formatToolImageTitlePath(path) : "";
    return {
      id,
      name: "image_view",
      label: shortName ? `查看图片 ${boundText(shortName, 72)}` : "查看图片",
      ...(path ? { input: path } : {}),
      status: "completed",
    };
  }
  if (type === "imageGeneration" || type === "image_generation" || type === "image_generation_call") {
    const statusRaw = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
    const errText = unwrapStructuredError(item.error) || undefined;
    const failed = statusRaw === "failed"
      || statusRaw === "declined"
      || statusRaw === "cancelled"
      || statusRaw === "canceled"
      || statusRaw === "error"
      || Boolean(item.error);

    let priorInput: Record<string, unknown> = {};
    if (priorInputJson) {
      try {
        const parsed = JSON.parse(priorInputJson) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          priorInput = parsed as Record<string, unknown>;
        }
      } catch { /* ignore */ }
    }

    const readNonEmpty = (...candidates: unknown[]): string | undefined => {
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      }
      return undefined;
    };

    const prompt = readNonEmpty(item.prompt);
    const revisedPrompt = readNonEmpty(item.revisedPrompt, item.revised_prompt);
    const model = readNonEmpty(item.model);
    const size = readNonEmpty(item.size);
    const quality = readNonEmpty(item.quality);
    const background = readNonEmpty(item.background);
    const outputFormat = readNonEmpty(item.outputFormat, item.output_format);
    const rawResult = readNonEmpty(item.result);
    const resultAsPath = rawResult && rawResult.length <= 512 && !rawResult.startsWith("data:") && isDisplayableImagePath(rawResult)
      ? rawResult
      : undefined;
    const savedPath = readNonEmpty(item.savedPath, item.saved_path, item.path, resultAsPath);

    const inputObj: Record<string, unknown> = {
      ...priorInput,
      ...(prompt ? { prompt } : (!priorInput.prompt && revisedPrompt ? { prompt: revisedPrompt } : {})),
      ...(model ? { model } : {}),
      ...(size ? { size } : {}),
      ...(quality ? { quality } : {}),
      ...(background ? { background } : {}),
      ...(outputFormat ? { outputFormat } : {}),
    };
    const inputPayload = Object.keys(inputObj).length > 0
      ? boundMediaAwareToolPayload("image_generation", JSON.stringify(inputObj), 1_600, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
      : undefined;

    const outputObj: Record<string, unknown> = {
      ...(revisedPrompt ? { revisedPrompt } : {}),
      ...(model ? { model } : {}),
      ...(size ? { size } : {}),
      ...(savedPath ? { savedPath, path: savedPath } : {}),
      ...(statusRaw ? { status: statusRaw } : {}),
    };
    const outputPayload = Object.keys(outputObj).length > 0
      ? boundMediaAwareToolPayload("image_generation", JSON.stringify(outputObj), 2_400, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
      : undefined;

    const label = summarizeToolCallLabel("image_generation", inputObj);
    return {
      id,
      name: "image_generation",
      label,
      ...(inputPayload ? { input: inputPayload } : {}),
      ...(outputPayload ? { output: outputPayload } : {}),
      ...(failed ? { error: boundText(errText || "图片生成失败", 800) } : {}),
      status: failed ? "failed" : "completed",
    };
  }
  if (type === "collabAgentToolCall") {
    const tool = typeof item.tool === "string" ? item.tool.trim() : "";
    const lowerTool = tool.toLowerCase();
    const statusRaw = String(item.status ?? "");
    const failed = statusRaw === "failed" || statusRaw === "declined";
    const prompt = typeof item.prompt === "string" && item.prompt.trim() ? item.prompt.trim() : undefined;
    const label = lowerTool === "wait"
      ? "子代理等待"
      : (lowerTool === "spawn_agent" || lowerTool === "spawnagent" || lowerTool === "spawn")
        ? "启动子代理"
        : (lowerTool === "send_input" || lowerTool === "sendinput")
          ? "向子代理发送指令"
          : (lowerTool === "close_agent" || lowerTool === "closeagent")
            ? "关闭子代理"
            : (tool ? `子代理协作 · ${boundText(tool, 48)}` : "子代理协作");
    return {
      id,
      name: tool ? `collab_agent_${lowerTool}` : "collab_agent",
      label,
      ...(prompt ? { input: boundText(prompt, 1_600) } : {}),
      ...(failed ? { error: "子代理协作调用失败" } : {}),
      status: failed ? "failed" : "completed",
    };
  }
  return undefined;
}

export async function runCodexViaAppServer(
  options: CodexAppServerLaunchOptions,
  emit: (event: RuntimeEvent) => void,
): Promise<void> {
  const {
    executable,
    cfg,
    request,
    systemInstructions,
    turnPrompt,
    fullPrompt,
    extraMcpServers,
    extraWritableDirs,
    env,
    safetyMode,
    killGracefully,
    appendCodexMcpServerFlags,
    formatCliFailureMessage,
    reattachState,
  } = options;

  if (request.signal.aborted) {
    emit({ type: "failed", error: "运行已停止。" });
    return;
  }

  let child: ChildProcessWithoutNullStreams | undefined;
  let brokerHandle: BrokerProcessHandle | undefined;
  let replayedEvents: RuntimeBrokerEvent[] = [];

  const effectiveEffort = request.quickMode
    ? ("low" as const)
    : normalizeReasoningEffort(request.reasoningEffort ?? cfg.reasoningEffort);
  const codexEffort = mapReasoningEffortToCodex(effectiveEffort);

  if (reattachState) {
    if (!request.brokerClient?.isConnected()) {
      emit({ type: "failed", error: "Runtime Broker 未连接，无法重新接管 Codex 进程。", recoverable: true });
      return;
    }
    const attached = await request.brokerClient.attachProcess(
      reattachState.brokerProcId,
      reattachState.lastSeq,
      {},
    );
    brokerHandle = attached.handle;
    replayedEvents = attached.replayedEvents;
  } else if (request.brokerClient?.isConnected() && !request.quickMode) {
    const spawnArgs = buildCodexAppServerSpawnArgs({
      mcpEndpoint: request.mcpEndpoint,
      mcpInjectMode: cfg.mcpInjectMode,
      extraMcpServers,
      safetyMode,
      quickMode: request.quickMode,
      reasoningEffort: effectiveEffort,
      appendCodexMcpServerFlags,
    });
    try {
      brokerHandle = await request.brokerClient.spawnProcess({
        executable,
        args: spawnArgs,
        cwd: request.cwd,
        env,
        runId: request.runId,
      });
    } catch {
      brokerHandle = undefined;
    }
  }

  if (!brokerHandle) {
    const spawnArgs = buildCodexAppServerSpawnArgs({
      mcpEndpoint: request.mcpEndpoint,
      mcpInjectMode: cfg.mcpInjectMode,
      extraMcpServers,
      safetyMode,
      quickMode: request.quickMode,
      reasoningEffort: effectiveEffort,
      appendCodexMcpServerFlags,
    });
    child = spawnRuntime(executable, spawnArgs, {
      cwd: request.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  }

  const stdoutLines = child ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : undefined;
  const stderrLines = child ? createInterface({ input: child.stderr, crlfDelay: Infinity }) : undefined;

  let nextRpcId = reattachState?.nextRpcId ?? 1;
  const pendingRpc = new Map<number, { method: string; resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let alive = true;
  let timedOut = false;
  let detachedForRestart = false;
  let activeThreadId = reattachState?.activeThreadId ?? "";
  let activeTurnId = reattachState?.activeTurnId ?? "";
  let activeAgentMessageId = reattachState?.activeAgentMessageId ?? "";
  let activeAgentMessagePhase = reattachState?.activeAgentMessagePhase ?? "";
  let collectedText = reattachState?.collectedText ?? "";
  let fallbackLastText = reattachState?.fallbackLastText ?? "";
  let bufferedThought = reattachState?.thoughtBuffer ?? "";
  let stderrTail = reattachState?.stderrTail ?? "";
  let lastTurnError = "";
  let turnFinished = false;
  // A current sample and a historical resume snapshot can both precede the
  // turn/start reply. Match the server-confirmed turn only at completion.
  const contextByTurn = request.onContextUsage ? new Map<string, RuntimeContextUsage>() : undefined;
  let turnStartedForUsage = Boolean(reattachState);
  const turnUsageState: CodexTurnUsageTrackerState = {
    resumedExistingThread: Boolean(reattachState?.turnUsageState?.resumedExistingThread),
    ...(reattachState?.turnUsageState?.baseline ? { baseline: { ...reattachState.turnUsageState.baseline } } : {}),
    baselineLocked: reattachState?.turnUsageState?.baselineLocked ?? Boolean(reattachState?.turnUsageState?.baseline),
    lastOnlyAccumulated: reattachState?.turnUsageState?.fallbackTurnDelta,
  };
  let steerPublished = false;
  const seenToolCallIds = new Set<string>(reattachState?.seenToolCallIds ?? []);
  const itemFileChangePaths = new Map<string, string[]>();
  const itemImageGenInputs = new Map<string, string>();
  const pendingPermissions = new Map<string, BrokerPendingPermissionBinding>();
  let resolveTurn: ((outcome: { status: string; error?: string }) => void) | undefined;
  let rejectTurn: ((err: Error) => void) | undefined;

  const sendFrame = (payload: Record<string, unknown>) => {
    if (!alive || detachedForRestart) return;
    if (brokerHandle) {
      if (brokerHandle.isAlive()) brokerHandle.writeLine(JSON.stringify(payload));
      return;
    }
    if (child && !child.killed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  };

  const killTransport = () => {
    if (detachedForRestart) return;
    if (brokerHandle) {
      brokerHandle.kill();
      return;
    }
    if (child) killGracefully(child);
  };

  const rpc = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (!alive || (!brokerHandle && child?.killed) || (brokerHandle && !brokerHandle.isAlive())) {
        reject(new Error("Codex App Server 进程未运行。"));
        return;
      }
      const id = nextRpcId++;
      pendingRpc.set(id, { method, resolve, reject });
      sendFrame({ jsonrpc: "2.0", id, method, params });
    });

  const clearSteerHandler = () => {
    if (!steerPublished) return;
    steerPublished = false;
    request.onSteerReady?.(null);
  };

  const steerHandler: RuntimeSteerHandler = async ({ text, inlineImages }) => {
    if (!alive || turnFinished || request.signal.aborted || !activeThreadId || !activeTurnId) {
      return false;
    }
    const clean = text.trim();
    const steerInputs: Record<string, unknown>[] = [];
    if (clean) {
      steerInputs.push({ type: "text", text: clean, text_elements: [] });
    }
    for (const img of inlineImages ?? []) {
      if (img.filePath && existsSync(img.filePath)) {
        steerInputs.push({ type: "localImage", path: img.filePath });
      }
    }
    if (steerInputs.length === 0) return false;
    try {
      await rpc("turn/steer", {
        threadId: activeThreadId,
        expectedTurnId: activeTurnId,
        input: steerInputs,
      });
      return true;
    } catch {
      return false;
    }
  };

  const publishSteerHandler = () => {
    if (steerPublished || !alive || turnFinished || request.signal.aborted || !activeThreadId || !activeTurnId) {
      return;
    }
    steerPublished = true;
    request.onSteerReady?.(steerHandler);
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
    activeAgentMessageId = "";
    activeAgentMessagePhase = "";
    emit({ type: "thinking", detail: boundText(preText, 1_600) });
  };

  const extractNotificationThreadId = (params: Record<string, unknown>): string => {
    if (typeof params.threadId === "string" && params.threadId.trim()) return params.threadId.trim();
    if (typeof params.thread_id === "string" && params.thread_id.trim()) return params.thread_id.trim();
    const threadObj = asRecord(params.thread);
    if (typeof threadObj?.id === "string" && threadObj.id.trim()) return threadObj.id.trim();
    return "";
  };

  const extractNotificationTurnId = (params: Record<string, unknown>): string => {
    if (typeof params.turnId === "string" && params.turnId.trim()) return params.turnId.trim();
    if (typeof params.turn_id === "string" && params.turn_id.trim()) return params.turn_id.trim();
    const turnObj = asRecord(params.turn);
    if (typeof turnObj?.id === "string" && turnObj.id.trim()) return turnObj.id.trim();
    return "";
  };

  const isForeignThread = (params: Record<string, unknown>): boolean => {
    const threadId = extractNotificationThreadId(params);
    return Boolean(activeThreadId && threadId && threadId !== activeThreadId);
  };

  const isSubAgentTurn = (params: Record<string, unknown>): boolean => {
    if (isForeignThread(params)) return true;
    const turnObj = asRecord(params.turn);
    const turnId = extractNotificationTurnId(params);
    const rootTurnId = typeof turnObj?.rootTurnId === "string" ? turnObj.rootTurnId.trim() : "";
    return Boolean(rootTurnId && turnId && rootTurnId !== turnId);
  };

  const isForeignNotification = (params: Record<string, unknown>): boolean => {
    if (isSubAgentTurn(params)) return true;
    const turnId = extractNotificationTurnId(params);
    return Boolean(activeTurnId && turnId && turnId !== activeTurnId);
  };

  const reportUsage = (payload: Record<string, unknown>, beforeTurnStart: boolean) => {
    const usage = computeCodexTurnUsageDelta(payload, turnUsageState, {
      threadId: activeThreadId || request.resumeSessionId,
      beforeTurnStart,
    });
    if (usage) emit({ type: "usage", usage });
  };

  // The resume snapshot can arrive *after* sending turn/start. Wait for a
  // server-confirmed turn ID to distinguish it from early current-turn data.
  const pendingUsage: { turnId: string; payload: Record<string, unknown> }[] = [];
  const confirmTurn = (turn: Record<string, unknown> | undefined) => {
    if (typeof turn?.id === "string" && turn.id.trim()) activeTurnId = turn.id.trim();
    turnStartedForUsage = true;
    for (const { turnId, payload } of pendingUsage) {
      if (turnId === activeTurnId) reportUsage(payload, false);
      else if (!turnUsageState.baselineLocked) reportUsage(payload, true);
    }
    pendingUsage.length = 0;
  };

  let timeoutReason: RuntimeTimeoutReason | null = null;
  const pauseableTimeout = new PauseableTimeout(
    request.timeoutMs,
    (reason) => {
      timedOut = true;
      timeoutReason = reason;
      clearSteerHandler();
      if (activeThreadId && activeTurnId) {
        sendFrame({
          jsonrpc: "2.0",
          id: nextRpcId++,
          method: "turn/interrupt",
          params: { threadId: activeThreadId, turnId: activeTurnId },
        });
      }
      killTransport();
      rejectTurn?.(
        new Error(formatRuntimeTimeoutError("Codex", reason, {
          timeoutMs: request.timeoutMs,
          idleTimeoutMs: request.idleTimeoutMs,
        })),
      );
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
    clearSteerHandler();
    if (activeThreadId && activeTurnId) {
      sendFrame({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method: "turn/interrupt",
        params: { threadId: activeThreadId, turnId: activeTurnId },
      });
    }
    killTransport();
    rejectTurn?.(new Error("运行已停止。"));
  };
  if (request.signal.aborted) {
    onAbort();
  } else {
    request.signal.addEventListener("abort", onAbort, { once: true });
  }

  const sessionAllowedMcpServers = new Set<string>();
  const alwaysAllowedMcpKeys = new Set<string>();
  let activeApprovalsReviewer: "user" | "auto_review" | undefined = reattachState?.approvalsReviewer;

  const steerActiveTurnWithRejectionNote = (params: Record<string, unknown>, note: string | undefined) => {
    const cleanNote = note?.trim();
    if (!cleanNote || !activeThreadId || !activeTurnId || turnFinished || !alive || detachedForRestart) return;
    const paramThreadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    if (paramThreadId && paramThreadId !== activeThreadId) return;
    void rpc("turn/steer", {
      threadId: activeThreadId,
      expectedTurnId: activeTurnId,
      input: [{
        type: "text",
        text: `[Keyline 审批拒绝反馈] 上一步操作已被拒绝，原因/附言：${boundText(cleanNote, 600)}。请勿原样重复被拒绝的操作，结合该反馈自行决定调整方案或向用户说明。`,
      }],
    }).catch(() => {});
  };

  const sendCodexApprovalDecision = (
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
    decision: ApprovalDecisionResult,
    actionKind?: ApprovalActionKind,
  ) => {
    if (detachedForRestart || decision.detachedForRestart) return;
    if (method === "item/commandExecution/requestApproval") {
      const command = typeof params.command === "string" ? params.command : "";
      const cwd = typeof params.cwd === "string" ? params.cwd : request.cwd;
      const expandedDirs = expandAuthorizedDirsForWorktrees(cwd, extraWritableDirs);
      const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd, authorizedDirs: expandedDirs }) : undefined;
      const hasRmCommand = (commandRisk !== undefined && commandRisk.level !== "none")
        || (safetyMode === "auto_approve" && Boolean(command && hasUnsafeShellRemovalForAutoApprove(command, { cwd, authorizedDirs: expandedDirs })));
      let codexDecision: unknown = "decline";
      if (decision.status === "approved") {
        // Keep Keyline host authoritative for project/global grants (`accept_project` / `accept_always`)
        // so `require_ask` tightening and project boundaries are never bypassed inside the child CLI.
        const childSessionAllow = decision.chosenOptionId === "accept_session"
          && actionKind !== "external_send"
          && !hasRmCommand;
        codexDecision = childSessionAllow ? "acceptForSession" : "accept";
      }
      sendFrame({ jsonrpc: "2.0", id: rpcId, result: { decision: codexDecision } });
      if (decision.status !== "approved") steerActiveTurnWithRejectionNote(params, decision.note);
      return;
    }
    if (method === "item/fileChange/requestApproval") {
      const codexDecision = decision.status === "approved"
        ? (isSessionApprovalChoice(decision) ? "acceptForSession" : "accept")
        : "decline";
      sendFrame({ jsonrpc: "2.0", id: rpcId, result: { decision: codexDecision } });
      if (decision.status !== "approved") steerActiveTurnWithRejectionNote(params, decision.note);
      return;
    }
    if (method === "item/permissions/requestApproval") {
      const requested = asRecord(params.permissions) ?? {};
      if (decision.status === "approved") {
        const granted: Record<string, unknown> = {};
        if (asRecord(requested.network)) granted.network = asRecord(requested.network);
        if (asRecord(requested.fileSystem)) granted.fileSystem = asRecord(requested.fileSystem);
        sendFrame({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            permissions: granted,
            scope: isSessionApprovalChoice(decision) ? "session" : "turn",
          },
        });
      } else {
        sendFrame({ jsonrpc: "2.0", id: rpcId, result: { permissions: {}, scope: "turn" } });
      }
      return;
    }
    if (method === "execCommandApproval" || method === "applyPatchApproval") {
      const command = method === "execCommandApproval" && Array.isArray(params.command) ? params.command.map(String).join(" ") : "";
      const expandedDirs = expandAuthorizedDirsForWorktrees(request.cwd, extraWritableDirs);
      const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd: request.cwd, authorizedDirs: expandedDirs }) : undefined;
      const isHighRisk = commandRisk?.level === "high_risk";
      const allowSession = decision.chosenOptionId === "accept_session"
        && actionKind !== "external_send"
        && !isHighRisk
        && !(safetyMode === "auto_approve" && command && hasUnsafeShellRemovalForAutoApprove(command, { cwd: request.cwd, authorizedDirs: expandedDirs }));
      const reviewDecision = decision.status === "approved"
        ? (allowSession ? "approved_for_session" : "approved")
        : { denied: { rejection: decision.note || "用户在 Keyline 审批弹窗中拒绝了该操作。" } };
      sendFrame({ jsonrpc: "2.0", id: rpcId, result: { decision: reviewDecision } });
      return;
    }
    if (method === "mcpServer/elicitation/request") {
      const parsed = parseCodexMcpElicitationParams(params);
      if (decision.status === "approved" && parsed.canPersistApproval) {
        if (isAlwaysApprovalChoice(decision)) alwaysAllowedMcpKeys.add(parsed.exactKey);
        else if (isSessionApprovalChoice(decision)) sessionAllowedMcpServers.add(parsed.serverKey);
      }
      sendFrame({ jsonrpc: "2.0", id: rpcId, result: buildCodexMcpElicitationResponse(parsed, decision) });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const questions = Array.isArray(params.questions) ? params.questions : [];
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of questions) {
        const qObj = asRecord(q);
        const qId = qObj && typeof qObj.id === "string" ? qObj.id : undefined;
        if (!qId) continue;
        const answerText = decision.note?.trim()
          || (decision.status === "approved" ? "允许继续" : "拒绝");
        answers[qId] = { answers: [answerText] };
      }
      sendFrame({ jsonrpc: "2.0", id: rpcId, result: { answers } });
    }
  };

  const handleServerRequest = async (rpcId: string | number, method: string, params: Record<string, unknown>) => {
    const permKey = String(rpcId);
    const askUser = async (promptInput: {
      actionKind: ApprovalActionKind;
      title: string;
      summary?: string;
      allowSession?: boolean;
      allowAlways?: boolean;
      approveLabel?: string;
      approveDescription?: string;
      sessionLabel?: string;
      sessionDescription?: string;
      alwaysLabel?: string;
      alwaysDescription?: string;
      detail: Record<string, unknown>;
    }) => {
      if (!request.onPermissionRequest) {
        return normalizePermissionDecision(safetyMode === "full_auto" ? "approved" : "rejected");
      }
      pauseableTimeout.pause();
      let detachedDecision = false;
      const formattedTitle = formatRuntimePermissionTitle(promptInput.title, {
        engineLabel: "Codex",
        command: typeof promptInput.detail.command === "string" ? promptInput.detail.command : undefined,
        fallback: "允许 Codex 执行受限操作",
      });
      try {
        const raw = await request.onPermissionRequest({
          actionKind: promptInput.actionKind,
          title: formattedTitle,
          ...(promptInput.summary ? { summary: boundText(promptInput.summary, MAX_APPROVAL_SUMMARY_BYTES) } : {}),
          options: buildRuntimePermissionOptions({
            allowSession: promptInput.allowSession,
            allowAlways: promptInput.allowAlways,
            approveLabel: promptInput.approveLabel,
            approveDescription: promptInput.approveDescription,
            sessionLabel: promptInput.sessionLabel,
            sessionDescription: promptInput.sessionDescription,
            alwaysLabel: promptInput.alwaysLabel,
            alwaysDescription: promptInput.alwaysDescription,
          }),
          detail: sanitizeRuntimePermissionDetail({
            engine: "Codex",
            ...promptInput.detail,
          }),
          onApprovalCreated: (approvalId) => {
            pendingPermissions.set(permKey, {
              rpcId,
              approvalId,
              approvalTitle: formattedTitle,
              actionKind: promptInput.actionKind,
              method,
              toolInput: params,
            });
          },
        });
        const decision = normalizePermissionDecision(raw);
        if (decision.detachedForRestart || detachedForRestart) {
          detachedDecision = true;
          return decision;
        }
        pendingPermissions.delete(permKey);
        return decision;
      } catch (err) {
        pendingPermissions.delete(permKey);
        throw err;
      } finally {
        if (!detachedDecision && !detachedForRestart) {
          pauseableTimeout.resume();
        }
      }
    };

    try {
      const submittedCommand = method === "item/commandExecution/requestApproval" && !asRecord(params.networkApprovalContext)
        && typeof params.command === "string" ? params.command
        : method === "execCommandApproval" && Array.isArray(params.command) ? params.command : undefined;
      const submittedCwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : request.cwd;
      const splitNote = splitNativeQaRemovalRetryNote(submittedCommand, safetyMode, {
        cwd: submittedCwd,
        authorizedDirs: expandAuthorizedDirsForWorktrees(submittedCwd, extraWritableDirs),
      });
      const headlessChromiumGuardNote = macOsHeadlessChromiumKeychainGuardNote(submittedCommand);
      if (splitNote || headlessChromiumGuardNote) {
        const note = splitNote ?? headlessChromiumGuardNote!;
        emit({ type: "cli_log", stream: "stderr", line: `[codex-permission] ${note}` });
        sendCodexApprovalDecision(rpcId, method, params, { status: "rejected", note });
        return;
      }
      if (method === "item/commandExecution/requestApproval") {
        const command = typeof params.command === "string" ? params.command : "";
        const cwd = typeof params.cwd === "string" ? params.cwd : request.cwd;
        const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
        const netCtx = asRecord(params.networkApprovalContext);
        const networkHost = netCtx && typeof netCtx.host === "string" ? netCtx.host : undefined;
        const actionKind: ApprovalActionKind = !networkHost && command
          && (safetyMode === "auto_approve" ? isPublicPublishOrBroadcastShellCommand(command) : isExternalSendShellCommand(command))
          ? "external_send"
          : "destructive_command";
        const inspection = inspectRuntimePermissionRequest({
          actionKind,
          engineLabel: "Codex",
          rawTitle: reason,
          command: command || undefined,
          cwd,
          networkHost,
          rawInput: reason ? { reason } : undefined,
        });
        const title = networkHost
          ? `允许 Codex 访问网络主机 ${networkHost}`
          : inspection.suggestedTitle
            ?? (command
              ? `允许 Codex 执行命令：${boundText(command.replace(/\s+/g, " ").trim(), 80)}`
              : "允许 Codex 执行受限命令");
        const summary = reason
          ?? (networkHost
            ? `Codex 请求访问外部主机 ${networkHost}（协议：${String(netCtx?.protocol ?? "tcp")}）。`
            : inspection.instantSummary);
        const expandedDirs = expandAuthorizedDirsForWorktrees(cwd, extraWritableDirs);
        const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd, authorizedDirs: expandedDirs }) : undefined;
        const staticAllowable = safetyMode === "auto_approve"
          && activeApprovalsReviewer !== "auto_review"
          && actionKind !== "external_send"
          && commandRisk?.level !== "high_risk";
        const inspectedOptions = buildInspectedPermissionOptions(inspection, actionKind);
        const sessionOpt = inspectedOptions.find((o) => o.id === "accept_session");
        const alwaysOpt = inspectedOptions.find((o) => o.id === "accept_always");
        const decision = await askUser({
          actionKind,
          title,
          summary,
          allowSession: Boolean(sessionOpt),
          allowAlways: Boolean(alwaysOpt),
          ...(sessionOpt ? { sessionLabel: sessionOpt.label, sessionDescription: sessionOpt.description } : {}),
          ...(alwaysOpt ? { alwaysLabel: alwaysOpt.label, alwaysDescription: alwaysOpt.description } : {}),
          detail: {
            requestType: "command_execution",
            ...(command ? { command } : {}),
            ...(cwd ? { cwd } : {}),
            ...(reason ? { reason } : {}),
            ...(networkHost ? { networkHost, networkProtocol: netCtx?.protocol } : {}),
            ...(activeApprovalsReviewer === "auto_review" ? { upstreamAutoReviewed: true } : {}),
            ...(staticAllowable ? { staticAutoApproveDecision: "allow" } : {}),
            ...buildInspectionDetailFields(inspection),
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision, actionKind);
        return;
      }

      if (method === "item/fileChange/requestApproval") {
        const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
        const grantRoot = typeof params.grantRoot === "string" && params.grantRoot.trim() ? params.grantRoot.trim() : undefined;
        const itemId = typeof params.itemId === "string" ? params.itemId.trim() : "";
        const directParamPaths: string[] = [];
        if (Array.isArray(params.paths)) {
          for (const p of params.paths) {
            if (typeof p === "string" && p.trim()) directParamPaths.push(p.trim());
          }
        }
        if (Array.isArray(params.changes)) {
          for (const c of params.changes) {
            if (c && typeof c === "object") {
              const p = String((c as Record<string, unknown>).path ?? "").trim();
              if (p) directParamPaths.push(p);
            }
          }
        }
        const directFileChanges = asRecord(params.fileChanges);
        if (directFileChanges) {
          for (const k of Object.keys(directFileChanges)) {
            if (k.trim()) directParamPaths.push(k.trim());
          }
        }
        const cachedPaths = itemId ? (itemFileChangePaths.get(itemId) ?? []) : [];
        const itemPaths = [...new Set([...cachedPaths, ...directParamPaths])];
        const expandedEditDirs = expandAuthorizedDirsForWorktrees(request.cwd, extraWritableDirs);
        const inWorkspaceEdit = (safetyMode === "auto_approve" || safetyMode === "workspace_write")
          && activeApprovalsReviewer !== "auto_review"
          && isCodexFileChangeWithinAuthorizedWorkspace(itemPaths, grantRoot, request.cwd, expandedEditDirs);
        const title = grantRoot
          ? `允许 Codex 修改目录 ${boundText(grantRoot, 72)}`
          : (inWorkspaceEdit
            ? `允许 Codex 修改工作区文件${itemPaths.length > 0 ? `（${boundText(itemPaths[0]!, 48)}）` : ""}`
            : "允许 Codex 修改工作区外文件");
        const decision = await askUser({
          actionKind: "outside_cwd_write",
          title,
          summary: reason ?? (inWorkspaceEdit ? "Codex 请求修改当前工作区内的文件。" : "Codex 请求修改当前隔离工作区之外的文件。"),
          detail: {
            requestType: "file_change",
            ...(grantRoot ? { cwd: grantRoot, grantRoot } : { cwd: request.cwd }),
            ...(itemPaths.length > 0 ? { paths: itemPaths } : (grantRoot ? { paths: [grantRoot] } : {})),
            ...(reason ? { reason } : {}),
            ...(inWorkspaceEdit ? { inWorkspaceEdit: true, staticAutoApproveDecision: "allow" } : {}),
            ...(activeApprovalsReviewer === "auto_review" ? { upstreamAutoReviewed: true } : {}),
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision);
        return;
      }

      if (method === "item/permissions/requestApproval") {
        const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
        const cwd = typeof params.cwd === "string" ? params.cwd : request.cwd;
        const requested = asRecord(params.permissions) ?? {};
        const reqFs = asRecord(requested.fileSystem);
        const reqNet = asRecord(requested.network);
        const writePaths = Array.isArray(reqFs?.write) ? reqFs.write.filter((x): x is string => typeof x === "string") : [];
        const readPaths = Array.isArray(reqFs?.read) ? reqFs.read.filter((x): x is string => typeof x === "string") : [];
        const wantsNet = reqNet?.enabled === true;
        const parts: string[] = [];
        if (wantsNet) parts.push("联网权限");
        if (writePaths.length > 0) parts.push(`写入 ${writePaths.slice(0, 2).join(", ")}`);
        if (readPaths.length > 0) parts.push(`读取 ${readPaths.slice(0, 2).join(", ")}`);
        const title = parts.length > 0
          ? `允许 Codex 申请额外权限：${boundText(parts.join(" · "), 72)}`
          : "允许 Codex 申请额外沙箱权限";
        const decision = await askUser({
          actionKind: writePaths.length > 0 ? "outside_cwd_write" : "system_change",
          title,
          summary: reason ?? "Codex 请求为当前任务临时扩展沙箱权限。",
          approveLabel: "仅本轮授权",
          sessionLabel: "本会话授权",
          detail: {
            requestType: "permissions",
            cwd,
            ...(reason ? { reason } : {}),
            ...(writePaths.length > 0 ? { paths: writePaths } : {}),
            ...(wantsNet ? { networkAccess: true } : {}),
            ...(activeApprovalsReviewer === "auto_review" ? { upstreamAutoReviewed: true } : {}),
            permissions: requested,
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision);
        return;
      }

      if (method === "execCommandApproval") {
        const cmdArr = Array.isArray(params.command) ? params.command.map(String) : [];
        const command = cmdArr.join(" ");
        const cwd = typeof params.cwd === "string" ? params.cwd : request.cwd;
        const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
        const actionKind: ApprovalActionKind = command
          && (safetyMode === "auto_approve" ? isPublicPublishOrBroadcastShellCommand(command) : isExternalSendShellCommand(command))
          ? "external_send"
          : "destructive_command";
        const inspection = inspectRuntimePermissionRequest({
          actionKind,
          engineLabel: "Codex",
          rawTitle: reason,
          command: command || undefined,
          cwd,
          rawInput: reason ? { reason } : undefined,
        });
        const expandedDirs = expandAuthorizedDirsForWorktrees(cwd, extraWritableDirs);
        const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd, authorizedDirs: expandedDirs }) : undefined;
        const staticAllowable = safetyMode === "auto_approve"
          && activeApprovalsReviewer !== "auto_review"
          && actionKind !== "external_send"
          && commandRisk?.level !== "high_risk";
        const inspectedOptions = buildInspectedPermissionOptions(inspection, actionKind);
        const sessionOpt = inspectedOptions.find((o) => o.id === "accept_session");
        const alwaysOpt = inspectedOptions.find((o) => o.id === "accept_always");
        const decision = await askUser({
          actionKind,
          title: inspection.suggestedTitle
            ?? (command ? `允许 Codex 执行命令：${boundText(command, 80)}` : "允许 Codex 执行受限命令"),
          summary: reason ?? inspection.instantSummary ?? "Codex 请求批准执行此命令。",
          allowSession: Boolean(sessionOpt),
          allowAlways: Boolean(alwaysOpt),
          ...(sessionOpt ? { sessionLabel: sessionOpt.label, sessionDescription: sessionOpt.description } : {}),
          ...(alwaysOpt ? { alwaysLabel: alwaysOpt.label, alwaysDescription: alwaysOpt.description } : {}),
          detail: {
            requestType: "command_execution",
            ...(command ? { command } : {}),
            ...(cwd ? { cwd } : {}),
            ...(reason ? { reason } : {}),
            ...(activeApprovalsReviewer === "auto_review" ? { upstreamAutoReviewed: true } : {}),
            ...(staticAllowable ? { staticAutoApproveDecision: "allow" } : {}),
            ...buildInspectionDetailFields(inspection),
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision, actionKind);
        return;
      }

      if (method === "applyPatchApproval") {
        const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
        const grantRoot = typeof params.grantRoot === "string" && params.grantRoot.trim() ? params.grantRoot.trim() : undefined;
        const fileChanges = asRecord(params.fileChanges) ?? {};
        const paths = Object.keys(fileChanges);
        const expandedPatchDirs = expandAuthorizedDirsForWorktrees(request.cwd, extraWritableDirs);
        const inWorkspaceEdit = (safetyMode === "auto_approve" || safetyMode === "workspace_write")
          && activeApprovalsReviewer !== "auto_review"
          && isCodexFileChangeWithinAuthorizedWorkspace(paths, grantRoot, request.cwd, expandedPatchDirs);
        const decision = await askUser({
          actionKind: "outside_cwd_write",
          title: grantRoot
            ? `允许 Codex 修改目录 ${boundText(grantRoot, 72)}`
            : `允许 Codex 修改 ${paths.length || 1} 个文件`,
          summary: reason ?? "Codex 请求批准写入这些文件变更。",
          detail: {
            requestType: "file_change",
            ...(grantRoot ? { cwd: grantRoot, grantRoot } : { cwd: request.cwd }),
            ...(paths.length > 0 ? { paths } : {}),
            ...(reason ? { reason } : {}),
            ...(inWorkspaceEdit ? { inWorkspaceEdit: true, staticAutoApproveDecision: "allow" } : {}),
            ...(activeApprovalsReviewer === "auto_review" ? { upstreamAutoReviewed: true } : {}),
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision);
        return;
      }

      if (method === "mcpServer/elicitation/request") {
        const parsed = parseCodexMcpElicitationParams(params);
        if (parsed.canPersistApproval) {
          if (safetyMode === "full_auto") {
            sendFrame({
              jsonrpc: "2.0",
              id: rpcId,
              result: buildCodexMcpElicitationResponse(parsed, {
                status: "approved",
                chosenOptionId: "accept_session",
              }),
            });
            return;
          }
          if (alwaysAllowedMcpKeys.has(parsed.exactKey)) {
            sendFrame({
              jsonrpc: "2.0",
              id: rpcId,
              result: buildCodexMcpElicitationResponse(parsed, {
                status: "approved",
                chosenOptionId: "accept_always",
              }),
            });
            return;
          }
          if (sessionAllowedMcpServers.has(parsed.serverKey)) {
            sendFrame({
              jsonrpc: "2.0",
              id: rpcId,
              result: buildCodexMcpElicitationResponse(parsed, {
                status: "approved",
                chosenOptionId: "accept_session",
              }),
            });
            return;
          }
        }
        const displayToolName = parsed.metaToolName && parsed.metaToolName !== parsed.serverName
          ? `${parsed.serverName}.${parsed.metaToolName}`
          : parsed.serverName;
        const title = parsed.connectorName
          ? `允许 ${boundText(parsed.connectorName, 48)}（${parsed.serverName}）继续操作`
          : parsed.toolTitle
            ? `允许 MCP 工具 ${boundText(parsed.toolTitle, 64)} 继续操作`
            : `允许 MCP 服务 ${parsed.serverName} 继续操作`;
        const decision = await askUser({
          actionKind: parsed.approvalKind === "mcp_tool_call" ? "external_send" : "system_change",
          title,
          summary: parsed.message,
          allowSession: parsed.canPersistApproval,
          allowAlways: parsed.canPersistApproval,
          approveDescription: "仅放行这一次操作，后续遇到同类确认仍会弹窗询问",
          sessionLabel: "本会话放行",
          sessionDescription: `在当前会话内自动放行 MCP 服务 ${parsed.serverName} 的确认请求（并一并放行队列中同服务的待审批项）`,
          alwaysLabel: "始终允许",
          alwaysDescription: `永久记住此项授权，后续轮次与新对话自动放行，不再重复弹窗（可在「设置 → 安全与审计」中随时撤销）`,
          detail: {
            requestType: "mcp_elicitation",
            toolName: displayToolName,
            mcpServerName: parsed.serverName,
            ...(parsed.metaToolName ? { mcpToolName: parsed.metaToolName } : {}),
            ...(parsed.approvalKind ? { mcpApprovalKind: parsed.approvalKind } : {}),
            ...(parsed.mode ? { mcpElicitationMode: parsed.mode } : {}),
            ...(parsed.url ? { elicitationUrl: parsed.url } : {}),
            ...(parsed.toolParamsPreview ? { toolInput: parsed.toolParamsPreview } : {}),
            reason: parsed.message,
            mcpElicitationCanPersist: parsed.canPersistApproval,
            ...(parsed.canPersistApproval
              ? {
                  mcpElicitationExactKey: parsed.exactKey,
                  mcpElicitationServerKey: parsed.serverKey,
                }
              : {}),
            ...(parsed.advertisedPersist.session || parsed.advertisedPersist.always
              ? {
                  mcpAdvertisedPersist: [
                    ...(parsed.advertisedPersist.session ? ["session"] : []),
                    ...(parsed.advertisedPersist.always ? ["always"] : []),
                  ],
                }
              : {}),
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision);
        return;
      }

      if (method === "item/tool/requestUserInput") {
        const questions = Array.isArray(params.questions) ? params.questions : [];
        const firstQ = asRecord(questions[0]);
        const promptText = firstQ && typeof firstQ.question === "string" ? firstQ.question : "Codex 请求你的确认。";
        const decision = await askUser({
          actionKind: "system_change",
          title: boundText(promptText, 120),
          summary: promptText,
          allowSession: false,
          detail: {
            requestType: "user_input",
            questions,
          },
        });
        if (decision.detachedForRestart || detachedForRestart) return;
        sendCodexApprovalDecision(rpcId, method, params, decision);
        return;
      }

      // Unknown server request: return JSON-RPC method not found so server never hangs.
      sendFrame({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32601, message: `Unsupported client request method: ${method}` },
      });
    } catch (error) {
      sendFrame({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32000, message: errorMessage(error) },
      });
    }
  };

  const handleStdoutLine = (rawLine: string) => {
    if (detachedForRestart) return;
    const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
    if (!rawLine.trim()) return;
    pauseableTimeout.touch();
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      emit({ type: "cli_log", stream: "stdout", line });
      return;
    }

    // 1. Response to one of our JSON-RPC requests
    if (typeof frame.id === "number" && typeof frame.method !== "string") {
      const waiter = pendingRpc.get(frame.id);
      if (!waiter) return;
      pendingRpc.delete(frame.id);
      if (frame.error && typeof frame.error === "object") {
        const errObj = frame.error as { message?: unknown };
        waiter.reject(new Error(String(errObj.message ?? JSON.stringify(frame.error))));
      } else {
        // Process the acknowledgment synchronously. Several frames may share
        // the same stdout chunk, and older servers omit turn/started.
        if (waiter.method === "turn/start") confirmTurn(asRecord(asRecord(frame.result)?.turn));
        waiter.resolve(frame.result);
      }
      return;
    }

    // 2. Server-initiated JSON-RPC request (approval prompt / elicitation / user input)
    if ((typeof frame.id === "number" || typeof frame.id === "string") && typeof frame.method === "string") {
      emit({ type: "cli_log", stream: "stdout", line });
      const params = asRecord(frame.params) ?? {};
      void handleServerRequest(frame.id, frame.method, params);
      return;
    }

    // 3. Server-initiated JSON-RPC notification
    const method = typeof frame.method === "string" ? frame.method : "";
    const params = asRecord(frame.params) ?? {};
    if (!method) return;

    if (method === "item/agentMessage/delta") {
      if (isForeignNotification(params)) return;
      const itemId = typeof params.itemId === "string" ? params.itemId.trim() : "";
      if (itemId && activeAgentMessageId && itemId !== activeAgentMessageId && collectedText.trim()) {
        promotePreToolNarration();
      }
      if (itemId && !activeAgentMessageId) {
        activeAgentMessageId = itemId;
      }
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        flushThought();
        collectedText = boundText(collectedText + delta, MAX_OUTPUT_BYTES);
        emit({ type: "text_delta", text: delta });
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      if (isForeignNotification(params)) return;
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        bufferedThought = boundText(bufferedThought + delta, 2_400);
      }
      return;
    }

    if (method === "item/started") {
      emit({ type: "cli_log", stream: "stdout", line });
      const item = asRecord(params.item);
      if (item) {
        const itemType = String(item.type ?? "");
        const itemId = typeof item.id === "string" ? item.id.trim() : "";
        // Record fileChange paths BEFORE filtering sub-agent threads: Codex sub-agents emit
        // `item/started` on child threadIds and immediately send `item/fileChange/requestApproval`
        // referencing that `itemId`, so dropping child notifications would blind the approval gate.
        if (itemType === "fileChange" && itemId) {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes
            .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "").trim() : ""))
            .filter(Boolean);
          if (paths.length > 0) {
            itemFileChangePaths.set(itemId, paths);
            if (itemFileChangePaths.size > 256) {
              const oldest = itemFileChangePaths.keys().next().value;
              if (oldest) itemFileChangePaths.delete(oldest);
            }
          }
        }
      }
      if (isForeignNotification(params)) return;
      if (!item) return;
      const itemType = String(item.type ?? "");
      const itemId = typeof item.id === "string" ? item.id.trim() : "";
      if (itemType === "agentMessage") {
        if (itemId && activeAgentMessageId && itemId !== activeAgentMessageId && collectedText.trim()) {
          promotePreToolNarration();
        }
        activeAgentMessageId = itemId;
        activeAgentMessagePhase = typeof item.phase === "string" ? item.phase.trim() : "";
        return;
      }
      if (itemType === "subAgentActivity") {
        if (item.kind === "started" && activeAgentMessagePhase !== "final_answer") {
          flushThought();
          promotePreToolNarration();
        }
        return;
      }
      const tool = extractCodexItemToolInfo(item);
      if (tool) {
        if ((itemType === "imageGeneration" || itemType === "image_generation" || itemType === "image_generation_call") && itemId && tool.input) {
          itemImageGenInputs.set(itemId, tool.input);
          if (itemImageGenInputs.size > 128) {
            const oldest = itemImageGenInputs.keys().next().value;
            if (oldest) itemImageGenInputs.delete(oldest);
          }
        }
        flushThought();
        promotePreToolNarration();
        if (tool.id) seenToolCallIds.add(tool.id);
        emit({
          type: "tool_start",
          id: tool.id,
          name: tool.name,
          ...(tool.label ? { label: tool.label } : {}),
          ...(tool.input ? { input: tool.input } : {}),
        });
      }
      return;
    }

    if (method === "item/completed") {
      emit({ type: "cli_log", stream: "stdout", line });
      const item = asRecord(params.item);
      if (item) {
        const itemType = String(item.type ?? "");
        const itemId = typeof item.id === "string" ? item.id.trim() : "";
        if (itemType === "fileChange" && itemId) {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes
            .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "").trim() : ""))
            .filter(Boolean);
          if (paths.length > 0) {
            itemFileChangePaths.set(itemId, paths);
            if (itemFileChangePaths.size > 256) {
              const oldest = itemFileChangePaths.keys().next().value;
              if (oldest) itemFileChangePaths.delete(oldest);
            }
          }
        }
      }
      if (isForeignNotification(params)) return;
      if (!item) return;
      const itemType = String(item.type ?? "");
      const itemId = typeof item.id === "string" ? item.id.trim() : "";
      if (itemType === "agentMessage") {
        flushThought();
        const text = typeof item.text === "string" ? item.text : "";
        if (text) {
          fallbackLastText = boundText(text, MAX_OUTPUT_BYTES);
          if (!collectedText.trim()) {
            collectedText = fallbackLastText;
            emit({ type: "text_delta", text });
          } else if (!activeAgentMessageId || !itemId || itemId === activeAgentMessageId) {
            collectedText = fallbackLastText;
          }
        }
        return;
      }
      if (itemType === "reasoning") {
        const parts: string[] = [];
        if (Array.isArray(item.summary)) {
          for (const s of item.summary) {
            if (typeof s === "string" && s.trim()) parts.push(s.trim());
          }
        }
        if (parts.length === 0 && Array.isArray(item.content)) {
          for (const c of item.content) {
            if (typeof c === "string" && c.trim()) parts.push(c.trim());
          }
        }
        bufferedThought = "";
        if (parts.length > 0) {
          emit({ type: "thinking", detail: boundText(parts.join("\n"), 1_600) });
        }
        return;
      }
      if (itemType === "subAgentActivity") {
        return;
      }
      const priorImageGenInput = itemId ? itemImageGenInputs.get(itemId) : undefined;
      if (itemId) itemImageGenInputs.delete(itemId);
      const tool = extractCodexItemToolInfo(item, priorImageGenInput);
      if (tool) {
        flushThought();
        const isOneShotToolEnd = Boolean(
          tool.id
          && tool.name
          && !seenToolCallIds.has(tool.id)
          && tool.name !== "plan"
          && tool.name !== "todo_list"
          && activeAgentMessagePhase !== "final_answer",
        );
        if (isOneShotToolEnd) {
          promotePreToolNarration();
        }
        if (tool.id) seenToolCallIds.add(tool.id);
        emit({
          type: "tool_end",
          id: tool.id,
          name: tool.name,
          ...(tool.label ? { label: tool.label } : {}),
          ...(tool.input ? { input: tool.input } : {}),
          status: tool.status,
          ...(tool.output ? { output: tool.output } : {}),
          ...(tool.error ? { error: tool.error } : {}),
        });
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      if (isForeignNotification(params)) return;
      const tokenUsage = asRecord(params.tokenUsage);
      if (!tokenUsage) return;
      const turnId = extractNotificationTurnId(params);
      if (contextByTurn && !turnFinished && turnId && activeThreadId && extractNotificationThreadId(params) === activeThreadId) {
        // Compaction can shrink the latest input even as billed totals rise.
        const last = asRecord(tokenUsage.last);
        const inputTokens = last?.inputTokens ?? last?.input_tokens;
        const windowTokens = tokenUsage.modelContextWindow ?? tokenUsage.model_context_window;
        if (typeof inputTokens === "number" && Number.isSafeInteger(inputTokens) && inputTokens > 0) {
          contextByTurn.set(turnId, {
            inputTokens,
            ...(typeof windowTokens === "number" && Number.isSafeInteger(windowTokens) && windowTokens > 0
              ? { windowTokens } : {}),
          });
        }
      }
      if (!turnStartedForUsage && turnUsageState.resumedExistingThread && turnId) {
        pendingUsage.push({ turnId, payload: tokenUsage });
      } else {
        reportUsage(tokenUsage, !turnStartedForUsage);
      }
      return;
    }

    if (method === "account/rateLimits/updated") {
      const rl = asRecord(params.rateLimits);
      const evt = rl ? extractCodexRateLimitEvent(rl) : undefined;
      if (evt) emit(evt);
      return;
    }

    if (method === "error") {
      emit({ type: "cli_log", stream: "stdout", line });
      if (isForeignNotification(params)) return;
      const errObj = asRecord(params.error);
      const msg = errObj && typeof errObj.message === "string" ? errObj.message : "";
      if (msg && params.willRetry !== true) {
        lastTurnError = msg;
      }
      return;
    }

    if (method === "turn/plan/updated") {
      emit({ type: "cli_log", stream: "stdout", line });
      if (isForeignNotification(params)) return;
      const rawPlan = Array.isArray(params.plan)
        ? params.plan
        : Array.isArray(params.items)
          ? params.items
          : [];
      if (rawPlan.length > 0) {
        const explanation = typeof params.explanation === "string" && params.explanation.trim()
          ? boundText(params.explanation.trim(), 240)
          : undefined;
        const turnId = extractNotificationTurnId(params) || activeTurnId || "plan";
        const payload = JSON.stringify({
          ...(explanation ? { explanation } : {}),
          plan: rawPlan.slice(0, 30),
        });
        const planToolId = `codex-plan:${turnId}`;
        seenToolCallIds.add(planToolId);
        emit({
          type: "tool_end",
          id: planToolId,
          name: "update_plan",
          label: "更新执行计划",
          input: payload,
          status: "completed",
        });
      }
      return;
    }

    if (method === "turn/started") {
      emit({ type: "cli_log", stream: "stdout", line });
      if (isForeignNotification(params)) return;
      confirmTurn(asRecord(params.turn));
      publishSteerHandler();
      return;
    }

    if (method === "turn/completed") {
      emit({ type: "cli_log", stream: "stdout", line });
      if (isSubAgentTurn(params)) return;
      const turn = asRecord(params.turn);
      const turnId = turn && typeof turn.id === "string" ? turn.id.trim() : "";
      if (activeTurnId && turnId && turnId !== activeTurnId) return;
      if (!collectedText.trim() && !fallbackLastText.trim() && Array.isArray(turn?.items)) {
        for (let i = turn.items.length - 1; i >= 0; i -= 1) {
          const turnItem = asRecord(turn.items[i]);
          if (turnItem?.type === "agentMessage" && typeof turnItem.text === "string" && turnItem.text.trim()) {
            fallbackLastText = boundText(turnItem.text, MAX_OUTPUT_BYTES);
            break;
          }
        }
      }
      const status = String(turn?.status ?? "completed");
      const errObj = asRecord(turn?.error);
      const errMsg = errObj && typeof errObj.message === "string" ? errObj.message : lastTurnError;
      turnFinished = true;
      clearSteerHandler();
      resolveTurn?.({ status, ...(errMsg ? { error: errMsg } : {}) });
    }
  };

  const handleStderrLine = (rawLine: string) => {
    if (detachedForRestart) return;
    if (rawLine.trim()) pauseableTimeout.touch();
    const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
    emit({ type: "cli_log", stream: "stderr", line });
    stderrTail = boundText(stderrTail + (stderrTail ? "\n" : "") + line, 2_048);
  };

  const handleProcessError = (err: Error) => {
    if (detachedForRestart) return;
    alive = false;
    for (const waiter of pendingRpc.values()) waiter.reject(err);
    pendingRpc.clear();
    if (!turnFinished) rejectTurn?.(err);
  };

  const handleProcessExit = (code: number | null) => {
    if (detachedForRestart) return;
    alive = false;
    const exitErr = new Error(stderrTail.trim() || `Codex App Server 提前退出（退出码 ${code ?? "unknown"}）`);
    for (const waiter of pendingRpc.values()) waiter.reject(exitErr);
    pendingRpc.clear();
    if (!turnFinished) rejectTurn?.(exitErr);
  };

  if (brokerHandle) {
    brokerHandle.setListeners({
      onStdoutLine: handleStdoutLine,
      onStderrLine: handleStderrLine,
      onError: (msg) => handleProcessError(new Error(msg)),
      onExit: (code) => handleProcessExit(code),
    });
  } else if (child && stdoutLines && stderrLines) {
    stdoutLines.on("line", handleStdoutLine);
    stderrLines.on("line", handleStderrLine);
    // The peer can close stdin between the writable check and the write.
    child.stdin.on("error", handleProcessError);
    child.once("error", handleProcessError);
    child.once("exit", handleProcessExit);
  }

  const registerBrokerDetach = () => {
    if (!brokerHandle) return;
    request.onBrokerDetachReady?.((): BrokerAdapterAttachState | null => {
      if (!brokerHandle || !brokerHandle.isAlive() || turnFinished) return null;
      detachedForRestart = true;
      const lastSeq = brokerHandle.detachForRestart();
      clearSteerHandler();
      resolveTurn?.({ status: "detached_for_restart" });
      return {
        protocol: "codex_app_server",
        brokerProcId: brokerHandle.procId,
        lastSeq,
        ...(activeThreadId ? { externalSessionId: activeThreadId, activeThreadId } : {}),
        ...(activeTurnId ? { activeTurnId } : {}),
        ...(activeApprovalsReviewer ? { approvalsReviewer: activeApprovalsReviewer } : {}),
        ...(activeAgentMessageId ? { activeAgentMessageId } : {}),
        ...(activeAgentMessagePhase ? { activeAgentMessagePhase } : {}),
        nextRpcId,
        collectedText,
        fallbackLastText,
        thoughtBuffer: bufferedThought,
        ...(stderrTail ? { stderrTail } : {}),
        seenToolCallIds: [...seenToolCallIds].slice(-256),
        ...(pendingPermissions.size > 0 ? { pendingPermissions: [...pendingPermissions.values()] } : {}),
        turnUsageState: {
          resumedExistingThread: turnUsageState.resumedExistingThread,
          ...(turnUsageState.baseline ? { baseline: { ...turnUsageState.baseline } } : {}),
          baselineLocked: turnUsageState.baselineLocked,
          ...(turnUsageState.lastOnlyAccumulated ? { fallbackTurnDelta: { ...turnUsageState.lastOnlyAccumulated } } : {}),
        },
      };
    });
  };

  try {
    const turnDone = new Promise<{ status: string; error?: string }>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandledRejection if an earlier RPC or abort rejects turnDone before `await turnDone`.
    turnDone.catch(() => {});

    if (reattachState) {
      registerBrokerDetach();
      publishSteerHandler();
      // Re-attach pending approval waiters from before the restart.
      if (reattachState.pendingPermissions?.length && request.onReattachApprovalWaiter) {
        for (const binding of reattachState.pendingPermissions) {
          const permKey = String(binding.rpcId);
          pendingPermissions.set(permKey, binding);
          pauseableTimeout.pause();
          void (async () => {
            try {
              const decision = normalizePermissionDecision(
                await request.onReattachApprovalWaiter!(binding.approvalId),
              );
              if (decision.detachedForRestart || detachedForRestart) return;
              pendingPermissions.delete(permKey);
              if (binding.method) {
                sendCodexApprovalDecision(
                  binding.rpcId,
                  binding.method,
                  binding.toolInput ?? {},
                  decision,
                  binding.actionKind,
                );
              }
            } catch {
              pendingPermissions.delete(permKey);
            } finally {
              if (!detachedForRestart) pauseableTimeout.resume();
            }
          })();
        }
      }
      // Replay buffered frames from the restart gap.
      for (const ev of replayedEvents) {
        brokerHandle!.dispatchEvent(ev);
      }
    } else {
      // 1. Handshake
      await rpc("initialize", {
        clientInfo: { name: "keyline", version: "0.5.1" },
        capabilities: { experimentalApi: true },
      });
      sendFrame({ jsonrpc: "2.0", method: "initialized" });

      // 2. Start or resume thread with network access ON and interactive approvals routed to user
      const modelOverride = typeof cfg.model === "string" && cfg.model.trim() ? cfg.model.trim() : undefined;
      const policy = mapSafetyModeToCodexAppServerPolicy(
        safetyMode,
        extraWritableDirs,
        Boolean(request.onPermissionRequest),
      );
      const threadConfig: Record<string, unknown> = {
        "sandbox_workspace_write.network_access": true,
        ...(codexEffort ? { model_reasoning_effort: codexEffort } : {}),
        ...(request.quickMode ? { model_reasoning_summary: "none", web_search: "disabled" } : {}),
      };

      activeApprovalsReviewer = policy.approvalsReviewer;
      const trimmedSystemInstructions = composeCodexDeveloperInstructions(systemInstructions, request.quickMode, safetyMode);
      let useDeveloperInstructions = Boolean(trimmedSystemInstructions);
      let useTurnEffort = Boolean(codexEffort);
      let useEphemeralThread = Boolean(request.quickMode && !request.resumeSessionId && !request.forkSessionId);
      const isReviewerRejection = (err: unknown): boolean => {
        const msg = errorMessage(err).toLowerCase();
        return msg.includes("approvalsreviewer")
          || msg.includes("approvals_reviewer")
          || msg.includes("auto_review")
          || msg.includes("guardian");
      };
      const isDeveloperInstructionsRejection = (err: unknown): boolean => {
        const msg = errorMessage(err).toLowerCase();
        return msg.includes("developerinstructions")
          || msg.includes("developer_instructions")
          || (msg.includes("unknown field") && msg.includes("instructions"));
      };
      const isEffortRejection = (err: unknown): boolean => {
        const msg = errorMessage(err).toLowerCase();
        return msg.includes("effort")
          && (msg.includes("unknown field") || msg.includes("invalid") || msg.includes("unsupported") || msg.includes("unrecognized"));
      };
      const isEphemeralRejection = (err: unknown): boolean => {
        const msg = errorMessage(err).toLowerCase();
        return msg.includes("ephemeral")
          && (msg.includes("unknown field") || msg.includes("invalid") || msg.includes("unsupported") || msg.includes("unrecognized"));
      };
      const rpcWithReviewerFallback = async (
        method: "thread/resume" | "thread/fork" | "thread/start" | "turn/start",
        paramsBuilder: (
          reviewer: "user" | "auto_review" | undefined,
          withDevInstructions: boolean,
          withTurnEffort: boolean,
          withEphemeral: boolean,
        ) => Record<string, unknown>,
      ): Promise<Record<string, unknown> | undefined> => {
        try {
          return asRecord(await rpc(
            method,
            paramsBuilder(activeApprovalsReviewer, useDeveloperInstructions, useTurnEffort, useEphemeralThread),
          ));
        } catch (err) {
          if (activeApprovalsReviewer === "auto_review" && isReviewerRejection(err)) {
            activeApprovalsReviewer = "user";
            return rpcWithReviewerFallback(method, paramsBuilder);
          }
          if (useDeveloperInstructions && method !== "turn/start" && isDeveloperInstructionsRejection(err)) {
            useDeveloperInstructions = false;
            return rpcWithReviewerFallback(method, paramsBuilder);
          }
          if (useEphemeralThread && method === "thread/start" && isEphemeralRejection(err)) {
            useEphemeralThread = false;
            return rpcWithReviewerFallback(method, paramsBuilder);
          }
          if (useTurnEffort && method === "turn/start" && isEffortRejection(err)) {
            useTurnEffort = false;
            return rpcWithReviewerFallback(method, paramsBuilder);
          }
          throw err;
        }
      };

      let threadResult: Record<string, unknown> | undefined;
      let resumedExistingThread = false;
      let forkedExistingThread = false;
      if (request.resumeSessionId) {
        const priorCachedTotal = lastKnownThreadTotals.get(request.resumeSessionId);
        if (priorCachedTotal) {
          turnUsageState.baseline = { ...priorCachedTotal };
        }
        try {
          threadResult = await rpcWithReviewerFallback("thread/resume", (reviewer, withDevInstructions) => ({
            threadId: request.resumeSessionId,
            cwd: request.cwd,
            ...(modelOverride ? { model: modelOverride } : {}),
            sandbox: policy.sandbox,
            approvalPolicy: policy.approvalPolicy,
            ...(reviewer ? { approvalsReviewer: reviewer } : {}),
            ...(withDevInstructions && trimmedSystemInstructions ? { developerInstructions: trimmedSystemInstructions } : {}),
            config: threadConfig,
            excludeTurns: true,
          }));
          resumedExistingThread = Boolean(threadResult);
        } catch {
          // Fallback to starting a fresh thread if the saved session cannot be resumed.
          threadResult = undefined;
          turnUsageState.baseline = undefined;
        }
      }
      if (!threadResult && !request.resumeSessionId && request.forkSessionId?.trim()) {
        try {
          threadResult = await rpcWithReviewerFallback("thread/fork", (reviewer, withDevInstructions) => ({
            threadId: request.forkSessionId!.trim(),
            cwd: request.cwd,
            ...(modelOverride ? { model: modelOverride } : {}),
            sandbox: policy.sandbox,
            approvalPolicy: policy.approvalPolicy,
            ...(reviewer ? { approvalsReviewer: reviewer } : {}),
            ...(withDevInstructions && trimmedSystemInstructions ? { developerInstructions: trimmedSystemInstructions } : {}),
            config: threadConfig,
          }));
          forkedExistingThread = Boolean(threadResult);
        } catch {
          // Fallback cleanly to `thread/start` on older Codex binaries or missing parent threads.
          threadResult = undefined;
        }
      }
      if (!threadResult) {
        turnUsageState.baseline = undefined;
        turnUsageState.baselineLocked = false;
        threadResult = await rpcWithReviewerFallback("thread/start", (reviewer, withDevInstructions, _withEffort, withEphemeral) => ({
          cwd: request.cwd,
          ...(modelOverride ? { model: modelOverride } : {}),
          sandbox: policy.sandbox,
          approvalPolicy: policy.approvalPolicy,
          ...(reviewer ? { approvalsReviewer: reviewer } : {}),
          ...(withDevInstructions && trimmedSystemInstructions ? { developerInstructions: trimmedSystemInstructions } : {}),
          ...(withEphemeral ? { ephemeral: true } : {}),
          config: threadConfig,
        }));
      }
      turnUsageState.resumedExistingThread = resumedExistingThread;

      const threadObj = asRecord(threadResult?.thread);
      activeThreadId = typeof threadObj?.id === "string" ? threadObj.id.trim() : "";
      const resolvedModel = typeof threadResult?.model === "string" && threadResult.model.trim()
        ? threadResult.model.trim()
        : modelOverride;
      if (!activeThreadId) {
        throw new Error("Codex App Server 未返回有效的 threadId。");
      }
      emit({
        type: "session_bound",
        externalSessionId: activeThreadId,
        ...(resolvedModel ? { model: resolvedModel } : {}),
      });
      if (request.resumeSessionId) {
        emit({
          type: "session_resume_status",
          resumed: resumedExistingThread,
          requestedSessionId: request.resumeSessionId,
          activeSessionId: activeThreadId,
        });
      }
      if (resolvedModel) {
        emit({ type: "usage", usage: { model: resolvedModel } });
      }

      // 3. Start turn and wait for turn/completed notification.
      const turnText = resumedExistingThread && activeThreadId === request.resumeSessionId && options.resumedTurnPrompt
        ? options.resumedTurnPrompt
        : turnPrompt;
      const baseTurnText = (useDeveloperInstructions || resumedExistingThread || forkedExistingThread) && turnText
        ? turnText
        : fullPrompt;
      const fallback = !resumedExistingThread && (request.resumeFallbackContext?.trim()
        || (request.resumeSessionId ? request.loadResumeFallbackContext?.()?.trim() : undefined));
      const effectiveTurnText = fallback ? `${fallback}\n\n${baseTurnText}` : baseTurnText;
      const turnInputs: Record<string, unknown>[] = [
        { type: "text", text: effectiveTurnText, text_elements: [] },
      ];
      for (const img of request.inlineImages ?? []) {
        if (img.filePath && existsSync(img.filePath)) {
          turnInputs.push({ type: "localImage", path: img.filePath });
        }
      }

      await rpcWithReviewerFallback("turn/start", (reviewer, _withDev, withTurnEffort) => ({
        threadId: activeThreadId,
        input: turnInputs,
        cwd: request.cwd,
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(withTurnEffort && codexEffort ? { effort: codexEffort } : {}),
        approvalPolicy: policy.approvalPolicy,
        ...(reviewer ? { approvalsReviewer: reviewer } : {}),
        sandboxPolicy: policy.sandboxPolicy,
      }));
      registerBrokerDetach();
      publishSteerHandler();
    }

    const outcome = await turnDone;
    if (detachedForRestart || outcome.status === "detached_for_restart") return;
    flushThought();

    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
      return;
    }
    if (timedOut) {
      emit({
        type: "failed",
        error: formatRuntimeTimeoutError("Codex", timeoutReason, {
          timeoutMs: request.timeoutMs,
          idleTimeoutMs: request.idleTimeoutMs,
        }),
        recoverable: true,
      });
      return;
    }
    if (outcome.status === "failed") {
      emit({
        type: "failed",
        error: formatCliFailureMessage(outcome.error || lastTurnError || stderrTail.trim(), 1),
        recoverable: true,
      });
      return;
    }
    if (outcome.status === "interrupted") {
      emit({ type: "failed", error: "运行已中断。", recoverable: true });
      return;
    }

    const finalText = collectedText.trim() || fallbackLastText.trim();
    const contextUsage = contextByTurn?.get(activeTurnId);
    if (contextUsage && outcome.status === "completed") {
      try { request.onContextUsage?.(contextUsage); } catch { /* Optional telemetry. */ }
    }
    emit({ type: "completed", finalText: finalText || "Codex 已完成执行。" });
  } catch (error) {
    if (detachedForRestart) return;
    flushThought();
    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
    } else if (timedOut) {
      emit({
        type: "failed",
        error: formatRuntimeTimeoutError("Codex", timeoutReason, {
          timeoutMs: request.timeoutMs,
          idleTimeoutMs: request.idleTimeoutMs,
        }),
        recoverable: true,
      });
    } else {
      emit({
        type: "failed",
        error: formatCliFailureMessage(lastTurnError || errorMessage(error) || stderrTail.trim(), child?.exitCode ?? null),
        recoverable: true,
      });
    }
  } finally {
    request.onBrokerDetachReady?.(null);
    request.onTimeoutControlReady?.(null);
    clearSteerHandler();
    pauseableTimeout.dispose();
    request.signal.removeEventListener("abort", onAbort);
    alive = false;
    stdoutLines?.close();
    stderrLines?.close();
    if (!detachedForRestart) {
      if (brokerHandle) {
        brokerHandle.endStdin();
        brokerHandle.kill();
        brokerHandle.release();
      } else if (child) {
        try { child.stdin.end(); } catch { /* ignore */ }
        killGracefully(child);
      }
    }
  }
}
