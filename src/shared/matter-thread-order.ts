import type {
  MatterPhase, MatterRunSummary, MatterSummary, MatterTimelineItem, RunTraceSegmentWindow, ThinkingStep, ToolExecution,
} from "../../packages/agent/protocol.ts";
export {
  filterThinkingForSegmentWindow,
  filterToolsForSegmentWindow,
} from "../../packages/agent/execution-trace.ts";
import { isPlannedSubtaskDispatch, isQuietInTurnSystemTimelineItem } from "./matter-thread-presentation.ts";

const INTERNAL_OVERVIEW_TOOL = "capability_overview";

export function resolveMatterRootTurnAgentId(matter: MatterSummary, run?: MatterRunSummary): string {
  return run?.agentId ?? matter.task.assigneeAgentId ?? matter.ownerAgentId;
}

export function isActiveMatterPhase(phase: MatterPhase): boolean {
  return phase === "triaged" || phase === "planning" || phase === "running"
    || phase === "recovering" || phase === "finalizing";
}

export function isInitialMatterDispatchEvent(ev: MatterTimelineItem, rootTaskId?: string): boolean {
  if (ev.kind !== "mail" || ev.subKind !== "delegate" || ev.fromAgentId) return false;
  if (rootTaskId && ev.taskId && ev.taskId !== rootTaskId) return false;
  return true;
}

export function isBossInstructionItem(ev: MatterTimelineItem): boolean {
  return ev.kind === "mail" && ev.subKind === "boss_instruction";
}

export function isFollowupTriggerInstructionItem(ev: MatterTimelineItem): boolean {
  return isBossInstructionItem(ev)
    && !ev.metadata?.approvalId
    && !ev.metadata?.reviewTaskId
    && ev.metadata?.deliveryMode !== "steer";
}

export function isActiveFollowupItem(ev: MatterTimelineItem): boolean {
  return ev.kind === "followup" && (ev.subKind === "followup_queued" || ev.subKind === "followup_running");
}

export function isActiveSubtaskOrReviewItem(ev: MatterTimelineItem): boolean {
  if (ev.kind !== "subtask_event") return false;
  const status = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
  if (status === "queued" || status === "running") return true;
  return ev.subKind === "queued"
    || ev.subKind === "running"
    || ev.subKind === "review_queued"
    || ev.subKind === "review_running";
}

export interface MatterRunTraceSegment {
  tools: ToolExecution[];
  mediaTools?: ToolExecution[];
  thinking: ThinkingStep[];
  traceCount?: number;
  startedAt: number;
  endedAt: number;
  hasRunningStep: boolean;
  window?: RunTraceSegmentWindow;
}

export type MatterThreadEntry =
  | {
    kind: "timeline";
    id: string;
    at: number;
    orderGroup: number;
    seq: number;
    item: MatterTimelineItem;
    runSegment?: MatterRunTraceSegment;
    hasPriorSegments?: boolean;
  }
  | {
    kind: "root_report";
    id: "root-report";
    at: number;
    orderGroup: number;
    seq: number;
    runSegment?: MatterRunTraceSegment;
    hasPriorSegments?: boolean;
  }
  | {
    kind: "root_terminal";
    id: "root-terminal";
    at: number;
    orderGroup: number;
    seq: number;
    runSegment?: MatterRunTraceSegment;
    hasPriorSegments?: boolean;
  }
  | {
    kind: "root_interim";
    id: "root-interim";
    at: number;
    orderGroup: number;
    seq: number;
    runSegment?: MatterRunTraceSegment;
    hasPriorSegments?: boolean;
  }
  | {
    kind: "run_segment";
    id: string;
    at: number;
    orderGroup: number;
    seq: number;
    ownerEntryId: string;
    taskId: string;
    runId: string;
    agentId?: string;
    runSummary: MatterRunSummary;
    segment: MatterRunTraceSegment;
  };

export interface PlannedSubtaskTraceGroup {
  fallback: boolean;
  children: Array<{ entry: Extract<MatterThreadEntry, { kind: "timeline" }>; entryIndex: number }>;
}

export interface MatterThreadModel {
  entries: MatterThreadEntry[];
  rootReportAt: number;
  hasRootReport: boolean;
  hasCollabBeforeRoot: boolean;
  hasFollowupAfterRoot: boolean;
  prevBeforeRootIsCollab: boolean;
  followupArtifactIds: Set<string>;
  plannedSubtasksByEntryId: ReadonlyMap<string, PlannedSubtaskTraceGroup>;
  foldedPlannedSubtaskEntryIds: ReadonlySet<string>;
}

function isInTurnInterveningEntry(entry: MatterThreadEntry, rootTaskId: string): boolean {
  if (entry.kind !== "timeline") return false;
  if (entry.item.kind === "followup") return false;
  if (isActiveSubtaskOrReviewItem(entry.item)) return false;
  if (isFollowupTriggerInstructionItem(entry.item)) return false;
  if (isBossInstructionItem(entry.item) && Boolean(entry.item.metadata?.reviewTaskId)) return false;
  if (isQuietInTurnSystemTimelineItem(entry.item, rootTaskId)) return false;
  return true;
}

function hasVisibleSegmentSteps(
  tools: readonly ToolExecution[],
  thinking: readonly ThinkingStep[],
  mediaTools: readonly ToolExecution[] = [],
): boolean {
  return tools.some((t) => t.name !== INTERNAL_OVERVIEW_TOOL)
    || mediaTools.length > 0
    || thinking.some((s) => Boolean(s.detail?.trim()));
}

function groupPlannedSubtaskTraceEntries(
  entries: readonly MatterThreadEntry[],
  rootTaskId: string,
  runsByTask: Readonly<Record<string, MatterRunSummary>>,
): Pick<MatterThreadModel, "plannedSubtasksByEntryId" | "foldedPlannedSubtaskEntryIds"> {
  const dispatches = new Map<string, MatterTimelineItem>();
  const ownerTurns = new Map<string, MatterThreadEntry>();
  const segmentsByOwner = new Map<string, Extract<MatterThreadEntry, { kind: "run_segment" }>[]>();
  for (const entry of entries) {
    if (entry.kind === "run_segment") {
      const segments = segmentsByOwner.get(entry.taskId) ?? [];
      segments.push(entry);
      segmentsByOwner.set(entry.taskId, segments);
    } else if (entry.kind !== "timeline") {
      if (runsByTask[rootTaskId]) ownerTurns.set(rootTaskId, entry);
    } else if (entry.item.taskId) {
      if (entry.item.kind === "followup" && runsByTask[entry.item.taskId]) {
        ownerTurns.set(entry.item.taskId, entry);
      }
      if (isPlannedSubtaskDispatch(entry.item)) dispatches.set(entry.item.taskId, entry.item);
    }
  }

  const plannedSubtasksByEntryId = new Map<string, PlannedSubtaskTraceGroup>();
  const foldedPlannedSubtaskEntryIds = new Set<string>();
  const fallbackBySource = new Map<string, string>();
  let legacyFallback: { entryId: string; fromAgentId?: string; at: number } | undefined;
  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.kind !== "timeline" || entry.item.kind !== "subtask_event" || !entry.item.taskId) continue;
    const item = entry.item;
    const dispatch = dispatches.get(entry.item.taskId);
    if (!dispatch && item.metadata?.plannedSubtask !== true) continue;

    const explicitSource = item.metadata?.plannedSourceTaskId ?? dispatch?.metadata?.sourceTaskId;
    const dispatchAt = dispatch?.at ?? (typeof item.metadata?.createdAt === "number" ? item.metadata.createdAt : undefined);
    let sourceTaskId = typeof explicitSource === "string" ? explicitSource : undefined;
    // Historical dispatches did not store a source. Match only a uniquely overlapping
    // run by the sending partner so an unrelated turn never absorbs the children.
    if (!sourceTaskId && dispatch?.fromAgentId && dispatchAt !== undefined) {
      const possibleSources = [...ownerTurns.keys()].filter((id) => {
        const run = runsByTask[id]!;
        return run.agentId === dispatch.fromAgentId && run.startedAt <= dispatchAt
          && dispatchAt <= (run.finishedAt ?? run.updatedAt);
      });
      if (possibleSources.length === 1) sourceTaskId = possibleSources[0];
    }

    const ownerEntry = sourceTaskId ? ownerTurns.get(sourceTaskId) : undefined;
    const segment = sourceTaskId && dispatchAt !== undefined
      ? segmentsByOwner.get(sourceTaskId)?.find(({ segment }) =>
          dispatchAt > (segment.window?.afterAt ?? -Infinity) && dispatchAt <= (segment.window?.untilAt ?? -Infinity))
      : undefined;
    let ownerEntryId = segment?.id ?? ownerEntry?.id;
    const fallback = !ownerEntryId;
    if (!ownerEntryId) {
      if (sourceTaskId) {
        ownerEntryId = fallbackBySource.get(sourceTaskId) ?? entry.id;
        fallbackBySource.set(sourceTaskId, ownerEntryId);
      } else {
        const at = dispatchAt ?? entry.at;
        const fromAgentId = dispatch?.fromAgentId ?? item.fromAgentId;
        const previous = legacyFallback;
        ownerEntryId = previous && previous.fromAgentId === fromAgentId && Math.abs(at - previous.at) <= 1_000
          ? previous.entryId : entry.id;
        legacyFallback = { entryId: ownerEntryId, fromAgentId, at };
      }
    }

    const group = plannedSubtasksByEntryId.get(ownerEntryId) ?? { fallback, children: [] };
    group.children.push({ entry, entryIndex });
    plannedSubtasksByEntryId.set(ownerEntryId, group);
    if (ownerEntryId !== entry.id) foldedPlannedSubtaskEntryIds.add(entry.id);
  }
  return { plannedSubtasksByEntryId, foldedPlannedSubtaskEntryIds };
}

/**
 * Build a single chronologically ordered thread after the initial user prompt:
 * - Earlier collaboration events (subtasks, handoffs, reviews, decisions)
 * - The root task's own delivery/terminal/interim turn anchored to its own run time
 * - Boss follow-up messages and their corresponding follow-up assistant turns
 * - Chronological execution trace segments whenever collaboration, review, or live steer
 *   events occur mid-turn so handoff/review cards render in the middle between pre-handoff
 *   and post-handoff work rather than piling at the top or bottom.
 */
export function buildMatterThreadModel(params: {
  matter: MatterSummary;
  timeline: MatterTimelineItem[];
  rootRunSummary?: MatterRunSummary;
  runsByTask?: Record<string, MatterRunSummary>;
  includeRoot?: boolean;
}): MatterThreadModel {
  const { matter, timeline, rootRunSummary, runsByTask, includeRoot = true } = params;
  const resolvedRunsByTask: Record<string, MatterRunSummary> = { ...(runsByTask ?? {}) };
  if (rootRunSummary && !resolvedRunsByTask[matter.task.id]) {
    resolvedRunsByTask[matter.task.id] = rootRunSummary;
  }
  const effectiveRootRun = resolvedRunsByTask[matter.task.id];

  const filteredTimeline = timeline.filter((ev) => !isInitialMatterDispatchEvent(ev, matter.task.id));
  const activeSubtaskIds = new Set<string>();
  const plannedSubtaskIds = new Set<string>();
  for (const ev of filteredTimeline) {
    if (!ev.taskId) continue;
    if (isActiveSubtaskOrReviewItem(ev)) activeSubtaskIds.add(ev.taskId);
    if (isPlannedSubtaskDispatch(ev) || (ev.kind === "subtask_event" && ev.metadata?.plannedSubtask === true)) {
      plannedSubtaskIds.add(ev.taskId);
    }
  }
  const isPlannedSubtaskTurn = (ev: MatterTimelineItem) =>
    ev.kind === "subtask_event" && Boolean(ev.taskId && plannedSubtaskIds.has(ev.taskId));
  const activeRelayMailIds = new Set<string>();
  for (const ev of filteredTimeline) {
    if (ev.kind !== "mail" || ev.metadata?.matterRelay !== true) continue;
    const wokenId = typeof ev.metadata?.wokenTaskId === "string" && ev.metadata.wokenTaskId
      ? ev.metadata.wokenTaskId
      : (typeof ev.metadata?.reviewTaskId === "string" && ev.metadata.reviewTaskId
        ? ev.metadata.reviewTaskId
        : undefined);
    if (wokenId && activeSubtaskIds.has(wokenId)) {
      activeRelayMailIds.add(ev.id);
    }
  }
  const followupArtifactIds = new Set<string>();
  const baseEntries: MatterThreadEntry[] = [];
  let seq = 0;

  let lastNonFollowupAt = matter.task.createdAt;
  for (const ev of filteredTimeline) {
    const isBoss = isBossInstructionItem(ev);
    const isFollowupTrigger = isFollowupTriggerInstructionItem(ev);
    const isFollowup = ev.kind === "followup";
    if (isFollowup && ev.artifactIds) {
      for (const artId of ev.artifactIds) followupArtifactIds.add(artId);
    }
    if (
      !isFollowupTrigger
      && !isFollowup
      && !isActiveSubtaskOrReviewItem(ev)
      && !isPlannedSubtaskDispatch(ev)
      && !isPlannedSubtaskTurn(ev)
      && !activeRelayMailIds.has(ev.id)
    ) {
      lastNonFollowupAt = Math.max(lastNonFollowupAt, ev.at);
    }
    baseEntries.push({
      kind: "timeline",
      id: ev.id,
      at: ev.at,
      orderGroup: isFollowup ? 3 : isBoss ? 2 : 0,
      seq: seq++,
      item: ev,
    });
  }

  const hasRootReport = Boolean(matter.task.result?.text?.trim());
  const rootStatus = matter.task.status;
  const isRootActive = rootStatus === "queued" || rootStatus === "running";
  const isRootTerminalWithoutReport = !hasRootReport
    && (rootStatus === "failed" || rootStatus === "stopped" || rootStatus === "interrupted");
  const hasRunningFollowup = filteredTimeline.some(
    (ev) => ev.kind === "followup" && ev.subKind === "followup_running",
  );
  const hasActiveFollowup = filteredTimeline.some(isActiveFollowupItem);
  const hasActiveSubtaskOrReview = filteredTimeline.some(isActiveSubtaskOrReviewItem);
  const showInterimRootTurn = !hasRootReport
    && !isRootTerminalWithoutReport
    && !hasRunningFollowup
    && (
      isRootActive
      || (!hasActiveFollowup && !hasActiveSubtaskOrReview && (isActiveMatterPhase(matter.matterPhase) || filteredTimeline.length === 0))
    );

  // Anchor the root task's report to when the root run itself finished, never to a later follow-up's updatedAt.
  const rootReportAt = (effectiveRootRun && effectiveRootRun.status !== "running" ? effectiveRootRun.updatedAt : undefined)
    ?? matter.task.finishedAt
    ?? effectiveRootRun?.updatedAt
    ?? matter.task.updatedAt;

  if (includeRoot && hasRootReport) {
    baseEntries.push({
      kind: "root_report",
      id: "root-report",
      at: rootReportAt,
      orderGroup: 1,
      seq: seq++,
    });
  } else if (includeRoot && isRootTerminalWithoutReport) {
    baseEntries.push({
      kind: "root_terminal",
      id: "root-terminal",
      at: rootReportAt,
      orderGroup: 1,
      seq: seq++,
    });
  } else if (includeRoot && showInterimRootTurn) {
    const firstFollowupInstructionAt = filteredTimeline.find(isFollowupTriggerInstructionItem)?.at;
    let interimAt = Math.max(
      lastNonFollowupAt,
      effectiveRootRun?.updatedAt ?? matter.task.updatedAt,
    );
    if (
      firstFollowupInstructionAt !== undefined
      && matter.task.createdAt <= firstFollowupInstructionAt
    ) {
      interimAt = Math.max(
        matter.task.createdAt,
        Math.min(interimAt, firstFollowupInstructionAt - 1),
      );
    }
    baseEntries.push({
      kind: "root_interim",
      id: "root-interim",
      at: interimAt,
      orderGroup: 4,
      seq: seq++,
    });
  }

  baseEntries.sort((a, b) => (a.at - b.at) || (a.orderGroup - b.orderGroup) || (a.seq - b.seq));

  // Interleave pre-handoff / mid-turn execution trace segments before intervening collaboration,
  // review, decision, or live-steer entries that occurred while a lead turn was executing.
  const insertionsBefore = new Map<number, MatterThreadEntry[]>();
  let lastLeadTurnIndex = -1;

  for (let idx = 0; idx < baseEntries.length; idx += 1) {
    const entry = baseEntries[idx]!;
    const isRootTurn = entry.kind === "root_report"
      || entry.kind === "root_terminal"
      || entry.kind === "root_interim";
    const isFollowupTurn = entry.kind === "timeline" && entry.item.kind === "followup" && Boolean(entry.item.taskId);
    if (!isRootTurn && !isFollowupTurn) continue;

    const prevLeadIndex = lastLeadTurnIndex;
    lastLeadTurnIndex = idx;

    const taskId = isRootTurn ? matter.task.id : entry.item.taskId!;
    const runSummary = resolvedRunsByTask[taskId];
    if (!runSummary) continue;
    const agentId = isRootTurn
      ? resolveMatterRootTurnAgentId(matter, runSummary)
      : (runSummary.agentId ?? entry.item.fromAgentId ?? matter.ownerAgentId);

    const runTools = runSummary.tools ?? [];
    const runMediaTools = runTools.length === 0 ? (runSummary.mediaTools ?? []) : [];
    const runThinking = runSummary.thinking ?? [];
    const isPagedSummary = runSummary.traceCount !== undefined && runTools.length === 0 && runThinking.length === 0;
    const runTraceStepTimes = isPagedSummary ? (runSummary.traceStepTimes ?? []) : [];
    if (
      runTools.length === 0
      && runMediaTools.length === 0
      && runThinking.length === 0
      && runTraceStepTimes.length === 0
    ) continue;

    const windowStart = runSummary.startedAt;
    const windowEnd = runSummary.status === "running"
      ? Math.max(runSummary.updatedAt, entry.at)
      : (runSummary.finishedAt ?? runSummary.updatedAt);

    const splitIndices: number[] = [];
    for (let j = prevLeadIndex + 1; j < idx; j += 1) {
      const candidate = baseEntries[j]!;
      if (!isInTurnInterveningEntry(candidate, matter.task.id)) continue;
      if (candidate.kind === "timeline" && isPlannedSubtaskTurn(candidate.item)) continue;
      if (candidate.at >= windowStart && candidate.at <= windowEnd) {
        splitIndices.push(j);
      }
    }
    if (splitIndices.length === 0) continue;

    const boundaries = splitIndices.map((j) => baseEntries[j]!.at);
    const tailBucketIdx = boundaries.length;
    const bucketTools: ToolExecution[][] = Array.from({ length: tailBucketIdx + 1 }, () => []);
    const bucketMediaTools: ToolExecution[][] = Array.from({ length: tailBucketIdx + 1 }, () => []);
    const bucketThinking: ThinkingStep[][] = Array.from({ length: tailBucketIdx + 1 }, () => []);
    const bucketStepTimes: number[][] = Array.from({ length: tailBucketIdx + 1 }, () => []);

    const findBucket = (stepAt: number | undefined, isRunningStep: boolean): number => {
      if (isRunningStep || stepAt === undefined) return tailBucketIdx;
      for (let b = 0; b < boundaries.length; b += 1) {
        if (stepAt <= boundaries[b]!) return b;
      }
      return tailBucketIdx;
    };

    for (const tool of runTools) {
      const b = findBucket(tool.startedAt ?? tool.finishedAt, tool.status === "running");
      bucketTools[b]!.push(tool);
    }
    for (const mediaTool of runMediaTools) {
      const b = findBucket(mediaTool.startedAt ?? mediaTool.finishedAt, mediaTool.status === "running");
      bucketMediaTools[b]!.push(mediaTool);
    }
    for (const thought of runThinking) {
      const isRunningThought = runSummary.status === "running" && thought.finishedAt === undefined;
      const b = findBucket(thought.startedAt, isRunningThought);
      bucketThinking[b]!.push(thought);
    }
    for (const ts of runTraceStepTimes) {
      const b = findBucket(ts, false);
      bucketStepTimes[b]!.push(ts);
    }

    const hasExactPagedStepTimes = isPagedSummary && runSummary.traceStepTimes !== undefined;
    let emittedAnyPriorSegment = false;
    let priorAllocatedTraceCount = 0;
    for (let b = 0; b < boundaries.length; b += 1) {
      const segTools = bucketTools[b]!;
      const segMediaTools = bucketMediaTools[b]!;
      const segThinking = bucketThinking[b]!.filter((s) => Boolean(s.detail?.trim()));
      const segStepTimes = bucketStepTimes[b]!;
      const segTraceCount = isPagedSummary
        ? Math.max(segStepTimes.length, segMediaTools.length)
        : undefined;
      if (!hasVisibleSegmentSteps(segTools, segThinking, segMediaTools) && !(segTraceCount && segTraceCount > 0)) continue;
      emittedAnyPriorSegment = true;
      if (segTraceCount !== undefined) priorAllocatedTraceCount += segTraceCount;
      const segStarts = [
        ...segTools.map((t) => t.startedAt ?? t.finishedAt).filter((v): v is number => v !== undefined),
        ...segMediaTools.map((t) => t.startedAt ?? t.finishedAt).filter((v): v is number => v !== undefined),
        ...segThinking.map((s) => s.startedAt),
        ...segStepTimes,
      ];
      const segEnds = [
        ...segTools.map((t) => t.finishedAt ?? t.startedAt).filter((v): v is number => v !== undefined),
        ...segMediaTools.map((t) => t.finishedAt ?? t.startedAt).filter((v): v is number => v !== undefined),
        ...segThinking.map((s) => s.finishedAt ?? s.startedAt),
        ...segStepTimes,
      ];
      const targetIndex = splitIndices[b]!;
      const targetEntry = baseEntries[targetIndex]!;
      const list = insertionsBefore.get(targetIndex) ?? [];
      list.push({
        kind: "run_segment",
        id: `run-seg:${runSummary.runId}:before:${targetEntry.id}`,
        at: boundaries[b]!,
        orderGroup: -1,
        seq: seq++,
        ownerEntryId: entry.id,
        taskId,
        runId: runSummary.runId,
        agentId: runSummary.agentId ?? agentId,
        runSummary,
        segment: {
          tools: segTools,
          ...(segMediaTools.length ? { mediaTools: segMediaTools } : {}),
          thinking: segThinking,
          ...(segTraceCount !== undefined ? { traceCount: segTraceCount } : {}),
          startedAt: segStarts.length ? Math.min(...segStarts) : windowStart,
          endedAt: segEnds.length ? Math.max(...segEnds) : boundaries[b]!,
          hasRunningStep: false,
          window: {
            ...(b > 0 ? { afterAt: boundaries[b - 1]! } : {}),
            untilAt: boundaries[b]!,
            isTail: false,
          },
        },
      });
      insertionsBefore.set(targetIndex, list);
    }

    if (emittedAnyPriorSegment) {
      const tailTools = bucketTools[tailBucketIdx]!;
      const tailMediaTools = bucketMediaTools[tailBucketIdx]!;
      const tailThinking = bucketThinking[tailBucketIdx]!;
      const tailStepTimes = bucketStepTimes[tailBucketIdx]!;
      const tailTraceCount = isPagedSummary
        ? (hasExactPagedStepTimes
            ? Math.max(
                tailStepTimes.length,
                tailMediaTools.length,
                Math.max(0, (runSummary.traceCount ?? 0) - priorAllocatedTraceCount),
              )
            : runSummary.traceCount)
        : undefined;
      const tailStarts = [
        ...tailTools.map((t) => t.startedAt ?? t.finishedAt).filter((v): v is number => v !== undefined),
        ...tailMediaTools.map((t) => t.startedAt ?? t.finishedAt).filter((v): v is number => v !== undefined),
        ...tailThinking.map((s) => s.startedAt),
        ...tailStepTimes,
      ];
      const tailEnds = [
        ...tailTools.map((t) => t.finishedAt ?? t.startedAt).filter((v): v is number => v !== undefined),
        ...tailMediaTools.map((t) => t.finishedAt ?? t.startedAt).filter((v): v is number => v !== undefined),
        ...tailThinking.map((s) => s.finishedAt ?? s.startedAt),
        ...tailStepTimes,
      ];
      entry.runSegment = {
        tools: tailTools,
        ...(tailMediaTools.length ? { mediaTools: tailMediaTools } : {}),
        thinking: tailThinking,
        ...(tailTraceCount !== undefined ? { traceCount: tailTraceCount } : {}),
        startedAt: tailStarts.length ? Math.min(...tailStarts) : boundaries[boundaries.length - 1]!,
        endedAt: tailEnds.length ? Math.max(...tailEnds) : runSummary.updatedAt,
        hasRunningStep: tailTools.some((t) => t.status === "running") || tailMediaTools.some((t) => t.status === "running"),
        ...((!isPagedSummary || hasExactPagedStepTimes)
          ? {
              window: {
                afterAt: boundaries[boundaries.length - 1]!,
                isTail: true,
              },
            }
          : {}),
      };
      entry.hasPriorSegments = true;
    }
  }

  const entries: MatterThreadEntry[] = [];
  for (let idx = 0; idx < baseEntries.length; idx += 1) {
    const before = insertionsBefore.get(idx);
    if (before) entries.push(...before);
    entries.push(baseEntries[idx]!);
  }

  const rootIndex = entries.findIndex((e) => e.kind === "root_report" || e.kind === "root_terminal");
  const isCollabEntry = (e: MatterThreadEntry) => (
    e.kind === "timeline"
    && e.item.kind !== "followup"
    && !isBossInstructionItem(e.item)
    && !isQuietInTurnSystemTimelineItem(e.item, matter.task.id)
  );
  const isFollowupOrBossEntry = (e: MatterThreadEntry) => (
    e.kind === "timeline" && (e.item.kind === "followup" || isBossInstructionItem(e.item))
  );

  const hasCollabBeforeRoot = rootIndex > 0 && entries.slice(0, rootIndex).some(isCollabEntry);
  const hasFollowupAfterRoot = rootIndex >= 0 && entries.slice(rootIndex + 1).some(isFollowupOrBossEntry);
  const prevBeforeRootIsCollab = rootIndex > 0 && isCollabEntry(entries[rootIndex - 1]!);

  return {
    entries,
    rootReportAt,
    hasRootReport,
    hasCollabBeforeRoot,
    hasFollowupAfterRoot,
    prevBeforeRootIsCollab,
    followupArtifactIds,
    ...groupPlannedSubtaskTraceEntries(entries, matter.task.id, resolvedRunsByTask),
  };
}
