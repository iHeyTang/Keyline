import type { AgentProfile } from "../../packages/agent/protocol.ts";

export interface ContextPartnerPartition {
  defaultAgent: AgentProfile | null;
  otherAgents: AgentProfile[];
}

/**
 * Splits active workspace partners into the single default context handler
 * (from Settings → 随境 · 截屏 · 快答 → 默认承接伙伴) and the remaining
 * partners kept collapsed behind the inline disclosure toggle.
 */
export function partitionContextPartners(
  agents: readonly AgentProfile[],
  resolvedDefaultAgentId?: string | null,
): ContextPartnerPartition {
  const active = agents.filter((a) => !a.archived);
  if (active.length === 0) {
    return { defaultAgent: null, otherAgents: [] };
  }
  const cleanDefaultId = resolvedDefaultAgentId?.trim() || "";
  const defaultAgent = (cleanDefaultId ? active.find((a) => a.id === cleanDefaultId) : undefined)
    ?? active.find((a) => a.isSecretary)
    ?? active[0]!;
  return {
    defaultAgent,
    otherAgents: active.filter((a) => a.id !== defaultAgent.id),
  };
}
