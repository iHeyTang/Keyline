import {
  normalizeReasoningEffort,
  type AgentProfile,
  type ReasoningEffortLevel,
  type RuntimeProviderRecord,
  type TaskProject,
} from "../../packages/agent/protocol.ts";
import { runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";

export interface RuntimeSelectionValue {
  runtimeProviderId?: string | null;
  runtimeModel?: string | null;
  reasoningEffort?: ReasoningEffortLevel | null;
}

export type RuntimeInheritanceSource = "task" | "space" | "partner" | "none";

export interface ResolvedRuntimeInheritance {
  effectiveProviderId: string;
  effectiveProvider?: RuntimeProviderRecord;
  effectiveModel: string;
  effectiveReasoningEffort: ReasoningEffortLevel | "";
  source: RuntimeInheritanceSource;
  inheritedProviderId: string;
  inheritedProvider?: RuntimeProviderRecord;
  inheritedModel: string;
  inheritedReasoningEffort: ReasoningEffortLevel | "";
  inheritedSource: Exclude<RuntimeInheritanceSource, "task">;
  isOverridden: boolean;
  spaceName?: string;
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readOverrideModel(override?: Record<string, unknown> | null): string {
  return override ? cleanString(override.model) : "";
}

function readOverrideEffort(override?: Record<string, unknown> | null): ReasoningEffortLevel | "" {
  if (!override) return "";
  return normalizeReasoningEffort(override.reasoningEffort) ?? "";
}

function sameRuntimeEngine(
  providerById: ReadonlyMap<string, RuntimeProviderRecord>,
  a?: string,
  b?: string,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const pa = providerById.get(a);
  const pb = providerById.get(b);
  return Boolean(pa && pb && runtimeEngineKey(pa) === runtimeEngineKey(pb));
}

/**
 * Resolves the 3-tier runtime inheritance chain for UI presentation and submission:
 *   Explicit task/draft override > Space (project) default > Partner global default.
 * Mirrors `AgentEngine.resolveEffectiveRuntimeAgent` so preview and execution match exactly.
 */
export function resolveRuntimeInheritance(params: {
  providers: readonly RuntimeProviderRecord[];
  override?: RuntimeSelectionValue | null;
  space?: Pick<TaskProject, "id" | "name" | "runtimeProviderId" | "runtimeOverride"> | null;
  partner?: Pick<AgentProfile, "id" | "name" | "runtimeProviderId" | "runtimeOverride" | "reasoningEffort"> | null;
}): ResolvedRuntimeInheritance {
  const providerById = new Map(params.providers.map((p) => [p.id, p]));

  const spaceProviderId = cleanString(params.space?.runtimeProviderId);
  const spaceModel = readOverrideModel(params.space?.runtimeOverride);
  const spaceEffort = readOverrideEffort(params.space?.runtimeOverride);

  const partnerProviderId = cleanString(params.partner?.runtimeProviderId);
  const partnerModel = readOverrideModel(params.partner?.runtimeOverride);
  const partnerEffort = normalizeReasoningEffort(params.partner?.reasoningEffort)
    ?? readOverrideEffort(params.partner?.runtimeOverride);

  const inheritedSource: Exclude<RuntimeInheritanceSource, "task"> = spaceProviderId
    ? "space"
    : partnerProviderId
      ? "partner"
      : "none";
  const inheritedProviderId = spaceProviderId || partnerProviderId;
  const inheritedProvider = inheritedProviderId ? providerById.get(inheritedProviderId) : undefined;
  const inheritedModel = spaceProviderId ? spaceModel : partnerModel;
  const inheritedReasoningEffort: ReasoningEffortLevel | "" = spaceProviderId
    ? spaceEffort
    : partnerEffort;

  const explicitProviderId = cleanString(params.override?.runtimeProviderId);
  const explicitModel = cleanString(params.override?.runtimeModel);
  const explicitEffort = normalizeReasoningEffort(params.override?.reasoningEffort) ?? "";

  const effectiveProviderId = explicitProviderId || inheritedProviderId;
  const effectiveProvider = effectiveProviderId ? providerById.get(effectiveProviderId) : undefined;

  const usesSpaceTier = Boolean(
    spaceProviderId && (!explicitProviderId || sameRuntimeEngine(providerById, explicitProviderId, spaceProviderId)),
  );
  const usesPartnerTier = Boolean(
    partnerProviderId && sameRuntimeEngine(providerById, effectiveProviderId, partnerProviderId),
  );

  const effectiveModel = explicitModel
    || (explicitProviderId
      ? (usesSpaceTier ? spaceModel : usesPartnerTier ? partnerModel : "")
      : inheritedModel);

  const effectiveReasoningEffort: ReasoningEffortLevel | "" = explicitEffort
    || (explicitProviderId
      ? (usesSpaceTier ? spaceEffort : usesPartnerTier ? partnerEffort : "")
      : inheritedReasoningEffort);

  const hasExplicitOverride = Boolean(
    (explicitProviderId && explicitProviderId !== inheritedProviderId)
    || (explicitModel && explicitModel !== inheritedModel)
    || (explicitEffort && explicitEffort !== inheritedReasoningEffort),
  );

  const source: RuntimeInheritanceSource = hasExplicitOverride
    ? "task"
    : inheritedSource;

  return {
    effectiveProviderId,
    ...(effectiveProvider ? { effectiveProvider } : {}),
    effectiveModel,
    effectiveReasoningEffort,
    source,
    inheritedProviderId,
    ...(inheritedProvider ? { inheritedProvider } : {}),
    inheritedModel,
    inheritedReasoningEffort,
    inheritedSource,
    isOverridden: hasExplicitOverride,
    ...(params.space?.name ? { spaceName: params.space.name } : {}),
  };
}

/**
 * Formats a concise model label suitable for a single-line field summary.
 */
export function formatCompactModelLabel(modelId: string, displayName?: string): string {
  const preferred = (displayName?.trim() || modelId.trim());
  if (!preferred) return "";
  if (preferred.length <= 24) return preferred;
  // Strip common vendor prefixes such as "claude-" or "models/" when long.
  const trimmed = preferred
    .replace(/^models\//i, "")
    .replace(/^anthropic\//i, "")
    .replace(/^openai\//i, "")
    .replace(/^google\//i, "");
  return trimmed.length <= 24 ? trimmed : `${trimmed.slice(0, 22)}…`;
}

export function resolveProviderDefaultModel(
  provider?: Pick<RuntimeProviderRecord, "config"> | null,
): string {
  const cfg = provider?.config;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return "";
  return cleanString((cfg as Record<string, unknown>).model);
}

/**
 * Composer triggers show only the engine name so footer controls stay legible and uncluttered;
 * full-width form fields (`variant="field"`) keep the full `engine · model · effort` summary.
 */
export function resolveRuntimeTriggerLabel(params: {
  variant: "composer" | "field";
  engineLabel: string;
  compactModel?: string;
  effortLabel?: string;
}): string {
  const engine = params.engineLabel.trim();
  if (params.variant === "composer") {
    return engine;
  }
  return [engine, params.compactModel?.trim() || "", params.effortLabel?.trim() || ""]
    .filter(Boolean)
    .join(" · ");
}

export interface RuntimePickerHoverRow {
  id: "model" | "effort" | "default";
  label: string;
  value: string;
  secondary?: string;
  mono?: boolean;
}

export interface RuntimePickerHoverSummary {
  engineLabel: string;
  sourceLabel: string;
  isOverridden: boolean;
  rows: RuntimePickerHoverRow[];
  hint?: string;
  plainText: string;
}

export function buildRuntimeHoverSummary(params: {
  engineLabel: string;
  effectiveModel: string;
  modelDisplayName?: string;
  defaultModelHint?: string;
  hideModelId?: boolean;
  effectiveEffortLabel?: string;
  defaultEffortLabel?: string;
  supportsEffort: boolean;
  isOverridden: boolean;
  scopeLabel: string;
  inheritedLabel: string;
  disabled?: boolean;
  locale: "zh" | "en";
}): RuntimePickerHoverSummary {
  const isEn = params.locale === "en";
  const engineLabel = params.engineLabel.trim();
  const effectiveModel = params.effectiveModel.trim();
  const displayName = params.modelDisplayName?.trim() || "";
  const defaultModelHint = params.defaultModelHint?.trim() || "";
  const effectiveEffort = params.effectiveEffortLabel?.trim() || "";
  const defaultEffort = params.defaultEffortLabel?.trim() || "";
  const scopeLabel = params.scopeLabel.trim();
  const inheritedLabel = params.inheritedLabel.trim();

  const sourceLabel = params.isOverridden
    ? (isEn ? `Custom for ${scopeLabel}` : `${scopeLabel}已指定`)
    : inheritedLabel;

  const rows: RuntimePickerHoverRow[] = [];

  if (effectiveModel) {
    const hasDistinctDisplayName = Boolean(
      displayName && displayName.toLowerCase() !== effectiveModel.toLowerCase(),
    );
    rows.push({
      id: "model",
      label: isEn ? "Model" : "模型",
      value: hasDistinctDisplayName ? displayName : effectiveModel,
      ...(hasDistinctDisplayName && !params.hideModelId ? { secondary: effectiveModel } : {}),
      mono: !hasDistinctDisplayName && !params.hideModelId,
    });
  } else {
    rows.push({
      id: "model",
      label: isEn ? "Model" : "模型",
      value: defaultModelHint
        ? (isEn ? `Engine default (${defaultModelHint})` : `沿用引擎默认（${defaultModelHint}）`)
        : (isEn ? "Engine default" : "沿用引擎默认"),
      mono: false,
    });
  }

  if (effectiveEffort) {
    rows.push({
      id: "effort",
      label: isEn ? "Reasoning" : "思考深度",
      value: effectiveEffort,
    });
  } else if (params.supportsEffort) {
    rows.push({
      id: "effort",
      label: isEn ? "Reasoning" : "思考深度",
      value: defaultEffort
        ? (isEn ? `Default (${defaultEffort})` : `沿用默认（${defaultEffort}）`)
        : (isEn ? "Default" : "沿用默认"),
    });
  }

  if (params.isOverridden && inheritedLabel) {
    rows.push({
      id: "default",
      label: isEn ? "Default" : "默认",
      value: inheritedLabel,
    });
  }

  const hint = params.disabled
    ? undefined
    : (isEn ? "Click to switch runtime & model" : "点击切换引擎与模型");

  const plainParts = [
    engineLabel,
    ...rows.map((row) => (row.secondary ? `${row.label}: ${row.value} (${row.secondary})` : `${row.label}: ${row.value}`)),
    sourceLabel,
  ].filter(Boolean);

  return {
    engineLabel,
    sourceLabel,
    isOverridden: params.isOverridden,
    rows,
    ...(hint ? { hint } : {}),
    plainText: plainParts.join(" · "),
  };
}
