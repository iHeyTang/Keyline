import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";

export const MAX_INLINE_RUNTIME_SLOTS = 6;

export type RuntimePickerFilterMode = "all" | "ready";

export interface RuntimeReadyContext {
  hasApiKey?: boolean;
}

export function providerDisplayLabel(provider: Pick<RuntimeProviderRecord, "kind" | "name">): string {
  const trimmed = provider.name.trim();
  if (provider.kind === "builtin_api" && /^Keyline\s*内置\s*API$/i.test(trimmed)) {
    return "内置 API";
  }
  if (/^Claude\s+Code\s+CLI$/i.test(trimmed)) return "Claude Code";
  if (/^Antigravity\s+CLI$/i.test(trimmed)) return "Antigravity";
  if (/^OpenCode\s*\(ACP\)$/i.test(trimmed)) return "OpenCode";
  return trimmed;
}

export function isRuntimeProviderReady(
  provider: Pick<RuntimeProviderRecord, "kind" | "available">,
  readyContext?: RuntimeReadyContext | null,
): boolean {
  if (provider.kind === "builtin_api") {
    return readyContext && typeof readyContext.hasApiKey === "boolean"
      ? readyContext.hasApiKey
      : provider.available;
  }
  return provider.available;
}

export function selectVisibleRuntimeProviders<
  T extends Pick<RuntimeProviderRecord, "id" | "kind" | "available">,
>(
  providers: readonly T[],
  selectedId: string | undefined,
  maxSlots: number = MAX_INLINE_RUNTIME_SLOTS,
): { visible: T[]; overflowCount: number } {
  if (providers.length <= maxSlots) {
    return { visible: [...providers], overflowCount: 0 };
  }

  const visibleSlots = Math.max(1, maxSlots - 1);
  const ranked = [...providers].sort((a, b) => {
    const rank = (item: T) => (item.kind === "builtin_api" ? 0 : item.available ? 1 : 2);
    return rank(a) - rank(b);
  });

  const visible = ranked.slice(0, visibleSlots);
  if (selectedId && !visible.some((item) => item.id === selectedId)) {
    const selected = providers.find((item) => item.id === selectedId);
    if (selected) {
      visible[visible.length - 1] = selected;
    }
  }

  return {
    visible,
    overflowCount: providers.length - visible.length,
  };
}

export function filterRuntimeProviders<
  T extends Pick<RuntimeProviderRecord, "id" | "kind" | "name" | "available" | "preset" | "command" | "detectedVersion">,
>(
  providers: readonly T[],
  query: string,
  filterMode: RuntimePickerFilterMode,
  readyContext?: RuntimeReadyContext | null,
): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  return providers.filter((provider) => {
    if (filterMode === "ready" && !isRuntimeProviderReady(provider, readyContext)) {
      return false;
    }
    if (!normalizedQuery) return true;
    const haystack = [
      providerDisplayLabel(provider),
      provider.name,
      provider.id,
      provider.preset ?? "",
      provider.command ?? "",
      provider.detectedVersion ?? "",
    ].join(" ").toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export interface CliModelPresetSpec {
  placeholder: string;
  suggestions: readonly string[];
  hint: string;
}

export function cliModelPresetsForProvider(
  provider?: Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command"> | null,
): CliModelPresetSpec {
  const preset = provider?.preset?.toLowerCase();
  const id = provider?.id.toLowerCase() ?? "";
  const name = provider?.name.toLowerCase() ?? "";
  const cmd = (provider?.command ?? "").toLowerCase();

  if (preset === "codex" || id.includes("codex") || name.includes("codex") || cmd.endsWith("/codex") || cmd === "codex") {
    return {
      placeholder: "例如：gpt-5.4、gpt-5.3-codex（留空沿用 ~/.codex 默认）",
      suggestions: ["gpt-5.4", "gpt-5.3-codex", "o3"],
      hint: "运行时自动附加 -m <模型名>，可用于覆盖本机 ~/.codex/config.toml 默认模型。",
    };
  }
  if (preset === "claude" || id.includes("claude") || name.includes("claude") || cmd.endsWith("/claude") || cmd === "claude") {
    return {
      placeholder: "例如：sonnet、opus、claude-sonnet-4-6（留空沿用默认）",
      suggestions: ["sonnet", "opus", "haiku"],
      hint: "运行时自动附加 --model <模型名>，支持别名或完整模型 ID。",
    };
  }
  if (preset === "gemini" || id.includes("gemini") || name.includes("gemini") || cmd.endsWith("/gemini") || cmd === "gemini") {
    return {
      placeholder: "例如：gemini-2.5-pro、gemini-2.5-flash（留空沿用默认）",
      suggestions: ["gemini-2.5-pro", "gemini-2.5-flash"],
      hint: "运行时自动附加 -m <模型名> 覆盖默认模型。",
    };
  }
  return {
    placeholder: "输入模型名覆盖默认配置（留空沿用本机 CLI 默认）",
    suggestions: [],
    hint: "留空则沿用本机 CLI 自身的默认模型设置。",
  };
}

export function readAgentModelOverride(
  agent?: { runtimeOverride?: Record<string, unknown> } | null,
): string {
  const raw = agent?.runtimeOverride?.model;
  return typeof raw === "string" ? raw.trim() : "";
}

export function withAgentModelOverride(
  existingOverride: Record<string, unknown> | undefined,
  model: string,
): Record<string, unknown> | undefined {
  const clean = model.trim();
  const next: Record<string, unknown> = { ...(existingOverride ?? {}) };
  if (clean) {
    next.model = clean;
  } else {
    delete next.model;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

