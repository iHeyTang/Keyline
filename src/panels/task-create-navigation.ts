import type { MatterSummary } from "../../packages/agent/protocol.ts";

export interface TaskRailFilterState {
  projectFilter: string;
  agentFilter: string;
}

export type FilterableMatter = Pick<MatterSummary, "ownerAgentId" | "collaboratorIds"> & {
  task: Pick<MatterSummary["task"], "id" | "projectId">;
};

/**
 * Optimistically inserts (or updates) a newly created matter at the front of the
 * workspace matter list so TasksView immediately recognizes the target matter ID
 * on the first render after creation, without falling back to an older matter.
 */
export function upsertMatterSummary(
  matters: readonly MatterSummary[] | undefined,
  created: MatterSummary,
): MatterSummary[] {
  const list = matters ?? [];
  const existingIdx = list.findIndex((item) => item.task.id === created.task.id);
  if (existingIdx >= 0) {
    const next = list.slice();
    next[existingIdx] = created;
    return next;
  }
  return [created, ...list];
}

/**
 * Reconciles the current TasksView project/agent filters so that jumping to
 * `matter` guarantees the matter is inside the active scope and visible in the rail.
 */
export function reconcileTaskFiltersForMatter(
  current: TaskRailFilterState,
  matter: FilterableMatter,
): TaskRailFilterState {
  const matterProjectId = matter.task.projectId || "";
  let projectFilter = current.projectFilter;
  if (projectFilter === "unassigned") {
    if (matterProjectId) {
      projectFilter = matterProjectId;
    }
  } else if (projectFilter !== "all" && matterProjectId !== projectFilter) {
    projectFilter = matterProjectId || "all";
  }

  let agentFilter = current.agentFilter;
  if (
    agentFilter !== "all"
    && matter.ownerAgentId !== agentFilter
    && !(matter.collaboratorIds ?? []).includes(agentFilter)
  ) {
    agentFilter = "all";
  }

  return { projectFilter, agentFilter };
}
