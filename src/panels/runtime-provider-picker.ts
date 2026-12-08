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
