import { fromMarkdown } from "mdast-util-from-markdown";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  clampReasoningEffortForModel,
  providerSupportsReasoningEffort,
  resolveModelSupportedReasoningEfforts,
} from "./reasoning-effort.ts";
import type {
  ReasoningEffortLevel,
  RuntimeModelCatalog,
  RuntimeModelOption,
  RuntimeProviderRecord,
} from "./protocol.ts";

export type SubagentModelTier = "light" | "balanced" | "heavy";

export type SubagentTaskKind =
  | "search_extract"
  | "code_review"
  | "debug_root_cause"
  | "architecture_design"
  | "code_edit"
  | "general";

export const SUBAGENT_TASK_KINDS: readonly SubagentTaskKind[] = [
  "search_extract",
  "code_review",
  "debug_root_cause",
  "architecture_design",
  "code_edit",
  "general",
] as const;

const TASK_KIND_TO_DEFAULT_TIER: Record<SubagentTaskKind, SubagentModelTier> = {
  search_extract: "light",
  code_review: "heavy",
  debug_root_cause: "heavy",
  architecture_design: "heavy",
  code_edit: "balanced",
  general: "balanced",
};

export interface SubagentTierCandidate {
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  tier: SubagentModelTier;
  source: SubagentTierResolution["source"];
  priorQuality: number;
}

export interface KeylineSubagentCloudModel {
  id: string;
  displayName: string;
  supportsImages: boolean;
  supportsReasoning: boolean;
  tier?: SubagentModelTier;
  contextWindow?: number;
  maxTokens?: number;
  supportedReasoningEfforts?: ReasoningEffortLevel[];
}

export interface SubagentTierResolution {
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  tier?: SubagentModelTier;
  source: "explicit" | "catalog_tier" | "heuristic" | "effort_fallback" | "default";
}

/**
 * Compact, cache-stable static scheduling protocol shared by `autonomy-protocol.ts` and
 * `engine.ts` (matter team protocol). Kept strictly static with zero dynamic interpolation
 * so host system prompts never drift or bust prompt caches across turns.
 */
export const SUBAGENT_BIDIRECTIONAL_SCHEDULING_GUIDANCE =
  "【双向子代理调度原则】日常对话与热缓存内 1–2 轮短收尾留在主会话，勿为短活盲拆。"
  + "遇到 ≥3 轮只读检索、≥15K 原始日志/大文件或 ≥2K 长输出（3-15-2）或厚重上下文机械活时，派 `taskKind: \"search_extract\"` / `tier: \"light\"` 隔离处理并只回传结论（可写任务勿降极弱档）。"
  + "遇到高难架构/迁移/安全决策、排查 1 轮未定位根因或深度核查时，派 `tier: \"heavy\"` 并只喂 2K–8K 问题简报与精确切片，勿灌原始日志；连续多轮需重档则建议用户手动切换主模型。默认省略 `engine` 由宿主自动择优；仅用户、记忆或资料库明确指定时显式覆盖。";

const TIER_TO_TARGET_EFFORT: Record<SubagentModelTier, ReasoningEffortLevel> = {
  light: "low",
  balanced: "medium",
  heavy: "high",
};

const ULTRA_WEAK_NANO_RE = /(?:^|[-_./\s(])(?:(?:flash|mini)[-_./\s]+lite|nano|haiku)(?:$|[-_./\s)])/i;

const LIGHT_FAMILY_PRIMARY_RE = /(?:^|[-_./\s(])(?:flash-lite|flash|mini|nano|haiku|fast|lite|air)(?:$|[-_./\s)])/i;
const LIGHT_FAMILY_SECONDARY_RE = /(?:^|[-_./\s(])(?:sonnet|chat|turbo)(?:$|[-_./\s)])/i;

const HEAVY_FAMILY_PRIMARY_RE = /(?:^|[-_./\s(])(?:opus|reasoner|thinking|r1|o[134](?!-mini)|codex|ultra|max)(?:$|[-_./\s)])/i;
const HEAVY_FAMILY_SECONDARY_RE = /(?:^|[-_./\s(])(?:pro|neon)(?:$|[-_./\s)])/i;
const BALANCED_FAMILY_RE = /(?:^|[-_./\s(])(?:sonnet|carbon|chat|sol|balanced)(?:$|[-_./\s)])/i;

const LOW_EFFORT_NAME_RE = /\(\s*(?:low|minimal)\s*\)|[-_](?:low|minimal)$/i;
const MEDIUM_EFFORT_NAME_RE = /\(\s*medium\s*\)|[-_]medium$/i;
const HIGH_EFFORT_NAME_RE = /\(\s*(?:high|xhigh|max)\s*\)|[-_](?:high|xhigh|max)$/i;
const HIGH_PREFERRED_NAME_RE = /\(\s*high\s*\)|[-_]high$/i;
const XHIGH_NAME_RE = /\(\s*(?:xhigh|max)\s*\)|[-_](?:xhigh|max)$/i;

export function normalizeSubagentTaskKind(raw: unknown): SubagentTaskKind | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!clean) return undefined;
  if (clean === "search_extract" || clean === "search" || clean === "extract" || clean === "research") {
    return "search_extract";
  }
  if (clean === "code_review" || clean === "review" || clean === "audit" || clean === "verify") {
    return "code_review";
  }
  if (clean === "debug_root_cause" || clean === "debug" || clean === "root_cause" || clean === "troubleshoot") {
    return "debug_root_cause";
  }
  if (clean === "architecture_design" || clean === "architecture" || clean === "design" || clean === "plan") {
    return "architecture_design";
  }
  if (clean === "code_edit" || clean === "edit" || clean === "implement" || clean === "fix") {
    return "code_edit";
  }
  if (clean === "general" || clean === "default") {
    return "general";
  }
  return undefined;
}

export function normalizeSubagentTaskKindArg(raw: unknown): SubagentTaskKind {
  if (raw === undefined || raw === null) return "general";
  if (typeof raw !== "string") {
    throw new Error(`参数 taskKind 仅支持 ${SUBAGENT_TASK_KINDS.map((k) => `"${k}"`).join("、")}。`);
  }
  const clean = raw.trim();
  if (!clean) return "general";
  const normalized = normalizeSubagentTaskKind(clean);
  if (!normalized) {
    throw new Error(`无效的参数 taskKind「${clean}」，仅支持 ${SUBAGENT_TASK_KINDS.map((k) => `"${k}"`).join("、")}。`);
  }
  return normalized;
}

export function defaultTierForTaskKind(taskKind: SubagentTaskKind): SubagentModelTier {
  return TASK_KIND_TO_DEFAULT_TIER[taskKind] ?? "balanced";
}

export function normalizeSubagentTier(raw: unknown): SubagentModelTier | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === "light" || clean === "fast") return "light";
  if (clean === "balanced" || clean === "medium" || clean === "default") return "balanced";
  if (clean === "heavy" || clean === "deep" || clean === "pro" || clean === "reasoning") return "heavy";
  return undefined;
}

export function normalizeSubagentTierArg(raw: unknown): SubagentModelTier | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error('参数 tier 仅支持 "light"、"balanced" 或 "heavy"。');
  }
  const clean = raw.trim();
  if (!clean) return undefined;
  const normalized = normalizeSubagentTier(clean);
  if (!normalized) {
    throw new Error(`无效的参数 tier「${clean}」，仅支持 "light"、"balanced" 或 "heavy"。`);
  }
  return normalized;
}

/**
 * Distinguishes pure tier keywords passed in `model` (`"inherit"`, `"fast"`, `"light"`,
 * `"balanced"`, `"heavy"`, `"deep"`) from explicit model IDs.
 */
export function parseSubagentModelArg(rawModel: string | undefined): {
  inherit?: boolean;
  tier?: SubagentModelTier;
  explicitModel?: string;
} {
  const clean = rawModel?.trim();
  if (!clean) return {};
  const lower = clean.toLowerCase();
  if (lower === "inherit") return { inherit: true };
  if (lower === "fast" || lower === "light") return { tier: "light" };
  if (lower === "balanced") return { tier: "balanced" };
  if (lower === "heavy" || lower === "deep") return { tier: "heavy" };
  return { explicitModel: clean };
}

function isWeakNamedOption(model: { id: string; displayName?: string } | undefined): boolean {
  return isUltraWeakNanoModel(model?.id) || isUltraWeakNanoModel(model?.displayName);
}

function isEligibleAutomaticModel(model: { id: string; displayName?: string }, readOnly: boolean): boolean {
  return Boolean(parseSubagentModelArg(model.id).explicitModel) && (readOnly || !isWeakNamedOption(model));
}

const NO_WRITE_TIER_MODEL = "当前没有可用于自动派发可写子任务的模型，请指定合适的 model 或使用只读模式。";

export function isUltraWeakNanoModel(modelId: string | undefined | null): boolean {
  if (!modelId) return false;
  return ULTRA_WEAK_NANO_RE.test(modelId.trim());
}

export function isLightFamilyModel(modelId: string | undefined | null): boolean {
  if (!modelId) return false;
  return LIGHT_FAMILY_PRIMARY_RE.test(modelId.trim());
}

export function isHeavyFamilyModel(modelId: string | undefined | null): boolean {
  if (!modelId) return false;
  const trimmed = modelId.trim();
  if (LIGHT_FAMILY_PRIMARY_RE.test(trimmed)) return false;
  return HEAVY_FAMILY_PRIMARY_RE.test(trimmed) || HEAVY_FAMILY_SECONDARY_RE.test(trimmed);
}

export function modelVendorPrefix(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  if (lower.includes("/")) return lower.split("/", 1)[0]!;
  if (/^gemini/.test(lower)) return "google";
  if (/^claude/.test(lower)) return "anthropic";
  if (/^(?:gpt|o[134]|codex)/.test(lower)) return "openai";
  if (/^deepseek/.test(lower)) return "deepseek";
  if (/^qwen/.test(lower)) return "qwen";
  if (/^kimi/.test(lower)) return "moonshot";
  if (/^glm/.test(lower)) return "zhipu";
  return "";
}

export function defaultReasoningEffortForTier(
  tier: SubagentModelTier | undefined,
): ReasoningEffortLevel | undefined {
  return tier ? TIER_TO_TARGET_EFFORT[tier] : undefined;
}

function pickByPredicatesWithVendorPriority<T extends { id: string }>(
  models: readonly T[],
  preferredVendor: string,
  predicates: ReadonlyArray<(m: T) => boolean>,
): T | undefined {
  if (preferredVendor) {
    for (const predicate of predicates) {
      const sameVendor = models.find((m) => modelVendorPrefix(m.id) === preferredVendor && predicate(m));
      if (sameVendor) return sameVendor;
    }
  }
  for (const predicate of predicates) {
    const anyVendor = models.find(predicate);
    if (anyVendor) return anyVendor;
  }
  return undefined;
}

function pickKeylineTierModel(params: {
  models: readonly KeylineSubagentCloudModel[];
  tier: SubagentModelTier;
  fallbackModel: KeylineSubagentCloudModel;
  defaultModelId: string;
}): { model: KeylineSubagentCloudModel; source: "catalog_tier" | "heuristic" | "default" } {
  const { models, tier, fallbackModel, defaultModelId } = params;
  const preferredVendor = modelVendorPrefix(fallbackModel.id);

  // Layer 2a: Explicit cloud catalog `tier` metadata (zero client maintenance).
  const explicitTierHit = pickByPredicatesWithVendorPriority(models, preferredVendor, [
    (m) => m.tier === tier,
  ]);
  if (explicitTierHit) {
    return { model: explicitTierHit, source: "catalog_tier" };
  }

  // Layer 2b: Generic family heuristics + `supportsReasoning` (same-vendor first across primary & secondary tiers).
  if (tier === "light") {
    const hit = pickByPredicatesWithVendorPriority(models, preferredVendor, [
      (m) => LIGHT_FAMILY_PRIMARY_RE.test(m.id),
      (m) => LIGHT_FAMILY_SECONDARY_RE.test(m.id),
    ]);
    if (hit) return { model: hit, source: "heuristic" };
    return { model: fallbackModel, source: "default" };
  }

  if (tier === "heavy") {
    const namedHit = pickByPredicatesWithVendorPriority(models, preferredVendor, [
      (m) => HEAVY_FAMILY_PRIMARY_RE.test(m.id) && !LIGHT_FAMILY_PRIMARY_RE.test(m.id),
      (m) => HEAVY_FAMILY_SECONDARY_RE.test(m.id) && !LIGHT_FAMILY_PRIMARY_RE.test(m.id),
    ]);
    if (namedHit) return { model: namedHit, source: "heuristic" };
    const reasoningUpgrade = pickByPredicatesWithVendorPriority(models, preferredVendor, [
      (m) => m.id !== fallbackModel.id && m.supportsReasoning && !LIGHT_FAMILY_PRIMARY_RE.test(m.id),
    ]);
    if (reasoningUpgrade) return { model: reasoningUpgrade, source: "heuristic" };
    return { model: fallbackModel, source: "default" };
  }

  // tier === "balanced"
  const balancedHit = pickByPredicatesWithVendorPriority(models, preferredVendor, [
    (m) => BALANCED_FAMILY_RE.test(m.id) && !LIGHT_FAMILY_PRIMARY_RE.test(m.id) && !HEAVY_FAMILY_PRIMARY_RE.test(m.id),
  ]);
  if (balancedHit) return { model: balancedHit, source: "heuristic" };
  const catalogDefault = models.find((m) => m.id === defaultModelId);
  if (catalogDefault) {
    return { model: catalogDefault, source: "default" };
  }
  return { model: fallbackModel, source: "default" };
}

function keylineSupportedEffortsForModel(model: KeylineSubagentCloudModel): ReasoningEffortLevel[] {
  if (Array.isArray(model.supportedReasoningEfforts)) {
    return model.supportedReasoningEfforts;
  }
  if (!model.supportsReasoning || /^deepseek-/i.test(model.id)) {
    return [];
  }
  return ["off", "low", "medium", "high"];
}

/**
 * Zero-config 3-layer tier resolution for built-in Keyline AI (`subagent`):
 * 1) Explicit model ID wins (with optional tier-derived effort if `reasoningEffort` omitted).
 * 2) Automatic resolution via Cloud catalog `tier` metadata -> generic family heuristics + L2 write guardrail.
 * 3) Universal fallback: keep fallback model and map `tier` onto model-supported `reasoningEffort`.
 */
export function resolveKeylineSubagentSelection(params: {
  models: readonly KeylineSubagentCloudModel[];
  requestedModel?: string;
  requestedTier?: SubagentModelTier;
  requestedReasoningEffort?: ReasoningEffortLevel;
  parentModelId?: string;
  defaultModelId: string;
  readOnly?: boolean;
}): {
  model: KeylineSubagentCloudModel;
  reasoningEffort?: ReasoningEffortLevel;
  tier?: SubagentModelTier;
  source: SubagentTierResolution["source"];
} {
  const { models, requestedModel, requestedTier, requestedReasoningEffort, parentModelId, defaultModelId } = params;
  const readOnly = params.readOnly !== false;
  if (models.length === 0) {
    throw new Error("当前 Keyline AI 目录没有可用模型，请检查账号状态。");
  }
  const findById = (id?: string) => (id ? models.find((m) => m.id === id) : undefined);
  const fallbackModel = findById(parentModelId) ?? findById(defaultModelId) ?? models[0]!;
  const parsedModel = parseSubagentModelArg(requestedModel);
  const effectiveTier = requestedTier ?? parsedModel.tier;

  // Layer 1: Explicit model ID always wins.
  if (parsedModel.explicitModel) {
    const exact = findById(parsedModel.explicitModel);
    if (!exact) {
      const available = models.map((m) => m.id).slice(0, 12).join("、");
      throw new Error(`指定的 Keyline AI 模型「${parsedModel.explicitModel}」不在当前可用目录中。可用模型：${available}`);
    }
    const reasoningEffort = requestedReasoningEffort ?? clampReasoningEffortForModel(
      defaultReasoningEffortForTier(effectiveTier), keylineSupportedEffortsForModel(exact),
    );
    return {
      model: exact,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(effectiveTier ? { tier: effectiveTier } : {}),
      source: "explicit",
    };
  }

  // Inherit / no tier requested: preserve parent/default model and explicit effort verbatim.
  if (!effectiveTier || (parsedModel.inherit && !requestedTier)) {
    return {
      model: fallbackModel,
      ...(requestedReasoningEffort ? { reasoningEffort: requestedReasoningEffort } : {}),
      source: "default",
    };
  }

  // Layer 2: Automatic catalog metadata -> generic family heuristics.
  const eligible = models.filter((m) => isEligibleAutomaticModel(m, readOnly));
  const safeFallback = eligible.find((m) => m.id === fallbackModel.id)
    ?? eligible.find((m) => m.id === defaultModelId)
    ?? eligible[0];
  if (!safeFallback) {
    throw new Error(readOnly ? "当前 Keyline AI 目录没有可自动选择的模型。" : NO_WRITE_TIER_MODEL);
  }
  const picked = pickKeylineTierModel({
    models: eligible,
    tier: effectiveTier,
    fallbackModel: safeFallback,
    defaultModelId,
  });

  // Layer 3: Align / fallback via model-supported `reasoningEffort`.
  const reasoningEffort = requestedReasoningEffort ?? clampReasoningEffortForModel(
    defaultReasoningEffortForTier(effectiveTier), keylineSupportedEffortsForModel(picked.model),
  );
  const source: SubagentTierResolution["source"] = picked.source !== "default"
    ? picked.source
    : (reasoningEffort ? "effort_fallback" : "default");

  return {
    model: picked.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    tier: effectiveTier,
    source,
  };
}

function scoreExternalModelForTier(
  option: RuntimeModelOption,
  tier: SubagentModelTier,
  defaultModelId?: string,
): number {
  const id = option.id.trim();
  const label = `${id} ${option.displayName ?? ""}`.trim();
  const isUltraWeak = ULTRA_WEAK_NANO_RE.test(id) || ULTRA_WEAK_NANO_RE.test(label);
  const isLight = LIGHT_FAMILY_PRIMARY_RE.test(id) || LIGHT_FAMILY_PRIMARY_RE.test(label);
  const isHeavyPrimary = !isLight && (HEAVY_FAMILY_PRIMARY_RE.test(id) || HEAVY_FAMILY_PRIMARY_RE.test(label));
  const isHeavySecondary = !isLight && (HEAVY_FAMILY_SECONDARY_RE.test(id) || HEAVY_FAMILY_SECONDARY_RE.test(label));
  const isBalanced = !isLight && !isHeavyPrimary && (BALANCED_FAMILY_RE.test(id) || BALANCED_FAMILY_RE.test(label));
  const isDefault = Boolean(option.isDefault || (defaultModelId && id.toLowerCase() === defaultModelId.toLowerCase()));

  if (tier === "light") {
    if (isLight) {
      if (LOW_EFFORT_NAME_RE.test(label)) return 105;
      return 100;
    }
    if (LOW_EFFORT_NAME_RE.test(label)) return 75;
    if (LIGHT_FAMILY_SECONDARY_RE.test(id) && !isHeavyPrimary) return 55;
    return -1;
  }

  if (tier === "heavy") {
    if (isLight) return -1;
    let score = -1;
    if (isHeavyPrimary) score = 100;
    else if (isHeavySecondary) score = 85;
    else if (HIGH_EFFORT_NAME_RE.test(label)) score = 70;
    else if (option.supportsReasoning && !isBalanced) score = 45;
    if (score < 0) return -1;
    if (HIGH_PREFERRED_NAME_RE.test(label)) score += 12;
    else if (XHIGH_NAME_RE.test(label)) score += 10;
    else if (LOW_EFFORT_NAME_RE.test(label)) score -= 25;
    else if (MEDIUM_EFFORT_NAME_RE.test(label)) score -= 10;
    return score;
  }

  // tier === "balanced"
  if (MEDIUM_EFFORT_NAME_RE.test(label) && !isLight) return isDefault ? 105 : 95;
  if (isBalanced) return isDefault ? 100 : 90;
  if (isDefault && !isUltraWeak) return 85;
  return -1;
}

/**
 * Zero-config 3-layer tier resolution for external local engines (`run_engine_subagent`):
 * 1) Explicit `model` / `reasoningEffort` always wins (covers user mention, memory, and space wiki prefs).
 * 2) If `tier` is given without explicit `model`, match ONLY against models dynamically discovered
 *    for `targetProvider` (never fabricate an unverified model ID).
 * 3) Universal fallback: keep `targetProvider`'s default model and map `tier` onto a supported
 *    `reasoningEffort` (`light -> low`, `balanced -> medium`, `heavy -> high`) when the engine
 *    transports independent reasoning effort.
 */
export function resolveExternalSubagentTierSelection(params: {
  targetProvider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind">;
  explicitModel?: string;
  requestedTier?: SubagentModelTier;
  explicitReasoningEffort?: ReasoningEffortLevel;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffortLevel;
  catalog?: RuntimeModelCatalog | null;
  readOnly?: boolean;
}): SubagentTierResolution {
  const {
    targetProvider,
    explicitModel,
    requestedTier,
    explicitReasoningEffort,
    defaultModel,
    defaultReasoningEffort,
    catalog,
  } = params;
  const readOnly = params.readOnly !== false;
  const cleanExplicit = parseSubagentModelArg(explicitModel).explicitModel;
  const configuredModel = parseSubagentModelArg(defaultModel).explicitModel;
  const targetCatalog = catalog?.providerId === targetProvider.id ? catalog : undefined;

  const clampTierEffort = (modelId?: string) => {
    if (!providerSupportsReasoningEffort(targetProvider)) return undefined;
    return clampReasoningEffortForModel(
      explicitReasoningEffort ?? defaultReasoningEffortForTier(requestedTier) ?? defaultReasoningEffort,
      resolveModelSupportedReasoningEfforts({ provider: targetProvider, modelId, catalog: targetCatalog }),
    );
  };

  // Layer 1: Explicit model ID always wins.
  if (cleanExplicit) {
    const reasoningEffort = requestedTier
      ? clampTierEffort(cleanExplicit)
      : explicitReasoningEffort ?? defaultReasoningEffort;
    return {
      model: cleanExplicit,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(requestedTier ? { tier: requestedTier } : {}),
      source: "explicit",
    };
  }

  // No tier requested: preserve existing zero-overhead default behavior verbatim.
  if (!requestedTier) {
    const effort = explicitReasoningEffort ?? defaultReasoningEffort;
    return {
      ...(configuredModel ? { model: configuredModel } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      source: "default",
    };
  }

  // Layer 2: Automatic matching against dynamically discovered models on this machine.
  const verifiedModels = (targetCatalog?.models ?? []).filter((option) => (
    option.availableForAutoSelection ?? targetCatalog?.source === "live_cli"
  ));
  const nativeDefault = parseSubagentModelArg(targetCatalog?.configuredDefault
    ?? verifiedModels.find((option) => option.isDefault)?.id).explicitModel;
  const catalogDefaultId = configuredModel ?? nativeDefault;
  const models = verifiedModels.filter((option) => isEligibleAutomaticModel(option, readOnly));
  const isWeakDefault = (id: string | undefined) => isUltraWeakNanoModel(id)
    || isWeakNamedOption(verifiedModels.find((option) => option.id === id));
  let bestOption: RuntimeModelOption | undefined;
  let bestScore = -1;
  for (const option of models) {
    const score = scoreExternalModelForTier(option, requestedTier, catalogDefaultId);
    if (score > bestScore) {
      bestScore = score;
      bestOption = option;
    }
  }

  let model = bestOption?.id.trim() ?? configuredModel;
  let selectedFromCatalog = Boolean(bestOption);
  if (!selectedFromCatalog && !readOnly && isWeakDefault(catalogDefaultId)) {
    // A weak default is known. Recover with a configured or discovered writable model.
    const safeNativeDefault = nativeDefault && !isWeakDefault(nativeDefault) ? nativeDefault : undefined;
    const safeOption = models.find((option) => option.isDefault) ?? models[0];
    model = safeNativeDefault ?? safeOption?.id.trim();
    if (!model) throw new Error(NO_WRITE_TIER_MODEL);
    selectedFromCatalog = true;
  }

  // A CLI-owned default stays implicit. Its identity still informs effort validation.
  const reasoningEffort = clampTierEffort(model ?? nativeDefault);

  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    tier: requestedTier,
    source: selectedFromCatalog ? "heuristic" : reasoningEffort && !explicitReasoningEffort ? "effort_fallback" : "default",
  };
}

function heuristicScoreToPrior(score: number): number {
  if (score >= 100) return 0.75;
  if (score >= 85) return 0.72;
  if (score >= 60) return 0.68;
  return 0.64;
}

/**
 * Enumerates up to `maxCandidates` verified tier-eligible candidates for a single external
 * provider so the unified cross-engine router can compare candidates across all ready engines
 * while preserving the write-safety guardrail and zero-config cold-start priors.
 */
export function enumerateExternalTierCandidates(params: {
  targetProvider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind">;
  requestedTier: SubagentModelTier;
  explicitReasoningEffort?: ReasoningEffortLevel;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffortLevel;
  catalog?: RuntimeModelCatalog | null;
  readOnly?: boolean;
  maxCandidates?: number;
}): SubagentTierCandidate[] {
  const {
    targetProvider,
    requestedTier,
    explicitReasoningEffort,
    defaultModel,
    defaultReasoningEffort,
    catalog,
  } = params;
  const readOnly = params.readOnly !== false;
  const maxCandidates = Math.max(1, Math.min(4, params.maxCandidates ?? 2));
  const configuredModel = parseSubagentModelArg(defaultModel).explicitModel;
  const targetCatalog = catalog?.providerId === targetProvider.id ? catalog : undefined;

  const clampTierEffort = (modelId?: string) => {
    if (!providerSupportsReasoningEffort(targetProvider)) return undefined;
    return clampReasoningEffortForModel(
      explicitReasoningEffort ?? defaultReasoningEffortForTier(requestedTier) ?? defaultReasoningEffort,
      resolveModelSupportedReasoningEfforts({ provider: targetProvider, modelId, catalog: targetCatalog }),
    );
  };

  const verifiedModels = (targetCatalog?.models ?? []).filter((option) => (
    option.availableForAutoSelection ?? targetCatalog?.source === "live_cli"
  ));
  const nativeDefault = parseSubagentModelArg(
    targetCatalog?.configuredDefault ?? verifiedModels.find((option) => option.isDefault)?.id,
  ).explicitModel;
  const catalogDefaultId = configuredModel ?? nativeDefault;
  const eligible = verifiedModels.filter((option) => isEligibleAutomaticModel(option, readOnly));

  const scored: Array<{ option: RuntimeModelOption; score: number }> = [];
  for (const option of eligible) {
    const score = scoreExternalModelForTier(option, requestedTier, catalogDefaultId);
    if (score >= 0) {
      scored.push({ option, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.option.id.localeCompare(b.option.id));

  const out: SubagentTierCandidate[] = [];
  const seen = new Set<string>();
  for (const item of scored) {
    const modelId = item.option.id.trim();
    const dedupeKey = modelId.toLowerCase();
    if (!modelId || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const reasoningEffort = clampTierEffort(modelId);
    out.push({
      model: modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      tier: requestedTier,
      source: "heuristic",
      priorQuality: heuristicScoreToPrior(item.score),
    });
    if (out.length >= maxCandidates) break;
  }

  if (out.length > 0) {
    return out;
  }

  // Fallback to single-provider tier resolution (preserves write-safety & effort fallback).
  try {
    const fallback = resolveExternalSubagentTierSelection({
      targetProvider,
      requestedTier,
      explicitReasoningEffort,
      defaultModel,
      defaultReasoningEffort,
      catalog,
      readOnly,
    });
    return [{
      ...(fallback.model ? { model: fallback.model } : {}),
      ...(fallback.reasoningEffort ? { reasoningEffort: fallback.reasoningEffort } : {}),
      tier: requestedTier,
      source: fallback.source,
      priorQuality: fallback.source === "effort_fallback" ? 0.64 : 0.60,
    }];
  } catch {
    return [];
  }
}

/**
 * Enumerates up to `maxCandidates` tier-eligible Keyline AI (`rt:keyline`) candidates with
 * cold-start prior scores for the unified cross-engine router.
 */
export function enumerateKeylineTierCandidates(params: {
  models: readonly KeylineSubagentCloudModel[];
  requestedTier: SubagentModelTier;
  requestedReasoningEffort?: ReasoningEffortLevel;
  parentModelId?: string;
  defaultModelId: string;
  readOnly?: boolean;
  maxCandidates?: number;
}): SubagentTierCandidate[] {
  const { models, requestedTier, requestedReasoningEffort, parentModelId, defaultModelId } = params;
  const readOnly = params.readOnly !== false;
  const maxCandidates = Math.max(1, Math.min(4, params.maxCandidates ?? 2));
  if (models.length === 0) return [];
  const eligible = models.filter((m) => isEligibleAutomaticModel(m, readOnly));
  if (eligible.length === 0) return [];

  const out: SubagentTierCandidate[] = [];
  const seen = new Set<string>();
  const pushModel = (
    model: KeylineSubagentCloudModel,
    source: SubagentTierResolution["source"],
    priorQuality: number,
  ) => {
    const key = model.id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const reasoningEffort = requestedReasoningEffort ?? clampReasoningEffortForModel(
      defaultReasoningEffortForTier(requestedTier),
      keylineSupportedEffortsForModel(model),
    );
    out.push({
      model: model.id,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      tier: requestedTier,
      source,
      priorQuality,
    });
  };

  try {
    const primary = resolveKeylineSubagentSelection({
      models,
      requestedTier,
      requestedReasoningEffort,
      parentModelId,
      defaultModelId,
      readOnly,
    });
    const primaryPrior = primary.source === "catalog_tier"
      ? 0.78
      : primary.source === "heuristic"
        ? 0.72
        : primary.source === "effort_fallback"
          ? 0.64
          : 0.60;
    pushModel(primary.model, primary.source, primaryPrior);
  } catch {
    return [];
  }

  for (const m of eligible) {
    if (out.length >= maxCandidates) break;
    if (m.tier === requestedTier) {
      pushModel(m, "catalog_tier", 0.77);
    }
  }
  return out;
}

// ============================================================================
// Battle-tested Handoff Secret Redaction & CommonMark AST Fence Guardrail
// (ported from verified `feat/cache-aware-p0` assets without phase-routing state)
// ============================================================================

const COMMONMARK_LINE_SPLIT_RE = /\r\n|\n|\r/;
const CLOSED_PEM_RE = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----(?:(?!-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)[\s\S])*?-----END \1-----/gi;
const PEM_BEGIN_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PEM_NEXT_BEGIN_PREFIX_RE = /^[ \t]*(?:(?:\r\n|\n|\r)[ \t>]*?)*-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const PEM_END_HEADER_PREFIX_RE = /^[ \t]*(?:(?:\r\n|\n|\r)[ \t>]*?)*-----END [A-Z0-9 ]*PRIVATE KEY-----/i;
const PEM_METADATA_LINE_RE = /^[ \t]*(?:(?:\r\n|\n|\r)[ \t>]*?)+(?:Proc-Type|DEK-Info):[^\r\n]*/i;
const PEM_STANDALONE_LINE_RE = /^[ \t]*(?:(?:\r\n|\n|\r)[ \t>]*?)+[A-Za-z0-9+/=_-]+(?=[ \t]*(?:\r\n|\n|\r|$))/;
const PEM_INLINE_TOKEN_RE = /^([ \t]*(?:(?:\r\n|\n|\r)[ \t>]*?)+|[ \t]*)([A-Za-z0-9+/=_-]+)/;
const PEM_PROSE_STARTER_WORDS_RE = /^(?:the|there|do|don['’]t|does|doesn['’]t|did|didn['’]t|not|no|never|none|neither|nor|without|must|mustn['’]t|should|shouldn['’]t|shall|can|can['’]t|cannot|could|couldn['’]t|will|won['’]t|would|wouldn['’]t|may|only|always|strictly|strict|please|forbid|forbidden|prohibit|prohibited|disallow|disallowed|ban|banned|block|blocked|deny|denied|prevent|refuse|reject|abort|halt|stop|cease|refrain|desist|withhold|eliminate|forgo|exclude|freeze|lock|locked|disable|disabled|pause|suspend|cancel|avoid|skip|bypass|ignore|omit|restrict|restricted|limit|limited|protect|protected|guard|preserve|keep|retain|maintain|stay|remain|ensure|verify|validate|check|confirm|audit|inspect|review|approve|approved|approval|authorize|authorized|require|required|enforce|enforced|allow|allowed|permit|permitted|grant|revoke|access|read|readonly|write|edit|modify|mutate|change|changes|update|alter|touch|overwrite|replace|delete|remove|drop|truncate|destroy|wipe|purge|reset|revert|rollback|push|force|commit|merge|rebase|deploy|deployment|deployments|publish|release|releases|ship|promote|migrate|run|execute|exec|invoke|trigger|start|restart|kill|terminate|use|apply|set|enable|expose|leak|print|log|send|post|upload|export|share|connect|login|auth|ask|wait|get|obtain|seek|request|submit|follow|respect|obey|honor|adhere|comply|stick|hold|make|take|give|leave|let|put|call|open|close|create|add|install|uninstall|upgrade|downgrade|sync|fetch|pull|clone|checkout|switch|clean|prune|clear|flush|build|test|tests|lint|format|bundle|pack|sign|direct|explicit|manual|human|owner|user|boss|team|agent|system|mandatory|optional|necessary|essential|critical|sensitive|private|public|external|internal|remote|local|automatic|silent|irreversible|destructive|dangerous|risky|high|low|zero|first|last|next|prior|extra|further|additional|non|pre|dry|self|auto|full|all|any|each|every|both|either|this|that|these|those|before|after|when|while|if|unless|until|during|warning|caution|danger|alert|important|notice|note|rule|rules|policy|scope|constraint|example|sample|demo|main|master|prod|production|staging|dev|live|branch|branches|server|servers|host|hosts|cluster|secret|secrets|key|keys|token|tokens|credential|credentials|config|data|database|table|tables|file|files|code|pipeline|safe|unsafe|users|agents|workers|commands|writes|edits|pushes|merges|ssh|scp|rdp|ftp|ci|cd|pr|mr|ops|db|api|env|ecs|aws|gcp|k8s|iam|vpc|dns|tls|ssl|sql|git|cli|mcp|ota|rm|sudo|root|admin|http|https|url|ip|vm|os)$/i;
const PEM_AMBIGUOUS_BOUNDARY_MARKER = "[已脱敏（相邻边界待确认，请先核实原约束）]";
const PEM_AMBIGUOUS_TITLE_WORD_RE = /^(?:[A-Z][a-z]{2,20}|[A-Z][a-z]{1,20}(?:[-/]+[A-Za-z]{1,20})+)-*$/;
const PEM_AMBIGUOUS_LOWER_WORD_RE = /^[a-z]{3,20}(?:-[a-z]{1,20})*$/;
const PEM_AMBIGUOUS_ALLCAPS_INFLECTED_RE = /^[A-Z]{5,20}(?:ING|ED|TION|SION|MENT|NESS|ABLE|IBLE|IZE|ISE|ATE|IFY|OUS|IVE|FUL|LESS|LY)$/;
const PEM_SAME_LINE_ENGLISH_FOLLOW_RE = /^[ \t]*(?:[,:;—–\-/(\[{"'‘“`]+[ \t]*)?[A-Za-z]{1,20}\b/;
const PEM_DEFINITE_BASE64_TOKEN_RE = /[+=]|^[A-Za-z0-9+/]{16,}$/;

function isKnownEnglishBaseOrInflectedWord(lower: string): boolean {
  if (PEM_PROSE_STARTER_WORDS_RE.test(lower)) return true;
  if (lower.length < 4) return false;
  if (lower.endsWith("ing") && lower.length >= 5) {
    const stem = lower.slice(0, -3);
    if (PEM_PROSE_STARTER_WORDS_RE.test(stem)) return true;
    if (PEM_PROSE_STARTER_WORDS_RE.test(`${stem}e`)) return true;
    if (
      stem.length >= 3
      && stem[stem.length - 1] === stem[stem.length - 2]
      && PEM_PROSE_STARTER_WORDS_RE.test(stem.slice(0, -1))
    ) {
      return true;
    }
  }
  if (lower.endsWith("ed") && lower.length >= 4) {
    const stem = lower.slice(0, -2);
    if (PEM_PROSE_STARTER_WORDS_RE.test(stem)) return true;
    if (PEM_PROSE_STARTER_WORDS_RE.test(`${stem}e`)) return true;
    if (stem.endsWith("i") && PEM_PROSE_STARTER_WORDS_RE.test(`${stem.slice(0, -1)}y`)) return true;
    if (
      stem.length >= 3
      && stem[stem.length - 1] === stem[stem.length - 2]
      && PEM_PROSE_STARTER_WORDS_RE.test(stem.slice(0, -1))
    ) {
      return true;
    }
  }
  if (lower.endsWith("ies") && lower.length >= 5 && PEM_PROSE_STARTER_WORDS_RE.test(`${lower.slice(0, -3)}y`)) {
    return true;
  }
  if (lower.endsWith("es") && lower.length >= 4 && PEM_PROSE_STARTER_WORDS_RE.test(lower.slice(0, -2))) {
    return true;
  }
  if (lower.endsWith("s") && lower.length >= 4 && PEM_PROSE_STARTER_WORDS_RE.test(lower.slice(0, -1))) {
    return true;
  }
  if (lower.endsWith("ly") && lower.length >= 5) {
    const stem = lower.slice(0, -2);
    if (PEM_PROSE_STARTER_WORDS_RE.test(stem)) return true;
    if (stem.endsWith("i") && PEM_PROSE_STARTER_WORDS_RE.test(`${stem.slice(0, -1)}y`)) return true;
  }
  return false;
}

function isKnownEnglishProseWord(rawWord: string): boolean {
  const lower = rawWord.toLowerCase();
  if (isKnownEnglishBaseOrInflectedWord(lower)) return true;
  for (const prefix of ["un", "non", "dis", "re", "pre", "over", "under", "mis", "de", "anti"]) {
    if (lower.length > prefix.length + 3 && lower.startsWith(prefix)) {
      if (isKnownEnglishBaseOrInflectedWord(lower.slice(prefix.length))) return true;
    }
  }
  return false;
}

function isAdjacentEnglishProseStart(tok: string, restAfterTok: string): boolean {
  const isSingleAlphaTok = /^[A-Za-z]{1,16}$/.test(tok);
  const hyphenParts = !isSingleAlphaTok ? tok.match(/^([A-Za-z]{2,12})-([A-Za-z]{2,12})$/) : null;
  if (!isSingleAlphaTok && !hyphenParts) return false;

  const sameLineRest = restAfterTok.split(COMMONMARK_LINE_SPLIT_RE, 1)[0] ?? "";
  let effectiveTok = tok;
  let afterTok = sameLineRest;
  if (isSingleAlphaTok) {
    const contractionMatch = sameLineRest.match(/^(['’](?:t|re|ve|ll|s|d|m))(?=$|[ \t]|[.,;:!?，。；！？)\]}」』"'’”`])/i);
    if (contractionMatch && tok.length >= 2) {
      effectiveTok = `${tok}${contractionMatch[1]!}`;
      afterTok = sameLineRest.slice(contractionMatch[1]!.length);
    }
  }
  const isTitleKnownWord = isSingleAlphaTok && /^[A-Z][a-z]{1,15}$/.test(tok) && isKnownEnglishProseWord(effectiveTok);
  const isAllCapsKnownWord = isSingleAlphaTok && /^[A-Z]{2,16}$/.test(tok) && isKnownEnglishProseWord(effectiveTok);
  const isLowerKnownWord = isSingleAlphaTok && /^[a-z]{2,16}$/.test(tok) && isKnownEnglishProseWord(effectiveTok);
  const isHyphenProseWord = Boolean(
    hyphenParts
    && isKnownEnglishProseWord(hyphenParts[1]!)
    && isKnownEnglishProseWord(hyphenParts[2]!)
    && (
      (/^[A-Z][a-z]+$/.test(hyphenParts[1]!) && /^[a-z]+$/.test(hyphenParts[2]!))
      || (/^[A-Z]+$/.test(hyphenParts[1]!) && (/^[A-Z]+$/.test(hyphenParts[2]!) || /^[a-z]+$/.test(hyphenParts[2]!)))
      || (/^[a-z]+$/.test(hyphenParts[1]!) && /^[a-z]+$/.test(hyphenParts[2]!))
    ),
  );
  const isKnownProseStarter = isTitleKnownWord || isAllCapsKnownWord || isLowerKnownWord || isHyphenProseWord;

  if (
    isKnownProseStarter
    && /^(?:[:;：；—–][ \t]*|[ \t]+(?:—|–|--|-)[ \t]+)(?:[(\[{"'‘“`]*[A-Za-z]{2,}|[\u4e00-\u9fff])/.test(afterTok)
  ) {
    return true;
  }

  const nextWordMatch = afterTok.match(/^,?[ \t]+(?:[(\[{"'‘“`]*)([A-Za-z](?:[A-Za-z0-9'’\-]*[A-Za-z0-9])?)(.*)$/);
  if (!nextWordMatch) return false;
  const nextWord = nextWordMatch[1]!;
  const afterNextWord = nextWordMatch[2] ?? "";
  const nextIsLowerWord = /^[a-z][a-z0-9'’\-]{1,}$/.test(nextWord);
  const nextIsArticleA = /^[aA]$/.test(nextWord);
  const nextIsTitleWord = /^[A-Z][a-z][a-z'’\-]*$/.test(nextWord);
  const nextIsShortAcronym = /^[A-Z]{2,5}$/.test(nextWord);
  const nextIsAllCapsWord = /^[A-Z]{2,15}$/.test(nextWord);
  const thirdWordMatch = afterNextWord.match(/^[ \t]+(?:[(\[{"'‘“`]*)([A-Za-z](?:[A-Za-z0-9'’\-]*[A-Za-z0-9])?)/);
  const thirdWord = thirdWordMatch?.[1] ?? "";
  const thirdWordIsEnglish = /^[a-z][a-z0-9'’\-]*$/.test(thirdWord)
    || /^[A-Z][a-z][a-z'’\-]*$/.test(thirdWord)
    || /^[A-Z]{2,15}$/.test(thirdWord);
  const endsWithBoundaryPunct = /^[.,;:!?/，。；！？)\]}」』"'’”`]|^[ \t]+[(\[{（【「『—\-–]|^[ \t]*[\u4e00-\u9fff]/.test(afterNextWord);
  const endsAtLineEnd = /^[ \t]*$/.test(afterNextWord);

  if (isTitleKnownWord || isHyphenProseWord || isAllCapsKnownWord) {
    if (nextIsLowerWord) return true;
    if (nextIsArticleA && thirdWordIsEnglish) return true;
    if ((nextIsShortAcronym || nextIsTitleWord || nextIsAllCapsWord) && (thirdWordIsEnglish || endsWithBoundaryPunct || endsAtLineEnd)) {
      return true;
    }
  }
  if (isLowerKnownWord) {
    if (nextIsLowerWord) return true;
    if (nextIsArticleA && thirdWordIsEnglish) return true;
    if ((nextIsTitleWord || nextIsAllCapsWord) && (thirdWordIsEnglish || endsWithBoundaryPunct || endsAtLineEnd)) {
      return true;
    }
  }
  return false;
}

function redactPemPrivateKeys(text: string): string {
  if (!/PRIVATE KEY-----/i.test(text)) return text;
  const beginRe = new RegExp(PEM_BEGIN_HEADER_RE.source, "gi");
  let result = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = beginRe.exec(text)) !== null) {
    if (match.index < cursor) continue;
    result += text.slice(cursor, match.index);
    let pos = match.index + match[0].length;
    let firstToken = true;
    let closedByEndHeader = false;
    let ambiguousBoundaryOnLine = false;
    let ambiguousWordCountOnLine = 0;
    let stoppedAtEnglishProse = false;
    while (pos < text.length) {
      const slice = text.slice(pos);
      if (PEM_NEXT_BEGIN_PREFIX_RE.test(slice)) break;
      const endMatch = slice.match(PEM_END_HEADER_PREFIX_RE);
      if (endMatch) {
        pos += endMatch[0].length;
        closedByEndHeader = true;
        ambiguousBoundaryOnLine = false;
        ambiguousWordCountOnLine = 0;
        break;
      }
      const metaMatch = slice.match(PEM_METADATA_LINE_RE);
      if (metaMatch) {
        pos += metaMatch[0].length;
        firstToken = false;
        ambiguousBoundaryOnLine = false;
        ambiguousWordCountOnLine = 0;
        continue;
      }
      const lineMatch = slice.match(PEM_STANDALONE_LINE_RE);
      if (lineMatch) {
        pos += lineMatch[0].length;
        firstToken = false;
        ambiguousBoundaryOnLine = false;
        ambiguousWordCountOnLine = 0;
        continue;
      }
      const inlineMatch = slice.match(PEM_INLINE_TOKEN_RE);
      if (inlineMatch) {
        const sep = inlineMatch[1]!;
        const tok = inlineMatch[2]!;
        const restAfterTok = slice.slice(inlineMatch[0].length);
        if (firstToken || sep.length > 0) {
          if (/[\r\n]/.test(sep)) {
            ambiguousBoundaryOnLine = false;
            ambiguousWordCountOnLine = 0;
          }
          if (isAdjacentEnglishProseStart(tok, restAfterTok)) {
            stoppedAtEnglishProse = true;
            break;
          }
          const sameLineRest = restAfterTok.split(COMMONMARK_LINE_SPLIT_RE, 1)[0] ?? "";
          if (/^-+$/.test(tok) && (ambiguousBoundaryOnLine || /^[ \t]+(?:[(\[{"'‘“`]*[A-Za-z]|[\u4e00-\u9fff])/.test(sameLineRest))) {
            break;
          }
          const isAmbiguousStarterTok = PEM_AMBIGUOUS_TITLE_WORD_RE.test(tok)
            || (
              (PEM_AMBIGUOUS_LOWER_WORD_RE.test(tok) || PEM_AMBIGUOUS_ALLCAPS_INFLECTED_RE.test(tok))
              && PEM_SAME_LINE_ENGLISH_FOLLOW_RE.test(sameLineRest)
            );
          if (isAmbiguousStarterTok) {
            ambiguousBoundaryOnLine = true;
            ambiguousWordCountOnLine += 1;
          } else if (ambiguousBoundaryOnLine) {
            if (PEM_DEFINITE_BASE64_TOKEN_RE.test(tok) && !/^[A-Za-z]+(?:-[A-Za-z]+)*$/.test(tok)) {
              ambiguousBoundaryOnLine = false;
              ambiguousWordCountOnLine = 0;
            } else if (/^[A-Za-z](?:[A-Za-z-]*[A-Za-z])?$/.test(tok)) {
              ambiguousWordCountOnLine += 1;
            }
          }
          pos += inlineMatch[0].length;
          firstToken = false;
          continue;
        }
      }
      break;
    }
    const remainingSameLine = text.slice(pos).split(COMMONMARK_LINE_SPLIT_RE, 1)[0] ?? "";
    const hasSameLineContinuation = /\S/.test(remainingSameLine)
      && !PEM_NEXT_BEGIN_PREFIX_RE.test(remainingSameLine);
    const emitAmbiguousMarker = !closedByEndHeader
      && ambiguousBoundaryOnLine
      && (stoppedAtEnglishProse || hasSameLineContinuation || ambiguousWordCountOnLine >= 2);
    result += emitAmbiguousMarker ? PEM_AMBIGUOUS_BOUNDARY_MARKER : "[已脱敏]";
    cursor = pos;
    beginRe.lastIndex = pos;
  }
  result += text.slice(cursor);
  return result;
}

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
];

const AUTHORIZATION_VALUE_RE = /(?<![\w/.-])(["'`]?\b(?:Proxy-)?Authorization["'`]?[ \t]*[:=][ \t]*)("(?:\\[^\r\n]|[^"\\\r\n])*(?:"|$)|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|$)|`[^`\r\n]*(?:`|$)|(?:Basic|Bearer|Negotiate|NTLM|Token)[ \t]+[^\s,;'"`]+|Digest[ \t]+[^\r\n]+|[^\s,;'"`]+)/gim;
const CREDENTIAL_VALUE_RE = /(?<![\w/.-])(["'`]?\b(?:x[-_]api[-_]key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?token|secret[_-]?key|password|passwd|pwd)["'`]?[ \t]*[:=][ \t]*)(?!\[已脱敏\]|(?:disabled|enabled|true|false|null)(?=$|[\s,;!?}\])]))("(?:\\[^\r\n]|[^"\\\r\n])*(?:"|$)|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|$)|`[^`\r\n]*(?:`|$)|[^\s,;'"`&}\]，。；、]+)/gim;

function redactLabeledCredential(_match: string, label: string, value: string): string {
  const quote = value[0];
  if (quote === '"' || quote === "'" || quote === "`") {
    return `${label}${quote}[已脱敏]${value.length > 1 && value.endsWith(quote) ? quote : ""}`;
  }
  return `${label}[已脱敏]`;
}

const CREDENTIAL_INLINE_GLOBAL_RE = new RegExp(CREDENTIAL_IN_MEMORY.source, "gi");

/**
 * Conservatively redacts PEM private keys and credential-like tokens in place while preserving
 * adjacent non-secret prose and safety constraints.
 */
export function redactSensitiveSubagentText(text: string): string {
  if (!text) return "";
  let out = redactPemPrivateKeys(text.replace(CLOSED_PEM_RE, "[已脱敏]"));
  out = out.replace(AUTHORIZATION_VALUE_RE, redactLabeledCredential).replace(CREDENTIAL_VALUE_RE, redactLabeledCredential);
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[已脱敏]");
  }
  out = out.replace(CREDENTIAL_INLINE_GLOBAL_RE, "[已脱敏]");
  const lines = out.split("\n").map((line) => (
    CREDENTIAL_IN_MEMORY.test(line) ? "[已脱敏敏感信息]" : line
  ));
  return lines.join("\n");
}

interface MdastAstNode {
  type: string;
  value?: string;
  position?: {
    start?: { line?: number };
    end?: { line?: number };
  };
  children?: MdastAstNode[];
}

function findEnclosingCodeOrHtmlNode(root: MdastAstNode, needle: string): MdastAstNode | undefined {
  let found: MdastAstNode | undefined;
  const walk = (node: MdastAstNode) => {
    if (found) return;
    if (node.type === "code" || node.type === "html") {
      if (typeof node.value === "string" && node.value.includes(needle)) {
        found = node;
      }
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  walk(root);
  return found;
}

function makeUniqueFenceProbe(text: string): string {
  let probe = "__KEYLINE_SUBAGENT_FENCE_PROBE__";
  while (text.includes(probe)) {
    probe += "_X";
  }
  return probe;
}

function extractFenceCloserForCodeNode(text: string, codeNode: MdastAstNode): { char: "`" | "~"; len: number } {
  const lines = text.split(COMMONMARK_LINE_SPLIT_RE);
  const startLine = codeNode.position?.start?.line;
  if (typeof startLine === "number" && startLine >= 1 && startLine <= lines.length) {
    const openingLine = lines[startLine - 1] ?? "";
    const match = openingLine.match(/^ {0,3}(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1]!;
      return { char: marker[0] as "`" | "~", len: marker.length };
    }
  }
  const maxTicks = Math.max(3, ...Array.from((codeNode.value ?? "").matchAll(/`+/g), (m) => m[0].length + 1));
  return { char: "`", len: maxTicks };
}

function resolveHtmlBlockCloser(text: string, htmlNode: MdastAstNode): string {
  const lines = text.split(COMMONMARK_LINE_SPLIT_RE);
  const startLine = Math.max(1, htmlNode.position?.start?.line ?? 1);
  const endLine = Math.min(lines.length, htmlNode.position?.end?.line ?? lines.length);
  const matchOpener = (line: string): string | undefined => {
    const type1 = line.match(/^ {0,3}<(pre|script|style|textarea)(?:[\s>]|$)/i);
    if (type1) return `</${type1[1]!.toLowerCase()}>`;
    if (/^ {0,3}<!--/.test(line)) return "-->";
    if (/^ {0,3}<\?/.test(line)) return "?>";
    if (/^ {0,3}<!\[CDATA\[/.test(line)) return "]]>";
    if (/^ {0,3}<![A-Z]/.test(line)) return ">";
    return undefined;
  };
  const firstLineCloser = matchOpener(lines[startLine - 1] ?? "");
  if (firstLineCloser) return firstLineCloser;
  for (let ln = endLine; ln >= startLine; ln -= 1) {
    const c = matchOpener(lines[ln - 1] ?? "");
    if (c) return c;
  }
  return "-->";
}

function closeTrailingCodeOrHtmlBlocks(text: string, separator = "\n\n"): string {
  if (!text) return text;
  let current = text;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const probe = makeUniqueFenceProbe(current);
    const tree = fromMarkdown(`${current}${separator}${probe}`) as unknown as MdastAstNode;
    const enclosing = findEnclosingCodeOrHtmlNode(tree, probe);
    if (!enclosing) break;
    if (enclosing.type === "code") {
      const fence = extractFenceCloserForCodeNode(current, enclosing);
      current = `${current}\n${fence.char.repeat(fence.len)}`;
    } else {
      const htmlCloser = resolveHtmlBlockCloser(current, enclosing);
      current = `${current}\n${htmlCloser}`;
    }
  }
  return current;
}

/**
 * Appends a host-owned Markdown section strictly outside any unclosed CommonMark fenced code
 * block or Type 1–5 raw HTML block in `base`.
 */
export function appendOutsideMarkdownFence(
  base: string,
  section: string,
  separator = "\n\n",
): string {
  const trimmedBase = base.trimEnd();
  if (!trimmedBase) return section;
  const safeBase = closeTrailingCodeOrHtmlBlocks(trimmedBase, separator);
  return `${safeBase}${separator}${section}`;
}
