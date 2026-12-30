import type {
  AgentProfile,
  MatterRunSessionMode,
  MatterRunSummary,
  ReasoningEffortLevel,
  Run,
  RunStatus,
  RuntimeKind,
  RuntimeProviderRecord,
  RunUsage,
  ToolExecution,
} from "../../packages/agent/protocol.ts";
import { formatReasoningEffortLabel } from "../../packages/agent/reasoning-effort.ts";
import { KEYLINE_RUNTIME_ID } from "../../packages/agent/runtime-catalog.ts";
import { formatCompactTokens, resolveUsageBreakdown } from "../../packages/agent/execution-trace.ts";
import { getIntlLocale, tr } from "./i18n.ts";

export type TurnDetailsStatusTone = "done" | "accent" | "warn" | "error" | "muted";

export interface TurnDetailsTokenSummary {
  hasTokenUsage: boolean;
  inputLabel?: string;
  outputLabel?: string;
  totalCompactLabel?: string;
  cachedInputLabel?: string;
  uncachedInputLabel?: string;
  cacheWriteLabel?: string;
  reasoningLabel?: string;
  costLabel?: string;
}

export interface TurnDetailsViewModel {
  status: RunStatus;
  isRunning: boolean;
  statusLabel: string;
  statusTone: TurnDetailsStatusTone;
  modelLabel: string;
  modelIsFallback: boolean;
  engineLabel?: string;
  effortLabel?: string;
  sessionLabel?: string;
  sessionTone?: TurnDetailsStatusTone;
  durationLabel?: string;
  toolsSummary?: string;
  finishedAtLabel?: string;
  tokens: TurnDetailsTokenSummary;
}

export interface TurnDetailsInput {
  status: RunStatus;
  runtimeKind?: Run["runtimeKind"];
  runtimeProviderId?: string;
  runtimeModel?: string;
  reasoningEffort?: ReasoningEffortLevel;
  sessionMode?: MatterRunSessionMode;
  usage?: RunUsage;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  nowMs?: number;
  tools?: readonly ToolExecution[];
  provider?: RuntimeProviderRecord;
  agent?: AgentProfile;
}

export interface TurnDetailsPopoverPosition {
  top?: number;
  bottom?: number;
  left: number;
  maxHeight: number;
  placement: "up" | "down";
}

const exactTokenFormatter = new Intl.NumberFormat("en-US");
const exactTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function formatExactTime(timestampMs: number): string {
  const locale = getIntlLocale();
  let formatter = exactTimeFormatterCache.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    exactTimeFormatterCache.set(locale, formatter);
  }
  return formatter.format(timestampMs);
}

function getStatusMeta(status: RunStatus): { label: string; tone: TurnDetailsStatusTone } {
  switch (status) {
    case "completed":
      return { label: tr("已完成", "Completed"), tone: "done" };
    case "running":
      return { label: tr("执行中", "Running"), tone: "accent" };
    case "failed":
      return { label: tr("已失败", "Failed"), tone: "error" };
    case "stopped":
      return { label: tr("已停止", "Stopped"), tone: "muted" };
    case "interrupted":
      return { label: tr("已中断", "Interrupted"), tone: "warn" };
    default:
      return { label: tr("已完成", "Completed"), tone: "done" };
  }
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function formatExactTokens(count: number): string {
  return exactTokenFormatter.format(Math.round(count));
}

export function formatTurnCostUsd(costUsd: number): string {
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatTurnDuration(durationMs: number | undefined): string | undefined {
  const valid = nonNegativeFinite(durationMs);
  if (valid === undefined) return undefined;
  if (valid === 0) return undefined;
  if (valid < 1_000) return tr("< 1 秒", "< 1s");
  const safeSec = Math.max(0, Math.round(valid / 1_000));
  if (safeSec < 60) return tr("{sec} 秒", "{sec}s", { sec: safeSec });
  const minutes = Math.floor(safeSec / 60);
  const rem = safeSec % 60;
  return rem === 0
    ? tr("{mins} 分钟", "{mins}m", { mins: minutes })
    : tr("{mins} 分 {secs} 秒", "{mins}m {secs}s", { mins: minutes, secs: rem });
}

export function resolveTurnProvider(
  runtimeProviderId: string | undefined,
  providersById: ReadonlyMap<string, RuntimeProviderRecord>,
  fallbackAgent?: AgentProfile,
  fallbackProvider?: RuntimeProviderRecord | null,
): RuntimeProviderRecord | undefined {
  const normalizedFallback = fallbackProvider ?? undefined;
  const normalizedRunProvider = runtimeProviderId?.trim();
  if (normalizedRunProvider) {
    const matched = providersById.get(normalizedRunProvider);
    if (matched) return matched;
    if (normalizedFallback && normalizedFallback.id === normalizedRunProvider) {
      return normalizedFallback;
    }
    return undefined;
  }
  const agentProviderId = fallbackAgent?.runtimeProviderId?.trim();
  if (agentProviderId) {
    const matched = providersById.get(agentProviderId);
    if (matched) return matched;
  }
  return normalizedFallback;
}

function resolveEngineLabel(
  provider: RuntimeProviderRecord | undefined,
  runtimeKind: Run["runtimeKind"],
  runtimeProviderId: string | undefined,
): string | undefined {
  const providerName = provider?.name?.trim();
  if (providerName) return providerName;
  if (runtimeKind === "acp_local") return tr("ACP 本地代理", "Local ACP Agent");
  if (runtimeKind === "cli_process") return tr("CLI 本地引擎", "Local CLI Runtime");
  if (runtimeKind === "builtin_api") return tr("内置模型", "Built-in Model");
  if (runtimeKind === "quick_dispatch") return tr("闪派直出", "Quick Dispatch");
  if (runtimeKind === "local_ocr") return tr("本机识别", "On-device OCR");
  const fallbackId = runtimeProviderId?.trim();
  return fallbackId || undefined;
}

function resolveModelLabel(input: TurnDetailsInput): { label: string; isFallback: boolean } {
  const fromUsage = input.usage?.model?.trim();
  if (fromUsage) return { label: fromUsage, isFallback: false };

  const fromRun = input.runtimeModel?.trim();
  if (fromRun) return { label: fromRun, isFallback: false };

  const runProviderId = input.runtimeProviderId?.trim();
  const agentProviderId = input.agent?.runtimeProviderId?.trim();
  const sameProviderAsAgent = !runProviderId || !agentProviderId || runProviderId === agentProviderId;
  const rawAgentModel = input.agent?.runtimeOverride?.model;
  const fromAgent = sameProviderAsAgent && typeof rawAgentModel === "string"
    ? rawAgentModel.trim()
    : "";
  if (fromAgent) return { label: fromAgent, isFallback: false };

  const fromProvider = typeof input.provider?.config?.model === "string"
    ? input.provider.config.model.trim()
    : "";
  if (fromProvider) return { label: fromProvider, isFallback: false };

  if (input.runtimeKind === "builtin_api") {
    return { label: tr("内置默认", "Built-in default"), isFallback: true };
  }
  return { label: tr("引擎默认", "Runtime default"), isFallback: true };
}

function buildTokenSummary(usage: RunUsage | undefined, presetOrProviderId?: string): TurnDetailsTokenSummary {
  if (!usage) {
    return { hasTokenUsage: false };
  }

  const breakdown = resolveUsageBreakdown(usage, presetOrProviderId);
  const costUsd = nonNegativeFinite(usage.costUsd);

  const hasPositiveTokens = (breakdown.totalInputTokens ?? 0) > 0
    || (breakdown.outputTokens ?? 0) > 0
    || (breakdown.cachedInputTokens ?? 0) > 0
    || (breakdown.cacheWriteTokens ?? 0) > 0
    || (breakdown.reasoningTokens ?? 0) > 0
    || breakdown.effectiveTotalTokens > 0;

  const costLabel = costUsd !== undefined && costUsd > 0
    ? formatTurnCostUsd(costUsd)
    : undefined;

  if (!hasPositiveTokens) {
    return {
      hasTokenUsage: false,
      ...(costLabel ? { costLabel } : {}),
    };
  }

  let cachedInputLabel: string | undefined;
  if (breakdown.cachedInputTokens !== undefined) {
    cachedInputLabel = breakdown.cacheHitPercent !== undefined
      ? `${formatExactTokens(breakdown.cachedInputTokens)} (${breakdown.cacheHitPercent}%)`
      : formatExactTokens(breakdown.cachedInputTokens);
  }

  return {
    hasTokenUsage: true,
    ...(breakdown.totalInputTokens !== undefined ? { inputLabel: formatExactTokens(breakdown.totalInputTokens) } : {}),
    ...(breakdown.outputTokens !== undefined ? { outputLabel: formatExactTokens(breakdown.outputTokens) } : {}),
    ...(breakdown.effectiveTotalTokens > 0 ? { totalCompactLabel: `${formatCompactTokens(breakdown.effectiveTotalTokens)} tok` } : {}),
    ...(cachedInputLabel ? { cachedInputLabel } : {}),
    ...(breakdown.uncachedInputTokens !== undefined
      ? { uncachedInputLabel: formatExactTokens(breakdown.uncachedInputTokens) } : {}),
    ...(breakdown.cacheWriteTokens !== undefined ? { cacheWriteLabel: formatExactTokens(breakdown.cacheWriteTokens) } : {}),
    ...(breakdown.reasoningTokens !== undefined && breakdown.reasoningTokens > 0
      ? { reasoningLabel: formatExactTokens(breakdown.reasoningTokens) }
      : {}),
    ...(costLabel ? { costLabel } : {}),
  };
}

function summarizeTools(tools: readonly ToolExecution[] | undefined): string | undefined {
  if (!tools || tools.length === 0) return undefined;
  let failed = 0;
  for (const tool of tools) {
    if (tool.status === "failed") failed += 1;
  }
  const unit = tools.length === 1 ? "call" : "calls";
  return failed > 0
    ? tr("{total} 次（{failed} 次失败）", "{total} {unit} ({failed} failed)", {
      total: tools.length,
      failed,
      unit,
    })
    : tr("{total} 次", "{total} {unit}", { total: tools.length, unit });
}

function formatEffortLabel(effort?: ReasoningEffortLevel): string | undefined {
  if (!effort) return undefined;
  const locale: "zh" | "en" = getIntlLocale().toLowerCase().startsWith("en") ? "en" : "zh";
  return formatReasoningEffortLabel(effort, locale);
}

function formatSessionModeMeta(
  mode?: MatterRunSessionMode,
): { label: string; tone: TurnDetailsStatusTone } | undefined {
  switch (mode) {
    case "resumed":
      return { label: tr("续接原会话（保留缓存）", "Resumed session (cache kept)"), tone: "done" };
    case "clean":
      return { label: tr("干净独立会话（不污染主线）", "Clean isolated session"), tone: "accent" };
    case "fresh":
      return { label: tr("新建会话", "Fresh session"), tone: "muted" };
    default:
      return undefined;
  }
}

export function buildTurnDetails(input: TurnDetailsInput): TurnDetailsViewModel {
  const statusMeta = getStatusMeta(input.status);
  const model = resolveModelLabel(input);
  const engineLabel = resolveEngineLabel(input.provider, input.runtimeKind, input.runtimeProviderId);
  const effortLabel = formatEffortLabel(input.reasoningEffort);
  const sessionMeta = formatSessionModeMeta(input.sessionMode);

  const isRunning = input.status === "running";
  const computedDurationMs = isRunning && typeof input.startedAt === "number" && input.startedAt > 0
    ? Math.max(0, (input.nowMs ?? Date.now()) - input.startedAt)
    : input.durationMs !== undefined
      ? input.durationMs
      : (input.startedAt !== undefined && input.finishedAt !== undefined && input.finishedAt >= input.startedAt
        ? input.finishedAt - input.startedAt
        : undefined);

  const durationLabel = formatTurnDuration(computedDurationMs);
  const toolsSummary = summarizeTools(input.tools);
  const finishedAtLabel = !isRunning && typeof input.finishedAt === "number" && Number.isFinite(input.finishedAt) && input.finishedAt > 0
    ? formatExactTime(input.finishedAt)
    : undefined;

  return {
    status: input.status,
    isRunning,
    statusLabel: statusMeta.label,
    statusTone: statusMeta.tone,
    modelLabel: model.label,
    modelIsFallback: model.isFallback,
    ...(engineLabel ? { engineLabel } : {}),
    ...(effortLabel ? { effortLabel } : {}),
    ...(sessionMeta ? { sessionLabel: sessionMeta.label, sessionTone: sessionMeta.tone } : {}),
    ...(durationLabel ? { durationLabel } : {}),
    ...(toolsSummary ? { toolsSummary } : {}),
    ...(finishedAtLabel ? { finishedAtLabel } : {}),
    tokens: buildTokenSummary(
      input.usage,
      input.provider?.preset ?? input.runtimeProviderId ?? input.provider?.id ?? (input.runtimeKind === "builtin_api" ? "keyline" : undefined),
    ),
  };
}

export function buildTurnDetailsFromRun(
  run: Run,
  opts: { provider?: RuntimeProviderRecord; agent?: AgentProfile; nowMs?: number } = {},
): TurnDetailsViewModel {
  const finishedAt = run.status === "running" ? undefined : (run.updatedAt || run.createdAt);
  const durationMs = finishedAt !== undefined && run.createdAt > 0
    ? Math.max(0, finishedAt - run.createdAt)
    : undefined;
  return buildTurnDetails({
    status: run.status,
    runtimeKind: run.runtimeKind,
    runtimeProviderId: run.runtimeProviderId,
    runtimeModel: run.runtimeModel,
    reasoningEffort: run.reasoningEffort,
    usage: run.usage,
    startedAt: run.createdAt,
    finishedAt,
    durationMs,
    nowMs: opts.nowMs,
    tools: run.tools,
    provider: opts.provider,
    agent: opts.agent,
  });
}

export function buildTurnDetailsFromMatterRun(
  summary: MatterRunSummary,
  opts: { provider?: RuntimeProviderRecord; agent?: AgentProfile; nowMs?: number } = {},
): TurnDetailsViewModel {
  const finishedAt = summary.status === "running"
    ? undefined
    : (summary.finishedAt ?? summary.updatedAt);
  return buildTurnDetails({
    status: summary.status,
    runtimeKind: summary.runtimeKind,
    runtimeProviderId: summary.runtimeProviderId,
    runtimeModel: summary.runtimeModel,
    reasoningEffort: summary.reasoningEffort,
    sessionMode: summary.sessionMode,
    usage: summary.usage,
    startedAt: summary.startedAt,
    finishedAt,
    durationMs: summary.status === "running" && summary.startedAt > 0 ? undefined : summary.durationMs,
    nowMs: opts.nowMs,
    tools: summary.tools,
    provider: opts.provider,
    agent: opts.agent,
  });
}

export function computeTurnDetailsPopoverPosition(
  anchorRect: Pick<DOMRect, "top" | "bottom" | "left" | "right">,
  viewport: { width: number; height: number },
  opts: { popoverWidth?: number; preferredHeight?: number; gap?: number; margin?: number } = {},
): TurnDetailsPopoverPosition {
  const popoverWidth = opts.popoverWidth ?? 272;
  const preferredHeight = opts.preferredHeight ?? 260;
  const gap = opts.gap ?? 6;
  const margin = opts.margin ?? 12;

  const maxLeft = Math.max(margin, viewport.width - popoverWidth - margin);
  const left = Math.min(Math.max(margin, Math.round(anchorRect.left)), Math.round(maxLeft));

  const spaceAbove = anchorRect.top - gap - margin;
  const spaceBelow = viewport.height - anchorRect.bottom - gap - margin;
  const openUp = spaceAbove >= preferredHeight || spaceAbove >= spaceBelow;

  if (openUp) {
    return {
      bottom: Math.max(margin, Math.round(viewport.height - anchorRect.top + gap)),
      left,
      maxHeight: Math.max(150, Math.min(380, Math.floor(spaceAbove))),
      placement: "up",
    };
  }
  return {
    top: Math.max(margin, Math.round(anchorRect.bottom + gap)),
    left,
    maxHeight: Math.max(150, Math.min(380, Math.floor(spaceBelow))),
    placement: "down",
  };
}
