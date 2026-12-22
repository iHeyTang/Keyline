import type { MatterEdge, MatterXray } from "../../packages/agent/protocol.ts";
import { isActiveFollowupItem, isActiveSubtaskOrReviewItem } from "./matter-thread-order.ts";

function mergeById<T extends { id: string }>(older: readonly T[], current: readonly T[]): T[] {
  const items = new Map(older.map((item) => [item.id, item]));
  for (const item of current) items.set(item.id, item);
  return [...items.values()];
}

export function mergeMatterThreadPage(older: MatterXray, current: MatterXray): MatterXray {
  if (!older.threadPage || !current.threadPage || older.matter.task.id !== current.matter.task.id
    || Boolean(older.historyLimited) !== Boolean(current.historyLimited)) return current;
  const restoreRoot = older.threadPage.rootTurnIncluded && !current.threadPage.rootTurnIncluded;
  const edgeKey = ({ fromTaskId, toTaskId }: MatterEdge) => `${fromTaskId}:${toTaskId}`;
  const edges = new Map([...older.edges, ...current.edges].map((edge) => [edgeKey(edge), edge]));
  const olderSubtasks = new Map(older.subtasks.map((task) => [task.id, task]));
  const currentSubtaskIds = new Set(current.subtasks.map((task) => task.id));
  const subtasks = [
    ...older.subtasks.filter((task) => !currentSubtaskIds.has(task.id)),
    ...current.subtasks.map((task) => {
      const previous = olderSubtasks.get(task.id);
      if (!task.detailsDeferred || !previous || previous.detailsDeferred || previous.runId !== task.runId) return task;
      const { detailsDeferred: _deferred, text: _empty, ...metadata } = task;
      return { ...previous, ...metadata };
    }),
  ];
  const reviewsByTask = { ...older.reviewsByTask };
  for (const [taskId, reviews] of Object.entries(current.reviewsByTask ?? {})) {
    reviewsByTask[taskId] = mergeById(reviewsByTask[taskId] ?? [], reviews);
  }
  return {
    ...current,
    matter: restoreRoot ? {
      ...current.matter,
      task: {
        ...current.matter.task,
        text: older.matter.task.text,
        result: current.matter.task.result && older.matter.task.result
          ? { ...current.matter.task.result, text: older.matter.task.result.text }
          : current.matter.task.result ?? older.matter.task.result,
      },
    } : current.matter,
    subtasks,
    edges: [...edges.values()],
    timeline: mergeById(older.timeline, current.timeline).sort((a, b) => a.at - b.at),
    decisions: mergeById(older.decisions.filter((approval) => approval.status !== "pending"), current.decisions),
    runsByTask: { ...older.runsByTask, ...current.runsByTask },
    reviewsByTask,
    artifacts: mergeById(older.artifacts, current.artifacts),
    inputArtifacts: mergeById(older.inputArtifacts ?? [], current.inputArtifacts ?? []),
    threadPage: {
      ...older.threadPage,
      rootTurnIncluded: older.threadPage.rootTurnIncluded || current.threadPage.rootTurnIncluded,
    },
  };
}

/** Reconcile after loading history so a new tail page does not drop the reader's earlier turns. */
export function mergeMatterThreadRefresh(previous: MatterXray, next: MatterXray): MatterXray {
  const boundary = next.threadPage?.nextCursor;
  // More than one page may have arrived while the task was closed. Without
  // overlap we must keep the fresh cursor so the intervening turns are reachable.
  if (!boundary || !previous.timeline.some((item) => item.kind === "followup" && item.taskId === boundary)) return next;
  // The fresh page owns live entries. A cancelled or replaced run must not
  // persist on screen just because it used to be in the visible tail.
  const older = {
    ...previous,
    subtasks: previous.subtasks.filter((task) => task.status !== "queued" && task.status !== "running"),
    timeline: previous.timeline.filter((item) => !isActiveFollowupItem(item) && !isActiveSubtaskOrReviewItem(item)),
    runsByTask: Object.fromEntries(Object.entries(previous.runsByTask ?? {}).filter(([, run]) => run.status !== "running")),
  };
  return mergeMatterThreadPage(older, next);
}
