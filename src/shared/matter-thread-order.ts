import type {
  MatterPhase, MatterRunSummary, MatterSummary, MatterTimelineItem,
} from "../../packages/agent/protocol.ts";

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

export function isActiveFollowupItem(ev: MatterTimelineItem): boolean {
  return ev.kind === "followup" && (ev.subKind === "followup_queued" || ev.subKind === "followup_running");
}

export type MatterThreadEntry =
  | { kind: "timeline"; id: string; at: number; orderGroup: number; seq: number; item: MatterTimelineItem }
  | { kind: "root_report"; id: "root-report"; at: number; orderGroup: number; seq: number }
  | { kind: "root_terminal"; id: "root-terminal"; at: number; orderGroup: number; seq: number }
  | { kind: "root_interim"; id: "root-interim"; at: number; orderGroup: number; seq: number };

export interface MatterThreadModel {
  entries: MatterThreadEntry[];
  rootReportAt: number;
  hasRootReport: boolean;
  hasCollabBeforeRoot: boolean;
  hasFollowupAfterRoot: boolean;
  prevBeforeRootIsCollab: boolean;
  followupArtifactIds: Set<string>;
}

/**
 * Build a single chronologically ordered thread after the initial user prompt:
 * - Earlier collaboration events (subtasks, handoffs, reviews, decisions)
 * - The root task's own delivery/terminal/interim turn anchored to its own run time
 * - Boss follow-up messages and their corresponding follow-up assistant turns
 *
 * This guarantees follow-up messages sent after task completion always appear
 * below the prior agent output rather than above a bottom-pinned final report.
 */
export function buildMatterThreadModel(params: {
  matter: MatterSummary;
  timeline: MatterTimelineItem[];
  rootRunSummary?: MatterRunSummary;
}): MatterThreadModel {
  const { matter, timeline, rootRunSummary } = params;
  const filteredTimeline = timeline.filter((ev) => !isInitialMatterDispatchEvent(ev, matter.task.id));
  const followupArtifactIds = new Set<string>();
  const entries: MatterThreadEntry[] = [];
  let seq = 0;

  let lastNonFollowupAt = matter.task.createdAt;
  for (const ev of filteredTimeline) {
    const isBoss = isBossInstructionItem(ev);
    const isFollowup = ev.kind === "followup";
    if (isFollowup && ev.artifactIds) {
      for (const artId of ev.artifactIds) followupArtifactIds.add(artId);
    }
    if (!isBoss && !isFollowup) {
      lastNonFollowupAt = Math.max(lastNonFollowupAt, ev.at);
    }
    entries.push({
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
  const hasActiveFollowup = filteredTimeline.some(isActiveFollowupItem);
  const showInterimRootTurn = !hasRootReport
    && !isRootTerminalWithoutReport
    && !hasActiveFollowup
    && (isRootActive || isActiveMatterPhase(matter.matterPhase) || filteredTimeline.length === 0);

  // Anchor the root task's report to when the root run itself finished, never to a later follow-up's updatedAt.
  const rootReportAt = (rootRunSummary && rootRunSummary.status !== "running" ? rootRunSummary.updatedAt : undefined)
    ?? matter.task.finishedAt
    ?? rootRunSummary?.updatedAt
    ?? matter.task.updatedAt;

  if (hasRootReport) {
    entries.push({
      kind: "root_report",
      id: "root-report",
      at: rootReportAt,
      orderGroup: 1,
      seq: seq++,
    });
  } else if (isRootTerminalWithoutReport) {
    entries.push({
      kind: "root_terminal",
      id: "root-terminal",
      at: rootReportAt,
      orderGroup: 1,
      seq: seq++,
    });
  } else if (showInterimRootTurn) {
    const firstFollowupInstructionAt = filteredTimeline.find(
      (ev) => isBossInstructionItem(ev) && !ev.metadata?.approvalId,
    )?.at;
    let interimAt = Math.max(
      lastNonFollowupAt,
      rootRunSummary?.updatedAt ?? matter.task.updatedAt,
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
    entries.push({
      kind: "root_interim",
      id: "root-interim",
      at: interimAt,
      orderGroup: 4,
      seq: seq++,
    });
  }

  entries.sort((a, b) => (a.at - b.at) || (a.orderGroup - b.orderGroup) || (a.seq - b.seq));

  const rootIndex = entries.findIndex((e) => e.kind === "root_report" || e.kind === "root_terminal");
  const isCollabEntry = (e: MatterThreadEntry) => (
    e.kind === "timeline" && e.item.kind !== "followup" && !isBossInstructionItem(e.item)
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
  };
}
