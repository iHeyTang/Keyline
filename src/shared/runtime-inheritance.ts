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
 * Formats a concise model label suitable for a single-line composer capsule.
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
