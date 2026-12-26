// Pure shared domain helpers for Partner Squad (Chief of Staff + Specialists),
// engine/model display, and independent reviewer selection.
// Shared across Desktop, Cloud PC, and Cloud Mobile PWA.

export interface SquadAgentLike {
  id: string;
  name?: string;
  slug?: string;
  isSecretary?: boolean;
  archived?: boolean;
  roleTitle?: string;
  description?: string;
  runtimeProviderId?: string | null;
  runtimeOverride?: { model?: string | null } | null;
  executionSafetyMode?: string | null;
}

export interface CompactProviderLike {
  id: string;
  name?: string;
  available?: boolean;
  kind?: string;
  defaultModel?: string;
}

const KNOWN_ENGINE_LABELS: Record<string, string> = {
  "keyline-ai": "Keyline AI",
  "keyline_ai": "Keyline AI",
  "builtin": "Keyline AI",
  "codex": "Codex",
  "claude": "Claude Code",
  "claude-code": "Claude Code",
  "claude_code": "Claude Code",
  "antigravity": "Antigravity",
  "opencode": "OpenCode",
  "deepseek": "DeepSeek",
  "gemini": "Gemini CLI",
  "gemini-cli": "Gemini CLI",
};

const BUILTIN_CHIEF_IDS = new Set(["agent:general", "agent:coordinator", "agent:assistant", "default"]);

export function isChiefOfStaffAgent(
  agent: SquadAgentLike | null | undefined,
  secretaryAgentId?: string | null,
): boolean {
  if (!agent) return false;
  if (agent.isSecretary === true) return true;
  if (secretaryAgentId && agent.id === secretaryAgentId) return true;
  if (BUILTIN_CHIEF_IDS.has(agent.id)) return true;
  if (agent.slug && agent.slug.toLowerCase() === "assistant") return true;
  return false;
}

export function findChiefOfStaffAgent<T extends SquadAgentLike>(
  agents: readonly T[],
  secretaryAgentId?: string | null,
): T | undefined {
  const active = agents.filter((a) => !a.archived);
  if (active.length === 0) return undefined;
  return (
    active.find((a) => a.isSecretary === true)
    ?? (secretaryAgentId ? active.find((a) => a.id === secretaryAgentId) : undefined)
    ?? active.find((a) => BUILTIN_CHIEF_IDS.has(a.id) || a.slug?.toLowerCase() === "assistant")
    ?? active[0]
  );
}

export function normalizeEngineProviderLabel(
  providerId?: string | null,
  providers?: readonly CompactProviderLike[],
): string {
  const raw = typeof providerId === "string" ? providerId.trim() : "";
  if (!raw) return "Keyline AI";
  if (providers && providers.length > 0) {
    const matched = providers.find((p) => p.id === raw);
    if (matched?.name?.trim()) return matched.name.trim();
  }
  const stripped = raw.replace(/^(?:rt|provider|runtime|builtin):/i, "").trim();
  const key = stripped.toLowerCase();
  if (KNOWN_ENGINE_LABELS[key]) return KNOWN_ENGINE_LABELS[key];
  return stripped || "Keyline AI";
}

export function formatAgentEngineSummary(
  agent: SquadAgentLike | null | undefined,
  providers?: readonly CompactProviderLike[],
): string {
  const engine = normalizeEngineProviderLabel(agent?.runtimeProviderId, providers);
  const model = typeof agent?.runtimeOverride?.model === "string" ? agent.runtimeOverride.model.trim() : "";
  return model ? `${engine} · ${model}` : engine;
}

export interface IndependentReviewerChoice {
  kind: "agent" | "provider";
  agentId?: string;
  providerId?: string;
  crossEngine: boolean;
  sameAsOwner: boolean;
}

export function selectSuggestedIndependentReviewer(
  agents: readonly SquadAgentLike[],
  ownerAgentId?: string | null,
  providers?: readonly CompactProviderLike[],
): IndependentReviewerChoice | null {
  const active = agents.filter((a) => !a.archived);
  const owner = ownerAgentId ? active.find((a) => a.id === ownerAgentId) : undefined;
  const ownerProvider = (owner?.runtimeProviderId || "keyline-ai").trim();

  // 1. Prefer an active specialist running on a different engine
  const altEngineAgent = active.find(
    (a) => a.id !== ownerAgentId && (a.runtimeProviderId || "keyline-ai").trim() !== ownerProvider,
  );
  if (altEngineAgent) {
    return {
      kind: "agent",
      agentId: altEngineAgent.id,
      providerId: altEngineAgent.runtimeProviderId || undefined,
      crossEngine: true,
      sameAsOwner: false,
    };
  }

  // 2. Otherwise prefer another available engine provider (owner persona in clean context on alt engine)
  const altProvider = (providers ?? []).find(
    (p) => p.available !== false && p.id.trim() && p.id.trim() !== ownerProvider,
  );
  if (altProvider) {
    return {
      kind: "provider",
      providerId: altProvider.id,
      crossEngine: true,
      sameAsOwner: true,
    };
  }

  // 3. Otherwise another partner (independent context)
  const peerAgent = active.find((a) => a.id !== ownerAgentId);
  if (peerAgent) {
    return {
      kind: "agent",
      agentId: peerAgent.id,
      providerId: peerAgent.runtimeProviderId || undefined,
      crossEngine: false,
      sameAsOwner: false,
    };
  }

  // 4. Single-partner, single-engine fallback: owner in isolated clean read-only context
  if (owner) {
    return {
      kind: "agent",
      agentId: owner.id,
      providerId: owner.runtimeProviderId || undefined,
      crossEngine: false,
      sameAsOwner: true,
    };
  }
  return null;
}
