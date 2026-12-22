import type { MatterNavigation, MatterSummary, MatterTimelineItem, MatterXray } from "../../packages/agent/protocol.ts";
import { extractMatterQueueDockState } from "../shared/matter-queue-dock.ts";
import { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
import type { NavigationTurn } from "./conversation-navigation.ts";
import { prepareMatterTurns } from "./matter-turn-navigation.ts";

function createdAt(item: MatterTimelineItem) {
  return typeof item.metadata?.createdAt === "number" ? item.metadata.createdAt : item.at;
}

// Page boundaries count all follow-ups, including automated or queued work.
// The rail itself must follow exactly the same visibility rules as the bubbles.
export function prepareMatterNavigation(data: MatterNavigation, matter: MatterSummary) {
  const { task, timeline, runsByTask, pageSize } = data;
  const inputs = new Map(data.inputArtifacts.map(file => [file.id, file]));
  const outputs = new Map(data.artifacts.map(file => [file.id, file]));
  const { visibleTimeline } = extractMatterQueueDockState({
    timeline, runsByTask, inputArtifactsById: inputs, artifactsById: outputs,
  });
  const { entries } = buildMatterThreadModel({ matter: { ...matter, task }, timeline: visibleTimeline, runsByTask });
  const { turns } = prepareMatterTurns(task, entries, {
    rootTaskId: task.id, matterTitle: task.title, timeline: visibleTimeline,
  }, inputs, outputs);

  const followups = timeline.filter(item => item.kind === "followup" && item.taskId);
  const ids = followups.map(item => item.taskId!);
  const positions = new Map(ids.map((id, i) => [id, i]));
  const times = followups.map(createdAt);
  function atOrBefore(at: number) {
    let low = 0, high = times.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (times[mid]! <= at) low = mid + 1;
      else high = mid;
    }
    return low - 1;
  }
  const targets = new Map([[task.id, -1]]);
  for (const item of timeline) {
    if (item.kind !== "mail") continue;
    const link = item.metadata?.deliveryMode === "steer" ? item.metadata.steeredTaskId ?? item.taskId
      : item.metadata?.followupTaskId;
    // Unlinked and legacy prompts use the same time window as the mailbox query.
    const at = createdAt(item);
    const index = typeof link === "string" ? positions.get(link) : undefined;
    targets.set(item.id, index ?? atOrBefore(at));
  }
  return { taskId: task.id, turns, targets, ids, positions, times, pageSize };
}

export type MatterTurnIndex = ReturnType<typeof prepareMatterNavigation>;

// Use full text for mounted turns and display new messages immediately, even
// while the compact index is being refreshed.
export function mergeNavigationTurns(index: MatterTurnIndex | undefined, loaded: NavigationTurn[], hidden: Set<string>) {
  if (!index) return loaded;
  const live = new Map(loaded.map(turn => [turn.id, turn]));
  const turns: NavigationTurn[] = [];
  for (const turn of index.turns) {
    if (!hidden.has(turn.id)) turns.push(live.get(turn.id) ?? turn);
    live.delete(turn.id);
  }
  return turns.concat([...live.values()]);
}

export function beforeForTurn(index: MatterTurnIndex, turnId: string, liveCursor: string) {
  const end = index.positions.get(liveCursor);
  const pos = index.targets.get(turnId);
  if (end === undefined || pos === undefined || pos >= end) return undefined;
  // The root at position -1 may have a page of its own.
  return index.ids[end - Math.floor((end - pos - 1) / index.pageSize) * index.pageSize];
}

export interface HistorySegment {
  before: string;
  page: MatterXray;
}

// A burst of new turns can move the live cursor beyond the last index. Until
// both boundaries are known, keep normal paging available from the live tail.
export function selectMatterHistory(live: MatterXray | undefined, navigation?: MatterTurnIndex, history?: HistorySegment) {
  const cursor = live?.threadPage?.nextCursor;
  const index = cursor && navigation?.taskId === live?.matter.task.id && navigation?.positions.has(cursor)
    ? navigation : undefined;
  const segment = index && history?.page.matter.task.id === index.taskId && index.positions.has(history.before)
    ? history : undefined;
  const gap = segment && cursor && index ? historyGap(index, segment.before, cursor) : undefined;
  return { index, segment, gap };
}

// Keep the live tail separate until the two ranges actually touch. A refresh
// can move its boundary by less than one page, so allow overlap on the last read.
export function historyGap(index: MatterTurnIndex, before: string, liveCursor: string) {
  const start = index.positions.get(before);
  const end = index.positions.get(liveCursor);
  if (start === undefined || end === undefined || start >= end) return undefined;
  return {
    since: index.times[start]!,
    until: index.times[end]!,
    next: index.ids[Math.min(start + index.pageSize, end)]!,
  };
}
