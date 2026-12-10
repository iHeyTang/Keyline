import type { MatterSummary } from "../../packages/agent/protocol.ts";

export type AgentMatterRole = "owner" | "participant";

export interface AgentMatterItem {
  matter: MatterSummary;
  role: AgentMatterRole;
}

export function isActiveMatterSummary(matter: MatterSummary): boolean {
  return (
    matter.matterPhase === "triaged"
    || matter.matterPhase === "planning"
    || matter.matterPhase === "running"
    || matter.matterPhase === "recovering"
    || matter.matterPhase === "finalizing"
    || matter.matterPhase === "needs_boss"
    || matter.matterPhase === "interrupted"
    || matter.pendingDecisionCount > 0
  );
}

/**
 * Determine whether an agent participated in a Matter and whether it is the Lead Owner ("owner")
 * or a collaborator / subtask assignee / reviewer ("participant").
 */
export function resolveAgentMatterRole(matter: MatterSummary, agentId?: string | null): AgentMatterRole | null {
  if (!agentId) return null;
  if (matter.ownerAgentId === agentId) return "owner";
  if (matter.collaboratorIds.includes(agentId)) return "participant";
  if ((matter.subtasksPreview ?? []).some((s) => s.assigneeAgentId === agentId)) return "participant";
  return null;
}

/**
 * Return all Matters that an agent leads or participated in, ordered with active matters first
 * and then by most recently updated.
 */
export function selectAgentMatters(
  matters: readonly MatterSummary[],
  agentId?: string | null,
): AgentMatterItem[] {
  if (!agentId) return [];
  const items: AgentMatterItem[] = [];
  for (const matter of matters) {
    const role = resolveAgentMatterRole(matter, agentId);
    if (!role) continue;
    items.push({ matter, role });
  }
  items.sort((a, b) => {
    const aActive = isActiveMatterSummary(a.matter) ? 0 : 1;
    const bActive = isActiveMatterSummary(b.matter) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return b.matter.task.updatedAt - a.matter.task.updatedAt;
  });
  return items;
}
