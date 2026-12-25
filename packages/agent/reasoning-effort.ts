import {
  normalizeReasoningEffort,
  type AgentProfile,
  type ReasoningEffortLevel,
  type RuntimeModelCatalog,
  type RuntimeProviderRecord,
} from "./protocol.ts";
import { findRuntimeCatalogEntry, KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

/**
 * Engines whose Keyline transport actually forwards an independent `reasoningEffort` control.
 * Note: Antigravity (`agy`) encodes effort directly into its model IDs (e.g. `Gemini Neon (High)`)
 * and runs via ACP without a separate effort parameter, so it is intentionally excluded here.
 */
export const REASONING_EFFORT_PRESETS = new Set(["keyline", "codex", "claude"]);

const EFFORT_LADDER: readonly ReasoningEffortLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;

export interface ModelReasoningEffortSpec {
  supported: ReasoningEffortLevel[];
  defaultEffort?: ReasoningEffortLevel;
  descriptions?: Record<string, string>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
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

export function resolveModelReasoningEffortSpec(params: {
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null;
  modelId?: string;
  catalog?: RuntimeModelCatalog | null;
}): ModelReasoningEffortSpec {
  if (!params.provider || !providerSupportsReasoningEffort(params.provider)) {
    return { supported: [] };
  }
  const preset = resolveProviderPresetKey(params.provider);
  const models = params.catalog?.models ?? [];
  const cleanModel = params.modelId?.trim();
  const matched = cleanModel
    ? models.find((m) => m.id.toLowerCase() === cleanModel.toLowerCase())
    : (params.catalog?.configuredDefault
      ? models.find((m) => m.id.toLowerCase() === params.catalog!.configuredDefault!.toLowerCase())
      : models.find((m) => m.isDefault));

  if (matched) {
    if (Array.isArray(matched.supportedReasoningEfforts)) {
      const supported: ReasoningEffortLevel[] = [];
      for (const raw of matched.supportedReasoningEfforts) {
        const level = normalizeReasoningEffort(raw);
        if (level && !supported.includes(level)) supported.push(level);
      }
      const defaultEffort = normalizeReasoningEffort(matched.defaultReasoningEffort);
      return {
        supported,
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(matched.reasoningEffortDescriptions ? { descriptions: matched.reasoningEffortDescriptions } : {}),
      };
    }
    if (matched.supportsReasoning === false) {
      return { supported: [] };
    }
  }

  if (preset === "keyline") {
    if (cleanModel && /^deepseek-/i.test(cleanModel)) return { supported: [] };
    return { supported: ["off", "low", "medium", "high"] };
  }
  if (preset === "claude") {
    if (cleanModel && /\bhaiku\b|claude-haiku/i.test(cleanModel)) {
      return { supported: ["low", "medium", "high"] };
    }
    return { supported: ["low", "medium", "high", "xhigh", "max"] };
  }
  if (preset === "codex") {
    return { supported: ["low", "medium", "high", "xhigh", "max"] };
  }
  return { supported: [] };
}

export function resolveModelSupportedReasoningEfforts(params: {
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null;
  modelId?: string;
  catalog?: RuntimeModelCatalog | null;
}): ReasoningEffortLevel[] {
  return resolveModelReasoningEffortSpec(params).supported;
}

export function clampReasoningEffortForModel(
  effort: ReasoningEffortLevel | undefined,
  supportedEfforts: readonly ReasoningEffortLevel[],
): ReasoningEffortLevel | undefined {
  const normalized = normalizeReasoningEffort(effort);
  if (!normalized || supportedEfforts.length === 0) return undefined;
  const exact = supportedEfforts.find((item) => item.toLowerCase() === normalized.toLowerCase());
  if (exact) return exact;

  const idx = EFFORT_LADDER.indexOf(normalized);
  if (idx < 0) return undefined;
  // Walk downward first (e.g. max/xhigh -> high on Haiku), then upward (e.g. off -> low on Codex/Claude).
  for (let i = idx - 1; i >= 0; i--) {
    const candidate = EFFORT_LADDER[i]!;
    if (supportedEfforts.includes(candidate)) return candidate;
  }
  for (let i = idx + 1; i < EFFORT_LADDER.length; i++) {
    const candidate = EFFORT_LADDER[i]!;
    if (supportedEfforts.includes(candidate)) return candidate;
  }
  return undefined;
}

export function readAgentReasoningEffort(
  agent?: Pick<AgentProfile, "runtimeOverride" | "reasoningEffort"> | null,
): ReasoningEffortLevel | undefined {
  const override = asRecord(agent?.runtimeOverride);
  return normalizeReasoningEffort(override?.reasoningEffort ?? agent?.reasoningEffort);
}

export function readProviderReasoningEffort(
  provider?: Pick<RuntimeProviderRecord, "config"> | null,
): ReasoningEffortLevel | undefined {
  const cfg = asRecord(provider?.config);
  return normalizeReasoningEffort(cfg?.reasoningEffort);
}

export function resolveEffectiveReasoningEffort(params: {
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind" | "config"> | null;
  agent?: Pick<AgentProfile, "runtimeOverride" | "reasoningEffort"> | null;
  modelId?: string;
  catalog?: RuntimeModelCatalog | null;
  explicitEffort?: ReasoningEffortLevel;
}): ReasoningEffortLevel | undefined {
  if (!params.provider || !providerSupportsReasoningEffort(params.provider)) return undefined;
  const requested = normalizeReasoningEffort(
    params.explicitEffort
    ?? readAgentReasoningEffort(params.agent)
    ?? readProviderReasoningEffort(params.provider),
  );
  if (!requested) return undefined;
  const supported = resolveModelSupportedReasoningEfforts({
    provider: params.provider,
    modelId: params.modelId,
    catalog: params.catalog,
  });
  return clampReasoningEffortForModel(requested, supported);
}

export function formatReasoningEffortLabel(
  effort: ReasoningEffortLevel,
  locale: "zh" | "en" = "zh",
): string {
  switch (effort.toLowerCase()) {
    case "off":
      return locale === "en" ? "Off" : "关闭";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
    case "persistent":
      return "Persistent";
    default:
      return effort.charAt(0).toUpperCase() + effort.slice(1);
  }
}

export function formatDefaultReasoningEffortLabel(params: {
  engineEffort?: ReasoningEffortLevel;
  modelDefaultEffort?: ReasoningEffortLevel;
  scope: "engine" | "partner";
  locale?: "zh" | "en";
}): string {
  const locale = params.locale ?? "zh";
  if (params.scope === "partner" && params.engineEffort) {
    const label = formatReasoningEffortLabel(params.engineEffort, locale);
    return locale === "en" ? `Engine default (${label})` : `跟随引擎（${label}）`;
  }
  if (params.modelDefaultEffort) {
    const label = formatReasoningEffortLabel(params.modelDefaultEffort, locale);
    return params.scope === "engine"
      ? (locale === "en" ? `Model default (${label})` : `引擎默认（${label}）`)
      : (locale === "en" ? `Default (${label})` : `沿用默认（${label}）`);
  }
  return params.scope === "engine"
    ? (locale === "en" ? "Engine default" : "引擎默认")
    : (locale === "en" ? "Default" : "沿用默认");
}
