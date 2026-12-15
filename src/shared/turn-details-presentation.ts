import type {
  AgentProfile,
  MatterRunSummary,
  Run,
  RunStatus,
  RuntimeKind,
  RuntimeProviderRecord,
  RunUsage,
  ToolExecution,
} from "../../packages/agent/protocol.ts";
import {
  formatCompactTokens,
  formatElapsedDuration,
} from "../../packages/agent/execution-trace.ts";

export type TurnDetailsStatusTone = "done" | "accent" | "warn" | "error" | "muted";

export interface TurnDetailsTokenSummary {
  hasTokenUsage: boolean;
  inputLabel?: string;
  outputLabel?: string;
  totalCompactLabel?: string;
  cachedInputLabel?: string;
  cacheWriteLabel?: string;
  reasoningLabel?: string;
  costLabel?: string;
}

export interface TurnDetailsViewModel {
  status: RunStatus;
  statusLabel: string;
  statusTone: TurnDetailsStatusTone;
  modelLabel: string;
  modelIsFallback: boolean;
  engineLabel?: string;
  durationLabel?: string;
  toolsSummary?: string;
  finishedAtLabel?: string;
  tokens: TurnDetailsTokenSummary;
}

export interface TurnDetailsInput {
  status: RunStatus;
  runtimeKind?: RuntimeKind | "builtin_api";
  runtimeProviderId?: string;
  runtimeModel?: string;
  usage?: RunUsage;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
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
const exactTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const STATUS_META: Record<RunStatus, { label: string; tone: TurnDetailsStatusTone }> = {
  completed: { label: "已完成", tone: "done" },
  running: { label: "执行中", tone: "accent" },
  failed: { label: "已失败", tone: "error" },
  stopped: { label: "已停止", tone: "muted" },
  interrupted: { label: "已中断", tone: "warn" },
};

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
  if (valid < 1_000) return "< 1 秒";
  return formatElapsedDuration(Math.round(valid / 1_000));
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
  runtimeKind: RuntimeKind | "builtin_api" | undefined,
  runtimeProviderId: string | undefined,
): string | undefined {
  const providerName = provider?.name?.trim();
  if (providerName) return providerName;
  if (runtimeKind === "acp_local") return "ACP 本地代理";
  if (runtimeKind === "cli_process") return "CLI 本地引擎";
  if (runtimeKind === "builtin_api") return "内置模型";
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
    return { label: "内置默认", isFallback: true };
  }
  return { label: "引擎默认", isFallback: true };
}

function buildTokenSummary(usage: RunUsage | undefined): TurnDetailsTokenSummary {
  if (!usage) {
    return { hasTokenUsage: false };
  }

  const inputTokens = nonNegativeFinite(usage.inputTokens);
  const outputTokens = nonNegativeFinite(usage.outputTokens);
  const cachedInputTokens = nonNegativeFinite(usage.cachedInputTokens);
  const cacheWriteTokens = nonNegativeFinite(usage.cacheWriteTokens);
  const reasoningTokens = nonNegativeFinite(usage.reasoningTokens);
  const costUsd = nonNegativeFinite(usage.costUsd);

  const hasPositiveTokens = (inputTokens ?? 0) > 0
    || (outputTokens ?? 0) > 0
    || (cachedInputTokens ?? 0) > 0
    || (cacheWriteTokens ?? 0) > 0
    || (reasoningTokens ?? 0) > 0;

  const costLabel = costUsd !== undefined && costUsd > 0
    ? formatTurnCostUsd(costUsd)
    : undefined;

  if (!hasPositiveTokens) {
    return {
      hasTokenUsage: false,
      ...(costLabel ? { costLabel } : {}),
    };
  }

  const inputVal = inputTokens ?? 0;
  const outputVal = outputTokens ?? 0;
  const cachedVal = cachedInputTokens ?? 0;
  const cacheWriteVal = cacheWriteTokens ?? 0;

  // OpenAI/Codex/Gemini report cachedInputTokens as a subset of inputTokens,
  // whereas Anthropic reports cache_read/cache_creation separately from uncached input_tokens.
  const separateCacheAccounting = cachedVal > inputVal;
  const effectiveTotal = separateCacheAccounting
    ? inputVal + cachedVal + cacheWriteVal + outputVal
    : inputVal + outputVal;

  let cachedInputLabel: string | undefined;
  if (cachedVal > 0) {
    if (!separateCacheAccounting && inputVal > 0) {
      const pct = Math.min(100, Math.round((cachedVal / inputVal) * 100));
      cachedInputLabel = `${formatExactTokens(cachedVal)} (${pct}%)`;
    } else {
      cachedInputLabel = formatExactTokens(cachedVal);
    }
  }

  return {
    hasTokenUsage: true,
    ...(inputTokens !== undefined ? { inputLabel: formatExactTokens(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputLabel: formatExactTokens(outputTokens) } : {}),
    ...(effectiveTotal > 0 ? { totalCompactLabel: `${formatCompactTokens(effectiveTotal)} tok` } : {}),
    ...(cachedInputLabel ? { cachedInputLabel } : {}),
    ...(cacheWriteVal > 0 ? { cacheWriteLabel: formatExactTokens(cacheWriteVal) } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0
      ? { reasoningLabel: formatExactTokens(reasoningTokens) }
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
  return failed > 0 ? `${tools.length} 次（${failed} 次失败）` : `${tools.length} 次`;
}

export function buildTurnDetails(input: TurnDetailsInput): TurnDetailsViewModel {
  const statusMeta = STATUS_META[input.status] ?? STATUS_META.completed;
  const model = resolveModelLabel(input);
  const engineLabel = resolveEngineLabel(input.provider, input.runtimeKind, input.runtimeProviderId);

  const computedDurationMs = input.durationMs !== undefined
    ? input.durationMs
    : (input.startedAt !== undefined && input.finishedAt !== undefined && input.finishedAt >= input.startedAt
      ? input.finishedAt - input.startedAt
      : undefined);

  const durationLabel = formatTurnDuration(computedDurationMs);
  const toolsSummary = summarizeTools(input.tools);
  const finishedAtLabel = typeof input.finishedAt === "number" && Number.isFinite(input.finishedAt) && input.finishedAt > 0
    ? exactTimeFormatter.format(input.finishedAt)
    : undefined;

  return {
    status: input.status,
    statusLabel: statusMeta.label,
    statusTone: statusMeta.tone,
    modelLabel: model.label,
    modelIsFallback: model.isFallback,
    ...(engineLabel ? { engineLabel } : {}),
    ...(durationLabel ? { durationLabel } : {}),
    ...(toolsSummary ? { toolsSummary } : {}),
    ...(finishedAtLabel ? { finishedAtLabel } : {}),
    tokens: buildTokenSummary(input.usage),
  };
}

export function buildTurnDetailsFromRun(
  run: Run,
  opts: { provider?: RuntimeProviderRecord; agent?: AgentProfile } = {},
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
    usage: run.usage,
    startedAt: run.createdAt,
    finishedAt,
    durationMs,
    tools: run.tools,
    provider: opts.provider,
    agent: opts.agent,
  });
}

export function buildTurnDetailsFromMatterRun(
  summary: MatterRunSummary,
  opts: { provider?: RuntimeProviderRecord; agent?: AgentProfile } = {},
): TurnDetailsViewModel {
  const finishedAt = summary.status === "running"
    ? undefined
    : (summary.finishedAt ?? summary.updatedAt);
  return buildTurnDetails({
    status: summary.status,
    runtimeKind: summary.runtimeKind,
    runtimeProviderId: summary.runtimeProviderId,
    runtimeModel: summary.runtimeModel,
    usage: summary.usage,
    startedAt: summary.startedAt,
    finishedAt,
    durationMs: summary.durationMs,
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
