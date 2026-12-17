import type { BackgroundTask, MatterSummary } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface MatterSubtaskProgressSummary {
  /** Total recorded subtasks (including stopped). */
  total: number;
  /** Subtasks excluding manually stopped historical ones. */
  activeTotal: number;
  /** Completed subtasks. */
  done: number;
  /** Stopped subtasks. */
  stopped: number;
  /** Currently running or queued subtasks. */
  running: number;
  /** Compact header pill label (e.g. "子任务 2/2" or "子任务 1"). */
  headerChipLabel: string;
  /** Overview card counter label (e.g. "2/2 · 1 已停止", "2/2", or "1 已停止"). */
  overviewCountLabel: string;
  /** Badge count shown on the Overview sidebar tab. */
  overviewBadgeCount: number | undefined;
}

export function summarizeMatterSubtasks(
  subtasks: readonly Pick<BackgroundTask, "status">[],
): MatterSubtaskProgressSummary {
  const total = subtasks.length;
  let done = 0;
  let stopped = 0;
  let running = 0;
  for (const s of subtasks) {
    if (s.status === "completed") done += 1;
    else if (s.status === "stopped") stopped += 1;
    else if (s.status === "running" || s.status === "queued") running += 1;
  }
  const activeTotal = total - stopped;
  const headerChipLabel = activeTotal > 0
    ? tr("子任务 {done}/{activeTotal}", "Subtasks {done}/{activeTotal}", { done, activeTotal })
    : tr("子任务 {total}", "Subtasks {total}", { total });
  const overviewCountLabel = activeTotal > 0
    ? (stopped > 0
      ? tr("{done}/{activeTotal} · {stopped} 已停止", "{done}/{activeTotal} · {stopped} stopped", { done, activeTotal, stopped })
      : `${done}/${activeTotal}`)
    : (stopped > 0 ? tr("{stopped} 已停止", "{stopped} stopped", { stopped }) : "0/0");
  const overviewBadgeCount = activeTotal > 0 ? activeTotal : (total > 0 ? total : undefined);
  return {
    total,
    activeTotal,
    done,
    stopped,
    running,
    headerChipLabel,
    overviewCountLabel,
    overviewBadgeCount,
  };
}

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
