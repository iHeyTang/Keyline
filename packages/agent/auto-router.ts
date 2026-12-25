import {
  normalizeReasoningEffort,
  type AgentProfile,
  type AutoRoutingBias,
  type AutoRoutingTier,
  type KeylineAiAutoTiers,
  type ReasoningEffortLevel,
  type RunRoutingInfo,
  type RunRoutingReasonCode,
  type RuntimeAutoTierTarget,
  type RuntimeEngineAutoPolicy,
  type RuntimeModelCatalog,
  type RuntimeModelMode,
  type RuntimeModelOption,
  type RuntimePoolSettings,
  type RuntimeProviderRecord,
  type TaskKind,
} from "./protocol.ts";
import { findRuntimeCatalogEntry, KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

export const AUTO_ROUTING_TIERS: readonly AutoRoutingTier[] = ["fast", "standard", "deep"] as const;
export const AUTO_CAPABLE_PRESETS = new Set(["keyline", "codex", "claude", "agy", "gemini"]);
export const REASONING_EFFORT_PRESETS = new Set(["keyline", "codex", "claude", "agy"]);
const DEFAULT_STICKY_TTL_MS = 30 * 60_000;
const MAX_STICKY_ENTRIES = 512;

const TIER_RANK: Record<AutoRoutingTier, number> = {
  fast: 0,
  standard: 1,
  deep: 2,
};

const COMPLEX_PATTERN = /(架构|重构|安全审计|并发|死锁|迁移|全量|跨模块|多文件|性能优化|源码分析|根因分析|系统设计|方案设计|design doc|architect|refactor|security audit|migration|concurrency|root cause|distributed|benchmark|deep dive)/i;
const RESEARCH_COMPLEX_PATTERN = /(交叉验证|逐[个页项]核|多站点|逐一对比|竞品调研|深度调研|跨网页|批量整理)/;
const CODING_PATTERN = /(代码|源码|仓库|修复|调试|实现|编写|补丁|单元测试|单测|回归测试|报错|编译|构建|类型错误|排查|接口|堆栈|异常|性能|日志|bug|fix|debug|implement|patch|apply_patch|edit_file|read_file|typescript|javascript|python|rust|golang|git\s|npm\s|cargo\s|pytest|vitest|issue\b|pr\b|500\b|404\b|stack\s*trace|exception)/i;
const OFFICE_OR_WEB_PATTERN = /(文档|表格|汇总|工作簿|报告|汇报|幻灯片|演示稿|PPT|PDF|Word|Excel|docx|xlsx|网页|网站|浏览器|https?:)/i;
const SIMPLE_PATTERN = /(翻译|润色|摘要|总结|格式化|提取|分类|改写|拼写|简报|日报|巡检|提醒|解释一下|是什么|啥意思|什么意思|帮我改一下语气|纠错|summarize|translate|format|extract|classify|proofread|triage|status check|headline|rewrite|polish|what is\b)/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeModelId(raw: unknown): string | undefined {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean || clean.length > 160 || /[\0\r\n]/.test(clean)) return undefined;
  return clean;
}

export function normalizeAutoRoutingTier(raw: unknown): AutoRoutingTier | undefined {
  if (raw === "fast" || raw === "standard" || raw === "deep") return raw;
  return undefined;
}

export function normalizeAutoRoutingBias(raw: unknown): AutoRoutingBias | undefined {
  if (raw === "economy" || raw === "balanced" || raw === "quality") return raw;
  return undefined;
}

export function normalizeRuntimeModelMode(raw: unknown): RuntimeModelMode | undefined {
  if (raw === "auto" || raw === "default" || raw === "fixed") return raw;
  return undefined;
}

export function resolveProviderPresetKey(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): string {
  if (!provider) return "";
  if (provider.id === KEYLINE_RUNTIME_ID || provider.preset === "keyline") return "keyline";
  const catalogPreset = findRuntimeCatalogEntry(provider)?.preset;
  const raw = (provider.preset ?? catalogPreset ?? "").trim().toLowerCase();
  if (raw) return raw;
  const cmd = provider.command?.trim();
  if (cmd) {
    const tail = cmd.split(/[\\/]/).pop() ?? "";
    const exe = tail.toLowerCase().replace(/\.(exe|cmd|bat|mjs|cjs|js)$/i, "");
    if (exe) return exe;
  }
  return provider.kind === "acp_local" ? "acp" : "";
}

export function providerSupportsReasoningEffort(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): boolean {
  if (!provider) return false;
  return REASONING_EFFORT_PRESETS.has(resolveProviderPresetKey(provider));
}

export function providerSupportsAutoRouting(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): boolean {
  if (!provider) return false;
  const preset = resolveProviderPresetKey(provider);
  return AUTO_CAPABLE_PRESETS.has(preset) || REASONING_EFFORT_PRESETS.has(preset);
}

export function readAgentModelMode(
  agent?: Pick<AgentProfile, "runtimeOverride" | "runtimeProviderId"> | null,
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): RuntimeModelMode {
  const pinnedModel = normalizeModelId(agent?.runtimeOverride?.model);
  if (pinnedModel) return "fixed";
  const explicit = normalizeRuntimeModelMode(agent?.runtimeOverride?.modelMode);
  if (explicit) {
    if (explicit === "auto" && provider && !providerSupportsAutoRouting(provider)) {
      return "default";
    }
    return explicit;
  }
  const isKeyline = provider?.id === KEYLINE_RUNTIME_ID
    || provider?.preset === "keyline"
    || agent?.runtimeProviderId === KEYLINE_RUNTIME_ID;
  return isKeyline ? "auto" : "default";
}

export function readAgentReasoningEffort(
  agent?: Pick<AgentProfile, "runtimeOverride" | "reasoningEffort"> | null,
): ReasoningEffortLevel | undefined {
  return normalizeReasoningEffort(
    (agent?.runtimeOverride as Record<string, unknown> | undefined)?.reasoningEffort
    ?? agent?.reasoningEffort,
  );
}

export function readAgentAutoBias(
  agent?: Pick<AgentProfile, "runtimeOverride"> | null,
  poolSettings?: RuntimePoolSettings | null,
  engineKey?: string,
): AutoRoutingBias {
  const fromAgent = normalizeAutoRoutingBias(agent?.runtimeOverride?.autoBias);
  if (fromAgent) return fromAgent;
  const fromEngine = engineKey
    ? normalizeAutoRoutingBias(poolSettings?.autoByEngine?.[engineKey]?.bias)
    : undefined;
  return fromEngine ?? "balanced";
}

export function normalizeEngineAutoPolicy(raw: unknown): RuntimeEngineAutoPolicy {
  const rec = asRecord(raw);
  if (!rec) return {};
  const bias = normalizeAutoRoutingBias(rec.bias);
  const rawTiers = asRecord(rec.tiers);
  const tiers: Partial<Record<AutoRoutingTier, RuntimeAutoTierTarget>> = {};
  if (rawTiers) {
    for (const tier of AUTO_ROUTING_TIERS) {
      const entry = asRecord(rawTiers[tier]);
      if (!entry) continue;
      const model = normalizeModelId(entry.model);
      const reasoningEffort = normalizeReasoningEffort(entry.reasoningEffort);
      if (model || reasoningEffort) {
        tiers[tier] = {
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
      }
    }
  }
  return {
    ...(Object.keys(tiers).length > 0 ? { tiers } : {}),
    ...(bias && bias !== "balanced" ? { bias } : {}),
  };
}

export function isEngineAutoPolicyEmpty(policy?: RuntimeEngineAutoPolicy | null): boolean {
  if (!policy) return true;
  const hasBias = Boolean(policy.bias && policy.bias !== "balanced");
  const hasTiers = Boolean(policy.tiers && Object.keys(policy.tiers).length > 0);
  return !hasBias && !hasTiers;
}

export interface ComplexityClassificationInput {
  prompt: string;
  attachmentCount?: number;
  hasCodeWorkspace?: boolean;
  readOnly?: boolean;
  quickMode?: boolean;
  taskKind?: TaskKind;
  tierOverride?: AutoRoutingTier;
  bias?: AutoRoutingBias;
}

export interface ComplexityClassification {
  tier: AutoRoutingTier;
  reasonCode: RunRoutingReasonCode;
  reasonLabel: string;
  score: number;
  isComplex: boolean;
  isCoding: boolean;
  isOfficeOrWeb: boolean;
}

export function classifyTaskComplexity(input: ComplexityClassificationInput): ComplexityClassification {
  const clean = (input.prompt ?? "").trim();
  const attachmentCount = Math.max(0, input.attachmentCount ?? 0);
  const bias = input.bias ?? "balanced";

  const hasWebDocCombo = /(网页|网站|浏览器|https?:)/i.test(clean)
    && /(汇报|报告|幻灯片|ppt|docx|xlsx|pdf)/i.test(clean);
  const hasResearchComplex = RESEARCH_COMPLEX_PATTERN.test(clean);
  const complexMatches = clean.match(new RegExp(COMPLEX_PATTERN.source, "gi"));
  const distinctComplexHits = new Set((complexMatches ?? []).map((m) => m.toLowerCase())).size;
  const hasComplexKeyword = distinctComplexHits > 0;
  const hasCodingKeyword = CODING_PATTERN.test(clean);
  const hasSimpleKeyword = SIMPLE_PATTERN.test(clean);
  const hasCodeFence = clean.includes("```");
  const multiStepMatches = clean.match(/(?:^|\n)\s*(?:\d+[.、)]|[-*])\s+\S/g);
  const hasMultiStepPlan = (multiStepMatches?.length ?? 0) >= 3;

  let score = 0;
  if (clean.length <= 140) {
    // Concise prompts with explicit high-complexity engineering keywords shouldn't be penalized for brevity
    score -= (hasComplexKeyword && !hasSimpleKeyword) ? 0 : 2;
  } else if (clean.length >= 1_200) score += 3;
  else if (clean.length >= 450) score += 1;
  if (attachmentCount >= 3) score += 2;
  else if (attachmentCount >= 1) score += 1;
  if (hasCodeFence) score += 1;
  if (hasMultiStepPlan) score += 1;
  if (distinctComplexHits >= 2) score += 4;
  else if (distinctComplexHits === 1) score += 3;
  if (hasResearchComplex) score += 3;
  if (hasWebDocCombo) score += 3;
  if (hasCodingKeyword && !hasSimpleKeyword) score += 1;
  if (hasSimpleKeyword && distinctComplexHits < 2 && !hasResearchComplex) score -= 2;

  const isComplex = score >= 3 || hasWebDocCombo || hasResearchComplex;
  const isCoding = hasCodingKeyword && !hasSimpleKeyword;
  const isOfficeOrWeb = OFFICE_OR_WEB_PATTERN.test(clean) || attachmentCount > 0;

  if (input.tierOverride) {
    return {
      tier: input.tierOverride,
      reasonCode: input.tierOverride === "deep" ? "manual_deep_retry" : "manual_override",
      reasonLabel: input.tierOverride === "deep" ? "已手动启用深度档" : "已按指定档位执行",
      score,
      isComplex: input.tierOverride === "deep" || isComplex,
      isCoding,
      isOfficeOrWeb,
    };
  }

  if (input.quickMode) {
    return {
      tier: "fast",
      reasonCode: "quick_mode",
      reasonLabel: "快捷问答",
      score,
      isComplex: false,
      isCoding: false,
      isOfficeOrWeb: false,
    };
  }

  const deepThreshold = bias === "quality" ? 2 : bias === "economy" ? 4 : 3;
  const fastMaxChars = bias === "economy" ? 360 : bias === "quality" ? 160 : 260;
  const fastMaxScore = bias === "economy" ? 0 : bias === "quality" ? -2 : -1;

  // Hard review / complex promotion
  if (score >= deepThreshold || hasWebDocCombo || hasResearchComplex || (input.taskKind === "review" && (hasCodingKeyword || Boolean(input.hasCodeWorkspace)))) {
    return {
      tier: "deep",
      reasonCode: "complex_task",
      reasonLabel: hasWebDocCombo
        ? "网页与文档综合任务"
        : hasResearchComplex
          ? "多源核对或深度调研任务"
          : hasComplexKeyword
            ? "检测到复杂架构或深层推理任务"
            : input.taskKind === "review"
              ? "独立复核与质量审查"
              : "长上下文或多文件综合任务",
      score,
      isComplex: true,
      isCoding,
      isOfficeOrWeb,
    };
  }

  // L0 Fail-Up guardrail: writable code workspace + coding/debug intent never drops to fast
  const codeWorkspaceGuard = Boolean(input.hasCodeWorkspace && !input.readOnly && (hasCodingKeyword || hasCodeFence));
  if (codeWorkspaceGuard || isCoding) {
    return {
      tier: "standard",
      reasonCode: "coding_workspace",
      reasonLabel: "常规代码与工程排查",
      score,
      isComplex: false,
      isCoding: true,
      isOfficeOrWeb,
    };
  }

  // High-confidence fast lane only (Fail-Up: uncertain tasks stay on standard)
  const highConfidenceSimple = !isOfficeOrWeb
    && attachmentCount === 0
    && !hasCodeFence
    && !hasMultiStepPlan
    && !hasCodingKeyword
    && !hasComplexKeyword
    && clean.length <= fastMaxChars
    && (hasSimpleKeyword || (score <= fastMaxScore && clean.length <= (bias === "economy" ? 200 : 120)));

  if (highConfidenceSimple) {
    return {
      tier: "fast",
      reasonCode: "simple_qa",
      reasonLabel: hasSimpleKeyword ? "轻量文字或速答任务" : "简短日常问答",
      score,
      isComplex: false,
      isCoding: false,
      isOfficeOrWeb: false,
    };
  }

  return {
    tier: "standard",
    reasonCode: "general_task",
    reasonLabel: isOfficeOrWeb ? "文档或网页常规任务" : "常规通用任务",
    score,
    isComplex: false,
    isCoding: false,
    isOfficeOrWeb,
  };
}

export class StickyTierTracker {
  private readonly entries = new Map<string, { tier: AutoRoutingTier; updatedAt: number }>();

  apply(
    scopeKey: string,
    rawTier: AutoRoutingTier,
    now = Date.now(),
    opts?: { forceReset?: boolean; ttlMs?: number },
  ): { tier: AutoRoutingTier; stickyApplied: boolean } {
    const ttlMs = opts?.ttlMs ?? DEFAULT_STICKY_TTL_MS;
    if (opts?.forceReset) {
      this.entries.delete(scopeKey);
      return { tier: rawTier, stickyApplied: false };
    }
    const existing = this.entries.get(scopeKey);
    if (!existing || now - existing.updatedAt > ttlMs) {
      if (existing) this.entries.delete(scopeKey);
      return { tier: rawTier, stickyApplied: false };
    }
    if (TIER_RANK[existing.tier] > TIER_RANK[rawTier]) {
      return { tier: existing.tier, stickyApplied: true };
    }
    return { tier: rawTier, stickyApplied: false };
  }

  record(scopeKey: string, tier: AutoRoutingTier, now = Date.now()): void {
    const existing = this.entries.get(scopeKey);
    const nextTier = existing && now - existing.updatedAt <= DEFAULT_STICKY_TTL_MS && TIER_RANK[existing.tier] > TIER_RANK[tier]
      ? existing.tier
      : tier;
    this.entries.delete(scopeKey);
    this.entries.set(scopeKey, { tier: nextTier, updatedAt: now });
    while (this.entries.size > MAX_STICKY_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(scopeKey: string): void {
    this.entries.delete(scopeKey);
  }

  clearChannel(channelId: string, agentId?: string): void {
    const prefix = agentId ? `${channelId}\0${agentId}\0` : `${channelId}\0`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}

export function stickyTierScopeKey(params: {
  channelId: string;
  agentId: string;
  taskScope?: string;
  providerId: string;
}): string {
  return `${params.channelId}\0${params.agentId}\0${params.taskScope || "direct"}\0${params.providerId}`;
}

function findCatalogModel(models: readonly RuntimeModelOption[] | undefined, pattern: RegExp): string | undefined {
  if (!models?.length) return undefined;
  return models.find((m) => pattern.test(m.id) || pattern.test(m.displayName))?.id;
}

function inferKeylineAutoTiers(catalog?: RuntimeModelCatalog | null): KeylineAiAutoTiers | undefined {
  if (catalog?.autoTiers) return catalog.autoTiers;
  const models = catalog?.models ?? [];
  if (!models.length) return undefined;
  const defaultId = catalog?.configuredDefault || catalog?.cloudDefault || models[0]!.id;
  const fast = findCatalogModel(models, /(?:flash|lite|mini|haiku)/i) ?? defaultId;
  const deep = models.find((m) =>
    /(?:pro|reasoner|opus|sonnet|gpt-[56]|o[34])/i.test(m.id)
    && !/(?:flash|lite|mini|haiku)/i.test(m.id),
  )?.id ?? defaultId;
  return { fast, standard: defaultId, deep };
}

export interface DefaultEngineTierPlan {
  tiers: Record<AutoRoutingTier, RuntimeAutoTierTarget>;
  quickModeTarget?: RuntimeAutoTierTarget;
}

export function buildDefaultEngineTierPlan(params: {
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind">;
  catalog?: RuntimeModelCatalog | null;
  cloudAutoTiers?: KeylineAiAutoTiers | null;
}): DefaultEngineTierPlan {
  const preset = resolveProviderPresetKey(params.provider);
  const models = params.catalog?.models ?? [];

  if (preset === "keyline") {
    const tiers = params.cloudAutoTiers ?? inferKeylineAutoTiers(params.catalog);
    const fastModel = tiers?.fast;
    const standardModel = tiers?.standard;
    const deepModel = tiers?.deep;
    const isStandardDeepSeek = Boolean(standardModel && /^deepseek-/i.test(standardModel));
    return {
      tiers: {
        fast: { ...(fastModel ? { model: fastModel } : {}), reasoningEffort: "off" },
        standard: { ...(standardModel ? { model: standardModel } : {}), reasoningEffort: isStandardDeepSeek ? "off" : "low" },
        deep: { ...(deepModel ? { model: deepModel } : {}), reasoningEffort: "high" },
      },
    };
  }

  if (preset === "codex") {
    // Same primary model across all tiers: preserves externalSessionId & KV cache with zero breaks.
    return {
      tiers: {
        fast: { reasoningEffort: "low" },
        standard: { reasoningEffort: "medium" },
        deep: { reasoningEffort: "high" },
      },
    };
  }

  if (preset === "claude") {
    const sonnet = findCatalogModel(models, /\bsonnet\b|claude-sonnet/i);
    const opus = findCatalogModel(models, /\bopus\b|claude-opus/i);
    const haiku = findCatalogModel(models, /\bhaiku\b|claude-haiku/i);
    // Locked decision: fast uses Sonnet + low to preserve Claude CLI resume & 10% Prompt Cache;
    // stateless quickMode uses Haiku + low for instant zero-context answers.
    return {
      tiers: {
        fast: { ...(sonnet ? { model: sonnet } : {}), reasoningEffort: "low" },
        standard: { ...(sonnet ? { model: sonnet } : {}), reasoningEffort: "medium" },
        deep: { ...(opus || sonnet ? { model: opus || sonnet } : {}), reasoningEffort: "high" },
      },
      ...(haiku ? { quickModeTarget: { model: haiku, reasoningEffort: "low" } } : {}),
    };
  }

  if (preset === "agy") {
    return {
      tiers: {
        fast: { reasoningEffort: "low" },
        standard: { reasoningEffort: "medium" },
        deep: { reasoningEffort: "high" },
      },
    };
  }

  if (preset === "gemini") {
    const flash = findCatalogModel(models, /gemini.*flash/i);
    const pro = findCatalogModel(models, /gemini.*pro/i);
    return {
      tiers: {
        fast: { ...(flash ? { model: flash } : {}) },
        standard: { ...(flash ? { model: flash } : {}) },
        deep: { ...(pro || flash ? { model: pro || flash } : {}) },
      },
    };
  }

  return {
    tiers: {
      fast: { reasoningEffort: "low" },
      standard: { reasoningEffort: "medium" },
      deep: { reasoningEffort: "high" },
    },
  };
}

export interface AutoRouteDecision {
  /** Concrete model ID to use for this run, or undefined to inherit engine default. */
  model?: string;
  /** Concrete reasoning effort to use for this run, if engine supports it. */
  reasoningEffort?: ReasoningEffortLevel;
  /** Provenance attached to the Run `started` event. */
  routing: RunRoutingInfo;
  /** Effective tier resolved (when Auto or effort-auto ran). */
  tier?: AutoRoutingTier;
}

export function resolveAutoRouteForTurn(params: {
  agent: Pick<AgentProfile, "runtimeOverride" | "runtimeProviderId" | "reasoningEffort">;
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind" | "config">;
  engineKey: string;
  poolSettings?: RuntimePoolSettings | null;
  catalog?: RuntimeModelCatalog | null;
  cloudAutoTiers?: KeylineAiAutoTiers | null;
  prompt: string;
  attachmentCount?: number;
  hasCodeWorkspace?: boolean;
  readOnly?: boolean;
  quickMode?: boolean;
  taskKind?: TaskKind;
  explicitReasoningEffort?: ReasoningEffortLevel;
  tierOverride?: AutoRoutingTier;
  escalatedFromRunId?: string;
  stickyTracker?: StickyTierTracker;
  stickyScopeKey?: string;
  now?: number;
}): AutoRouteDecision {
  const modelMode = readAgentModelMode(params.agent, params.provider);
  const supportsEffort = providerSupportsReasoningEffort(params.provider);
  const preset = resolveProviderPresetKey(params.provider);
  const pinnedAgentEffort = readAgentReasoningEffort(params.agent);
  const providerEffort = normalizeReasoningEffort(params.provider.config?.reasoningEffort);
  const manualEffort = params.explicitReasoningEffort ?? pinnedAgentEffort;
  const bias = readAgentAutoBias(params.agent, params.poolSettings, params.engineKey);
  const engineAutoPolicy = params.poolSettings?.autoByEngine?.[params.engineKey];
  const isManualDeep = params.tierOverride === "deep";

  const wantsModelAuto = (modelMode === "auto" && providerSupportsAutoRouting(params.provider)) || isManualDeep;
  const wantsEffortAuto = supportsEffort && !manualEffort && !providerEffort && !params.quickMode;

  if (!wantsModelAuto && !wantsEffortAuto) {
    const effort = params.quickMode ? "low" : (manualEffort ?? providerEffort);
    const fixedModel = modelMode === "fixed" ? normalizeModelId(params.agent.runtimeOverride?.model) : undefined;
    return {
      ...(fixedModel ? { model: fixedModel } : {}),
      ...(effort && supportsEffort ? { reasoningEffort: effort } : {}),
      routing: {
        mode: modelMode,
        ...(effort && supportsEffort
          ? { reasoningEffort: effort, effortSource: params.quickMode ? "quick_mode" : "manual" }
          : {}),
      },
    };
  }

  const rawClass = classifyTaskComplexity({
    prompt: params.prompt,
    attachmentCount: params.attachmentCount,
    hasCodeWorkspace: params.hasCodeWorkspace,
    readOnly: params.readOnly,
    quickMode: params.quickMode,
    taskKind: params.taskKind,
    tierOverride: params.tierOverride,
    bias,
  });

  let effectiveTier = rawClass.tier;
  let stickyApplied = false;
  if (params.stickyTracker && params.stickyScopeKey && !params.quickMode) {
    const sticky = params.stickyTracker.apply(params.stickyScopeKey, rawClass.tier, params.now);
    effectiveTier = sticky.tier;
    stickyApplied = sticky.stickyApplied && !params.tierOverride;
  }

  const plan = buildDefaultEngineTierPlan({
    provider: params.provider,
    catalog: params.catalog,
    cloudAutoTiers: params.cloudAutoTiers,
  });
  const customTierTarget = preset !== "keyline" ? engineAutoPolicy?.tiers?.[effectiveTier] : undefined;
  const baseTarget = params.quickMode && !customTierTarget && plan.quickModeTarget
    ? plan.quickModeTarget
    : plan.tiers[effectiveTier];

  const resolvedModel = wantsModelAuto
    ? (customTierTarget?.model ?? baseTarget?.model)
    : (modelMode === "fixed" ? normalizeModelId(params.agent.runtimeOverride?.model) : undefined);

  // Deep retry escalates effort to xhigh on engines that support xhigh/max (codex, claude, agy)
  const deepRetryEffort: ReasoningEffortLevel | undefined = isManualDeep && supportsEffort
    ? (preset === "keyline" ? "high" : "xhigh")
    : undefined;

  const autoEffort = deepRetryEffort ?? customTierTarget?.reasoningEffort ?? baseTarget?.reasoningEffort;
  const resolvedEffort = supportsEffort
    ? (params.quickMode ? (preset === "keyline" ? "off" : "low") : (manualEffort ?? autoEffort))
    : undefined;

  const reasonCode: RunRoutingReasonCode = isManualDeep
    ? "manual_deep_retry"
    : stickyApplied
      ? "sticky_carryover"
      : rawClass.reasonCode;
  const reasonLabel = isManualDeep
    ? "深度重做"
    : stickyApplied
      ? "沿用本轮深度上下文"
      : rawClass.reasonLabel;

  return {
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
    tier: effectiveTier,
    routing: {
      mode: isManualDeep ? "manual_deep" : (wantsModelAuto ? "auto" : modelMode),
      tier: effectiveTier,
      ...(resolvedEffort ? {
        reasoningEffort: resolvedEffort,
        effortSource: params.quickMode ? "quick_mode" : (manualEffort && !isManualDeep ? "manual" : "auto"),
      } : {}),
      reasonCode,
      reasonLabel,
      ...(stickyApplied ? { stickyApplied: true } : {}),
      ...(params.escalatedFromRunId ? { escalatedFromRunId: params.escalatedFromRunId } : {}),
    },
  };
}

export function canDeepRetryRun(params: {
  status?: string;
  routing?: RunRoutingInfo;
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null;
  catalog?: RuntimeModelCatalog | null;
  currentModel?: string;
}): boolean {
  if (!params.status || params.status === "running") return false;
  if (!params.provider || !providerSupportsAutoRouting(params.provider)) return false;

  const routing = params.routing;
  const preset = resolveProviderPresetKey(params.provider);
  const supportsEffort = providerSupportsReasoningEffort(params.provider);

  // If this turn already ran as manual_deep at max effort, don't clutter with a redundant button
  if (routing?.mode === "manual_deep") {
    const maxEffort: ReasoningEffortLevel = preset === "keyline" ? "high" : "xhigh";
    if (!supportsEffort || routing.reasoningEffort === maxEffort) {
      return false;
    }
  }

  // If tier wasn't deep yet, we can always escalate
  if (routing?.tier && routing.tier !== "deep") return true;

  // If effort can still be raised (e.g. non-auto fixed model or standard/high -> xhigh on Codex/Claude/agy)
  if (supportsEffort) {
    const maxEffort: ReasoningEffortLevel = preset === "keyline" ? "high" : "xhigh";
    if (routing?.reasoningEffort !== maxEffort) return true;
  }

  // If catalog has a stronger deep model different from currentModel
  const plan = buildDefaultEngineTierPlan({ provider: params.provider, catalog: params.catalog });
  const deepModel = plan.tiers.deep.model;
  if (deepModel && params.currentModel && deepModel.toLowerCase() !== params.currentModel.trim().toLowerCase()) {
    return true;
  }
  return false;
}
