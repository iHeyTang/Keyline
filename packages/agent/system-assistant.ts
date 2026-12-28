import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { getProviderSlotMeta } from "./runtime-pool.ts";
import {
  DEFAULT_AGENT_ID,
  type AgentProfile,
  type RuntimeProviderRecord,
  type SystemAssistantResolvedRuntime,
  type SystemAssistantSettings,
} from "./protocol.ts";

export const SYSTEM_ASSISTANT_SETTING_KEY = "system_assistant_settings";

export const DEFAULT_SYSTEM_ASSISTANT_SETTINGS: SystemAssistantSettings = {
  autoGenerateTitle: true,
  autoCurateOverview: true,
  autoCurateProjectWiki: true,
};

function cleanOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function normalizeSystemAssistantSettings(
  raw?: Partial<SystemAssistantSettings> | Record<string, unknown> | null,
): SystemAssistantSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_SYSTEM_ASSISTANT_SETTINGS };
  }
  const rec = raw as Record<string, unknown>;
  const providerId = cleanOptionalString(rec.providerId, 96);
  const model = providerId ? cleanOptionalString(rec.model, 160) : undefined;
  const autoGenerateTitle = rec.autoGenerateTitle === false ? false : true;
  const autoCurateOverview = rec.autoCurateOverview === false ? false : true;
  const autoCurateProjectWiki = rec.autoCurateProjectWiki === false ? false : true;
  return {
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    autoGenerateTitle,
    autoCurateOverview,
    autoCurateProjectWiki,
  };
}

export function mergeSystemAssistantSettingsPatch(
  current: SystemAssistantSettings,
  patch: Record<string, unknown>,
): SystemAssistantSettings {
  const hasProviderPatch = Object.prototype.hasOwnProperty.call(patch, "providerId");
  const hasModelPatch = Object.prototype.hasOwnProperty.call(patch, "model");
  const nextProviderId = hasProviderPatch
    ? cleanOptionalString(patch.providerId, 96)
    : current.providerId;
  const providerChanged = hasProviderPatch && nextProviderId !== current.providerId;
  const nextModel = !nextProviderId
    ? undefined
    : hasModelPatch
      ? cleanOptionalString(patch.model, 160)
      : (providerChanged ? undefined : current.model);
  const nextAutoGenerateTitle = typeof patch.autoGenerateTitle === "boolean"
    ? patch.autoGenerateTitle
    : current.autoGenerateTitle;
  const nextAutoCurate = typeof patch.autoCurateOverview === "boolean"
    ? patch.autoCurateOverview
    : current.autoCurateOverview;
  const nextAutoCurateProjectWiki = typeof patch.autoCurateProjectWiki === "boolean"
    ? patch.autoCurateProjectWiki
    : current.autoCurateProjectWiki;
  return {
    ...(nextProviderId ? { providerId: nextProviderId } : {}),
    ...(nextModel ? { model: nextModel } : {}),
    autoGenerateTitle: nextAutoGenerateTitle,
    autoCurateOverview: nextAutoCurate,
    autoCurateProjectWiki: nextAutoCurateProjectWiki,
  };
}

export interface ResolvedSystemAssistantRuntimeResult {
  provider: RuntimeProviderRecord | null;
  agent: AgentProfile | null;
  model?: string;
  summary: SystemAssistantResolvedRuntime;
}

function providerConfiguredModel(provider: RuntimeProviderRecord): string | undefined {
  const raw = provider.config && typeof provider.config === "object"
    ? (provider.config as Record<string, unknown>).model
    : undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export function buildSystemAssistantSyntheticAgent(
  provider: RuntimeProviderRecord,
  modelOverride?: string,
): AgentProfile {
  const cleanModel = modelOverride?.trim() || undefined;
  return {
    id: DEFAULT_AGENT_ID,
    slug: "system-assistant",
    name: "系统辅助",
    description: "Keyline software-level auxiliary model runner",
    avatar: { icon: "sparkles" },
    runtimeProviderId: provider.id,
    ...(cleanModel ? { runtimeOverride: { model: cleanModel } } : {}),
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
    memoryMode: "private_only",
    maxConcurrency: 1,
    isBuiltin: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
  };
}

export function resolveSystemAssistantRuntime(params: {
  settings: SystemAssistantSettings;
  providers: readonly RuntimeProviderRecord[];
  agents?: readonly AgentProfile[];
  preferredAgentId?: string;
  /**
   * When true (used by active approval safety review / explanation / adaptive curation),
   * pure Keyline AI users with no external CLI can fall back to `rt:keyline` when signed in.
   * Passive background titles, summaries, and wiki curation leave this false by default.
   */
  allowKeylineFallback?: boolean;
}): ResolvedSystemAssistantRuntimeResult {
  const enabledProviders = params.providers.filter((p) =>
    p.available
    && getProviderSlotMeta(p).poolRole !== "disabled");
  const keylineFallback = params.allowKeylineFallback === true
    ? enabledProviders.find((p) => p.id === KEYLINE_RUNTIME_ID)
    : undefined;
  // Background titles, summaries and reviews must never silently opt in to cloud usage
  // or pick runtime slots explicitly marked as disabled in the runtime pool.
  const availableProviders = enabledProviders.filter((p) =>
    p.id !== KEYLINE_RUNTIME_ID || params.settings.providerId === p.id);
  const byId = new Map(availableProviders.map((p) => [p.id, p]));

  const finish = (
    provider: RuntimeProviderRecord,
    source: SystemAssistantResolvedRuntime["source"],
    modelOverride?: string,
  ): ResolvedSystemAssistantRuntimeResult => {
    const cleanOverride = modelOverride?.trim() || undefined;
    const effectiveModel = cleanOverride ?? providerConfiguredModel(provider);
    return {
      provider,
      agent: buildSystemAssistantSyntheticAgent(provider, cleanOverride),
      ...(cleanOverride ? { model: cleanOverride } : {}),
      summary: {
        providerId: provider.id,
        providerName: provider.name,
        ...(provider.preset ? { preset: provider.preset } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        source,
      },
    };
  };

  if (availableProviders.length === 0) {
    if (keylineFallback) {
      const agents = params.agents ?? [];
      const boundToKeyline = (params.preferredAgentId
        && agents.some((a) => a.id === params.preferredAgentId && a.runtimeProviderId === KEYLINE_RUNTIME_ID))
        || agents.some((a) => a.runtimeProviderId === KEYLINE_RUNTIME_ID);
      return finish(keylineFallback, boundToKeyline ? "active_agent" : "first_available");
    }
    return {
      provider: null,
      agent: null,
      summary: { source: "none" },
    };
  }

  // 1. Explicit software-level configured provider (+ optional explicit model)
  if (params.settings.providerId) {
    const configured = byId.get(params.settings.providerId);
    if (configured) {
      return finish(configured, "configured", params.settings.model);
    }
  }

  // 2. Optional caller-preferred agent (only when user has not explicitly configured a global auxiliary provider)
  const agents = params.agents ?? [];
  if (params.preferredAgentId) {
    const preferred = agents.find((a) => a.id === params.preferredAgentId);
    if (preferred) {
      const bound = byId.get(preferred.runtimeProviderId);
      if (bound) {
        return finish(bound, "active_agent");
      }
    }
  }

  // 3. First available provider bound to an active organization agent
  for (const agent of agents) {
    const bound = byId.get(agent.runtimeProviderId);
    if (bound) {
      return finish(bound, "active_agent");
    }
  }

  // 4. Fallback to first available external provider
  return finish(availableProviders[0]!, "first_available");
}
