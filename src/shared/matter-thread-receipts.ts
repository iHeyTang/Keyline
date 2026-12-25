import type {
  MatterRunSummary,
  MatterTimelineItem,
  StagedActionRecord,
  WikiRevisionRecord,
} from "../../packages/agent/protocol.ts";
import {
  classifyMatterTimelineItem,
  type MatterTimelinePresentationContext,
} from "./matter-thread-presentation.ts";

export interface MatterWikiReceiptFile {
  path: string;
  firstSeq: number;
  lastSeq: number;
  /** Exact sorted revision seqs in this receipt that touched this file (for disjoint diff segments). */
  seqs?: number[];
  added: number;
  removed: number;
  fileKind?: string;
}

export interface WikiDiffRevisionRange {
  fromRevision: number;
  toRevision: number;
  firstSeq: number;
  lastSeq: number;
}

/**
 * Splits a file's revision seqs into contiguous `[fromRevision, toRevision]` segments
 * so merged receipts with unrelated intervening revisions (e.g. v187 + v189 with foreign
 * v188 in between) never leak foreign edits into the diff modal.
 */
export function buildDiffRevisionRanges(
  seqs: readonly number[],
  fallbackFirstSeq?: number,
  fallbackLastSeq?: number,
): WikiDiffRevisionRange[] {
  const unique = [...new Set(seqs.filter((s) => Number.isInteger(s) && s > 0))].sort((a, b) => a - b);
  if (unique.length === 0) {
    if (fallbackLastSeq && fallbackLastSeq > 0) {
      const first = fallbackFirstSeq && fallbackFirstSeq > 0 ? Math.min(fallbackFirstSeq, fallbackLastSeq) : fallbackLastSeq;
      return [{ fromRevision: Math.max(0, first - 1), toRevision: fallbackLastSeq, firstSeq: first, lastSeq: fallbackLastSeq }];
    }
    return [];
  }
  const ranges: WikiDiffRevisionRange[] = [];
  let segStart = unique[0]!;
  let segEnd = unique[0]!;
  for (let i = 1; i < unique.length; i += 1) {
    const cur = unique[i]!;
    if (cur === segEnd + 1) {
      segEnd = cur;
    } else {
      ranges.push({ fromRevision: Math.max(0, segStart - 1), toRevision: segEnd, firstSeq: segStart, lastSeq: segEnd });
      segStart = cur;
      segEnd = cur;
    }
  }
  ranges.push({ fromRevision: Math.max(0, segStart - 1), toRevision: segEnd, firstSeq: segStart, lastSeq: segEnd });
  return ranges;
}

export interface PendingWikiRollbackConflict {
  projectId: string;
  matterId: string;
  receiptId: string;
  seqs: number[];
  conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
}

/** Stable identity key binding an undo preflight/confirmation strictly to one project + matter + receipt batch. */
export function buildWikiReceiptIdentityKey(input: {
  projectId: string;
  matterId: string;
  receiptId: string;
  seqs: readonly number[];
}): string {
  const normalizedSeqs = [...new Set(input.seqs.filter((s) => Number.isInteger(s) && s > 0))].sort((a, b) => a - b);
  return `${input.projectId}\u0000${input.matterId}\u0000${input.receiptId}\u0000${normalizedSeqs.join(",")}`;
}

/** Validates that a stored conflict confirmation still belongs to the currently active receipt identity. */
export function isMatchingPendingRollbackConflict(
  pending: PendingWikiRollbackConflict | null,
  current: { projectId: string; matterId: string; receiptId: string; seqs: readonly number[] },
): boolean {
  if (!pending) return false;
  return buildWikiReceiptIdentityKey(pending) === buildWikiReceiptIdentityKey(current);
}

export type MatterThreadReceipt =
  | {
    kind: "wiki_update";
    id: string;
    at: number;
    projectId: string;
    firstSeq: number;
    lastSeq: number;
    revisionCount: number;
    revisions: WikiRevisionRecord[];
    files: MatterWikiReceiptFile[];
    isLatestWikiGroup: boolean;
  }
  | {
    kind: "wiki_rollback";
    id: string;
    at: number;
    projectId: string;
    seq: number;
    revision: WikiRevisionRecord;
    paths: string[];
  }
  | {
    kind: "staged_action";
    id: string;
    at: number;
    action: StagedActionRecord;
  };

export type WikiUpdateReceipt = Extract<MatterThreadReceipt, { kind: "wiki_update" }>;
export type WikiRollbackReceipt = Extract<MatterThreadReceipt, { kind: "wiki_rollback" }>;

export interface MatterAsyncWikiStatus {
  projectId: string;
  curating: boolean;
  latestReceipt?: WikiUpdateReceipt | WikiRollbackReceipt;
  /** Number of non-rollback async wiki update batches since the last rollback. */
  asyncGroupCount: number;
  /** Total non-rollback wiki revisions (explicit + async) active since the last rollback. */
  matterRevisionCount: number;
  /** Highest revision seq among async/rollback receipts (0 when only curating). */
  latestAsyncSeq: number;
}

export interface MatterWikiPresentationModel {
  /** Explicit partner writes (`actorType === "agent"`) attached to their owning turn entry ID. */
  inlineByEntryId: Map<string, WikiUpdateReceipt[]>;
  /** Background/async wiki status surfaced above the composer & on the right sidebar Wiki tab. */
  asyncStatus: MatterAsyncWikiStatus | null;
  /** Non-wiki executed staged actions that remain interleaved in the conversation stream. */
  streamReceipts: MatterThreadReceipt[];
  /** Active (non-rolled-back) wiki revision count for this matter. */
  matterUpdateCount: number;
  /** Highest active non-rollback seq in this matter (0 if none or fully rolled back). */
  latestMatterSeq: number;
}

export interface MatterWikiSidebarSummary {
  matterUpdateCount: number;
  latestAsyncSeq: number;
  hasUnreadAsyncUpdate: boolean;
}

export type InterleavedThreadItem<T> =
  | { kind: "entry"; entry: T; entryIndex: number }
  | { kind: "receipt"; receipt: MatterThreadReceipt };

function aggregateWikiReceiptFiles(revisions: readonly WikiRevisionRecord[]): MatterWikiReceiptFile[] {
  const filesMap = new Map<string, MatterWikiReceiptFile>();
  for (const rev of revisions) {
    for (const ch of rev.changes) {
      const prev = filesMap.get(ch.relativePath);
      if (!prev) {
        filesMap.set(ch.relativePath, {
          path: ch.relativePath,
          firstSeq: rev.seq,
          lastSeq: rev.seq,
          seqs: [rev.seq],
          added: ch.linesAdded,
          removed: ch.linesRemoved,
          fileKind: ch.fileKind,
        });
      } else {
        prev.firstSeq = Math.min(prev.firstSeq, rev.seq);
        prev.lastSeq = Math.max(prev.lastSeq, rev.seq);
        if (prev.seqs && !prev.seqs.includes(rev.seq)) {
          prev.seqs.push(rev.seq);
          prev.seqs.sort((a, b) => a - b);
        }
        prev.added += ch.linesAdded;
        prev.removed += ch.linesRemoved;
      }
    }
  }
  return [...filesMap.values()].sort((a, b) => b.lastSeq - a.lastSeq || a.path.localeCompare(b.path));
}

function buildWikiUpdateReceiptFromGroup(
  group: readonly WikiRevisionRecord[],
  projectId: string | undefined,
  latestSeqByPath: ReadonlyMap<string, number> | number,
  idPrefix = "receipt:wiki",
): WikiUpdateReceipt | null {
  if (group.length === 0) return null;
  const sorted = [...group].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
  const firstRev = sorted[0]!;
  const lastRev = sorted[sorted.length - 1]!;
  const effectiveProjectId = projectId || lastRev.projectId;
  const files = aggregateWikiReceiptFiles(sorted);
  if (files.length === 0 || !effectiveProjectId) return null;
  // A receipt's scoped "撤销" button is enabled only when every file listed in this
  // receipt is still at the latest revision in the matter (neither superseded by a
  // later edit nor already reverted by a later rollback of that file).
  const isRevertable = typeof latestSeqByPath === "number"
    ? (latestSeqByPath > 0 && lastRev.seq === latestSeqByPath)
    : files.every((f) => {
        const latest = latestSeqByPath.get(f.path) ?? 0;
        return latest > 0 && f.lastSeq === latest;
      });
  return {
    kind: "wiki_update",
    id: `${idPrefix}:${firstRev.seq}-${lastRev.seq}`,
    at: lastRev.createdAt,
    projectId: effectiveProjectId,
    firstSeq: firstRev.seq,
    lastSeq: lastRev.seq,
    revisionCount: sorted.length,
    revisions: sorted,
    files,
    isLatestWikiGroup: isRevertable,
  };
}

/**
 * Merges multiple turn-inline wiki update receipts (for example, across rounds of a
 * collapsed autonomous work chain) into a single deduplicated summary receipt.
 */
export function mergeWikiUpdateReceipts(
  receipts: readonly WikiUpdateReceipt[],
): WikiUpdateReceipt | null {
  if (receipts.length === 0) return null;
  if (receipts.length === 1) return receipts[0]!;
  const revByKey = new Map<string, WikiRevisionRecord>();
  let projectId = "";
  const allRevertable = receipts.every((r) => r.isLatestWikiGroup);
  for (const r of receipts) {
    if (!projectId && r.projectId) projectId = r.projectId;
    for (const rev of r.revisions) {
      revByKey.set(`${rev.seq}:${rev.id}`, rev);
    }
  }
  const mergedRevs = [...revByKey.values()].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
  if (mergedRevs.length === 0) return null;
  const latestSeqByPath = new Map<string, number>();
  for (const rev of mergedRevs) {
    for (const ch of rev.changes) {
      latestSeqByPath.set(ch.relativePath, Math.max(latestSeqByPath.get(ch.relativePath) ?? 0, rev.seq));
    }
  }
  const built = buildWikiUpdateReceiptFromGroup(
    mergedRevs,
    projectId || undefined,
    allRevertable ? latestSeqByPath : 0,
    "receipt:wiki-merged",
  );
  return built;
}

function isRevisionActiveAfterPathRollbacks(
  rev: WikiRevisionRecord,
  latestRollbackSeqByPath: ReadonlyMap<string, number>,
): boolean {
  if (rev.actorType === "rollback" || rev.changes.length === 0) return false;
  return rev.changes.some((ch) => rev.seq > (latestRollbackSeqByPath.get(ch.relativePath) ?? 0));
}

/**
 * Lightweight summary for the right-sidebar Wiki tab badge and unread status dot.
 * Accepts either a precomputed `MatterWikiPresentationModel` (preferred single source of truth)
 * or raw revisions as a fallback before thread layout.
 */
export function summarizeMatterWikiSidebarBadge(input: {
  revisions: readonly WikiRevisionRecord[];
  presentation?: MatterWikiPresentationModel | null;
  dismissedAsyncSeq?: number;
}): MatterWikiSidebarSummary {
  const { revisions, presentation, dismissedAsyncSeq = 0 } = input;
  if (presentation) {
    const latestReceipt = presentation.asyncStatus?.latestReceipt;
    const latestAsyncSeq = presentation.asyncStatus?.latestAsyncSeq ?? 0;
    const hasUnreadAsyncUpdate = Boolean(
      latestReceipt
      && latestReceipt.kind === "wiki_update"
      && latestAsyncSeq > dismissedAsyncSeq,
    );
    return {
      matterUpdateCount: presentation.matterUpdateCount,
      latestAsyncSeq,
      hasUnreadAsyncUpdate,
    };
  }
  if (revisions.length === 0) {
    return { matterUpdateCount: 0, latestAsyncSeq: 0, hasUnreadAsyncUpdate: false };
  }
  const latestRollbackSeqByPath = new Map<string, number>();
  for (const rev of revisions) {
    if (rev.actorType === "rollback") {
      for (const ch of rev.changes) {
        latestRollbackSeqByPath.set(
          ch.relativePath,
          Math.max(latestRollbackSeqByPath.get(ch.relativePath) ?? 0, rev.seq),
        );
      }
    }
  }
  let matterUpdateCount = 0;
  let latestAsyncUpdateSeq = 0;
  let latestAsyncAnySeq = 0;
  for (const rev of revisions) {
    const isAsyncCandidate = rev.actorType !== "agent" || (!rev.runId && !rev.taskId);
    if (isAsyncCandidate) {
      latestAsyncAnySeq = Math.max(latestAsyncAnySeq, rev.seq);
    }
    if (!isRevisionActiveAfterPathRollbacks(rev, latestRollbackSeqByPath)) continue;
    matterUpdateCount += 1;
    if (isAsyncCandidate) {
      latestAsyncUpdateSeq = Math.max(latestAsyncUpdateSeq, rev.seq);
    }
  }
  return {
    matterUpdateCount,
    latestAsyncSeq: latestAsyncAnySeq,
    hasUnreadAsyncUpdate: latestAsyncUpdateSeq > 0 && latestAsyncUpdateSeq > dismissedAsyncSeq,
  };
}

/**
 * Dual-track Project Library presentation model (Scheme A):
 * - Track 1 (Turn-inline explicit writes): Partner-authored `actorType === "agent"`
 *   revisions are matched by `runId` / `taskId` to their owning turn entry so they
 *   render as quiet borderless strips inside that turn/autonomous step — never
 *   breaking vertical autonomous chains or jumping ahead of a streaming turn.
 * - Track 2 (Task-level async status dock): Background auto-curation (`curator`),
 *   approved staged proposals (`user`), rollbacks (`rollback`), and unattributed
 *   mutations stay out of the conversation stream and surface in the lightweight
 *   composer status dock + right sidebar Wiki tab.
 * - Non-wiki executed `staged_action` receipts remain in `streamReceipts`.
 */
export function partitionMatterWikiReceipts(input: {
  projectId?: string;
  revisions: readonly WikiRevisionRecord[];
  executedActions: readonly StagedActionRecord[];
  entries: readonly ({
    id: string;
    kind: string;
    at?: number;
    item?: MatterTimelineItem;
  })[];
  rootTaskId: string;
  rootRunId?: string;
  runsByTask: Record<string, MatterRunSummary>;
  presentationCtx?: MatterTimelinePresentationContext;
  wikiCurating?: boolean;
  hasUnloadedHistory?: boolean;
  /** Optional pagination gap window `[since, until)` for jumps into older history. */
  gap?: { since: number; until: number } | null;
  actionWindowPredicate?: (at: number) => boolean;
  asyncGroupWindowMs?: number;
}): MatterWikiPresentationModel {
  const {
    projectId,
    revisions,
    executedActions,
    entries,
    rootTaskId,
    rootRunId,
    runsByTask,
    presentationCtx,
    wikiCurating = false,
    hasUnloadedHistory = false,
    gap = null,
    actionWindowPredicate,
    asyncGroupWindowMs = 120_000,
  } = input;

  const ownerEntryByRunId = new Map<string, string>();
  const ownerEntryByTaskId = new Map<string, string>();
  const resolvedRootRunId = runsByTask[rootTaskId]?.runId ?? rootRunId;
  const ctx: MatterTimelinePresentationContext = presentationCtx ?? { rootTaskId };

  // Pass 1: primary turn ownership (root turns, visible followup turns, visible subtask turns).
  // `run_segment` entries and timeline items rendered as `system_notice` / `hidden` / `user_bubble`
  // are skipped so explicit writes are never bound to a row that cannot render inline receipts.
  for (const entry of entries) {
    if (entry.kind === "root_report" || entry.kind === "root_terminal" || entry.kind === "root_interim") {
      if (resolvedRootRunId) ownerEntryByRunId.set(resolvedRootRunId, entry.id);
      if (rootRunId && rootRunId !== resolvedRootRunId) ownerEntryByRunId.set(rootRunId, entry.id);
      if (rootTaskId) ownerEntryByTaskId.set(rootTaskId, entry.id);
      continue;
    }
    if (entry.kind !== "timeline" || !entry.item) continue;
    const item = entry.item;
    const taskId = item.taskId;
    if (!taskId) continue;
    const presentation = classifyMatterTimelineItem(item, ctx);
    if (presentation.kind !== "followup" && presentation.kind !== "agent_message") {
      continue;
    }
    if (item.kind === "followup") {
      const runId = runsByTask[taskId]?.runId;
      if (runId) ownerEntryByRunId.set(runId, entry.id);
      ownerEntryByTaskId.set(taskId, entry.id);
      continue;
    }
    if (item.kind === "subtask_event" && taskId !== rootTaskId) {
      const runId = runsByTask[taskId]?.runId;
      if (runId && !ownerEntryByRunId.has(runId)) {
        ownerEntryByRunId.set(runId, entry.id);
      }
      if (!ownerEntryByTaskId.has(taskId)) {
        ownerEntryByTaskId.set(taskId, entry.id);
      }
    }
  }

  // Pass 2: secondary ownership for visible subtask agent_message entries.
  const secondaryOwnerByRunId = new Map<string, string>();
  const secondaryOwnerByTaskId = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind !== "timeline" || !entry.item) continue;
    const item = entry.item;
    const taskId = item.taskId;
    if (!taskId || taskId === rootTaskId || item.kind === "followup" || item.kind === "subtask_event") continue;
    const runId = runsByTask[taskId]?.runId;
    const needsRun = Boolean(runId && !ownerEntryByRunId.has(runId));
    const needsTask = !ownerEntryByTaskId.has(taskId);
    if (!needsRun && !needsTask) continue;
    const presentation = classifyMatterTimelineItem(item, ctx);
    if (presentation.kind === "agent_message") {
      if (runId && needsRun) secondaryOwnerByRunId.set(runId, entry.id);
      if (needsTask) secondaryOwnerByTaskId.set(taskId, entry.id);
    }
  }
  for (const [runId, entryId] of secondaryOwnerByRunId) {
    ownerEntryByRunId.set(runId, entryId);
  }
  for (const [taskId, entryId] of secondaryOwnerByTaskId) {
    ownerEntryByTaskId.set(taskId, entryId);
  }

  let earliestLoadedEntryAt = Infinity;
  for (const entry of entries) {
    if (typeof entry.at === "number" && Number.isFinite(entry.at) && entry.at > 0) {
      earliestLoadedEntryAt = Math.min(earliestLoadedEntryAt, entry.at);
    }
  }
  if (!Number.isFinite(earliestLoadedEntryAt)) earliestLoadedEntryAt = 0;

  const sortedRevs = [...revisions].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
  const latestSeqByPath = new Map<string, number>();
  const latestRollbackSeqByPath = new Map<string, number>();
  let latestActiveMatterSeq = 0;
  for (const rev of sortedRevs) {
    for (const ch of rev.changes) {
      latestSeqByPath.set(ch.relativePath, Math.max(latestSeqByPath.get(ch.relativePath) ?? 0, rev.seq));
      if (rev.actorType === "rollback") {
        latestRollbackSeqByPath.set(
          ch.relativePath,
          Math.max(latestRollbackSeqByPath.get(ch.relativePath) ?? 0, rev.seq),
        );
      }
    }
  }

  let matterUpdateCount = 0;
  for (const rev of sortedRevs) {
    if (isRevisionActiveAfterPathRollbacks(rev, latestRollbackSeqByPath)) {
      matterUpdateCount += 1;
      latestActiveMatterSeq = Math.max(latestActiveMatterSeq, rev.seq);
    }
  }

  const explicitRevsByEntryId = new Map<string, WikiRevisionRecord[]>();
  const asyncRevisions: WikiRevisionRecord[] = [];

  for (const rev of sortedRevs) {
    if (rev.actorType === "agent") {
      if (rev.changes.length === 0) continue;
      const runKey = rev.runId?.trim();
      const taskKey = rev.taskId?.trim();
      const ownerEntryId = (runKey ? ownerEntryByRunId.get(runKey) : undefined)
        ?? (taskKey ? ownerEntryByTaskId.get(taskKey) : undefined);
      if (ownerEntryId) {
        const list = explicitRevsByEntryId.get(ownerEntryId) ?? [];
        list.push(rev);
        explicitRevsByEntryId.set(ownerEntryId, list);
        continue;
      }
      // If older pages or a middle pagination gap are unloaded, keep turn-bound
      // agent writes from those unloaded slices out of the async dock until loaded.
      const inEarlierUnloadedSlice = hasUnloadedHistory && earliestLoadedEntryAt > 0 && rev.createdAt < earliestLoadedEntryAt;
      const inGapUnloadedSlice = Boolean(gap && rev.createdAt >= gap.since && rev.createdAt < gap.until);
      if ((runKey || taskKey) && (inEarlierUnloadedSlice || inGapUnloadedSlice)) {
        continue;
      }
      asyncRevisions.push(rev);
      continue;
    }
    asyncRevisions.push(rev);
  }

  const inlineByEntryId = new Map<string, WikiUpdateReceipt[]>();
  for (const [entryId, entryRevs] of explicitRevsByEntryId) {
    const receipt = buildWikiUpdateReceiptFromGroup(entryRevs, projectId, latestSeqByPath, "receipt:wiki-inline");
    if (receipt) {
      inlineByEntryId.set(entryId, [receipt]);
    }
  }

  // Build Track 2 async/rollback receipt groups
  const asyncReceipts: Array<WikiUpdateReceipt | WikiRollbackReceipt> = [];
  let currentAsyncGroup: WikiRevisionRecord[] = [];
  const flushAsyncGroup = () => {
    const built = buildWikiUpdateReceiptFromGroup(currentAsyncGroup, projectId, latestSeqByPath, "receipt:wiki-async");
    if (built) asyncReceipts.push(built);
    currentAsyncGroup = [];
  };

  for (const rev of asyncRevisions) {
    if (rev.actorType === "rollback") {
      flushAsyncGroup();
      const effectiveProjectId = projectId || rev.projectId;
      if (effectiveProjectId) {
        const paths = [...new Set(rev.changes.map((c) => c.relativePath).filter(Boolean))];
        asyncReceipts.push({
          kind: "wiki_rollback",
          id: `receipt:wiki-rollback:${rev.seq}`,
          at: rev.createdAt,
          projectId: effectiveProjectId,
          seq: rev.seq,
          revision: rev,
          paths,
        });
      }
      continue;
    }
    if (rev.changes.length === 0) continue;
    if (currentAsyncGroup.length > 0) {
      const prev = currentAsyncGroup[currentAsyncGroup.length - 1]!;
      const withinWindow = rev.createdAt - prev.createdAt <= asyncGroupWindowMs;
      const sameActorBucket = (prev.actorType === "curator") === (rev.actorType === "curator");
      if (!withinWindow || !sameActorBucket) {
        flushAsyncGroup();
      }
    }
    currentAsyncGroup.push(rev);
  }
  flushAsyncGroup();

  const latestAsyncReceipt = asyncReceipts.length > 0
    ? asyncReceipts[asyncReceipts.length - 1]
    : undefined;
  const asyncGroupCount = asyncReceipts.reduce(
    (count, r) => count + (r.kind === "wiki_update" && r.revisions.some((rev) => isRevisionActiveAfterPathRollbacks(rev, latestRollbackSeqByPath)) ? 1 : 0),
    0,
  );
  const latestAsyncSeq = latestAsyncReceipt
    ? (latestAsyncReceipt.kind === "wiki_update" ? latestAsyncReceipt.lastSeq : latestAsyncReceipt.seq)
    : 0;

  const effectiveProjectId = projectId || sortedRevs[sortedRevs.length - 1]?.projectId || "";
  const asyncStatus: MatterAsyncWikiStatus | null =
    effectiveProjectId && (wikiCurating || latestAsyncReceipt)
      ? {
          projectId: effectiveProjectId,
          curating: wikiCurating,
          ...(latestAsyncReceipt ? { latestReceipt: latestAsyncReceipt } : {}),
          asyncGroupCount,
          matterRevisionCount: matterUpdateCount,
          latestAsyncSeq,
        }
      : null;

  // Non-wiki executed staged actions remain in the stream
  const hasWikiReceipt = Boolean(projectId) || sortedRevs.length > 0;
  const streamReceipts: MatterThreadReceipt[] = [];
  for (const act of executedActions) {
    if (act.status !== "executed") continue;
    if (act.actionType === "project_wiki_write" && hasWikiReceipt) continue;
    const at = act.executedAt ?? act.updatedAt ?? act.createdAt;
    if (actionWindowPredicate && !actionWindowPredicate(at)) continue;
    streamReceipts.push({
      kind: "staged_action",
      id: `receipt:action:${act.id}`,
      at,
      action: act,
    });
  }
  streamReceipts.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  return {
    inlineByEntryId,
    asyncStatus,
    streamReceipts,
    matterUpdateCount,
    latestMatterSeq: latestActiveMatterSeq,
  };
}

function hasInterveningTimestamp(sortedTimes: number[], startMs: number, endMs: number): boolean {
  if (sortedTimes.length === 0 || endMs <= startMs) return false;
  for (const t of sortedTimes) {
    if (t > startMs && t < endMs) return true;
    if (t >= endMs) break;
  }
  return false;
}

/**
 * Builds a single unified, deduplicated chronological list of receipts to render
 * inline inside a Matter's conversation stream:
 * - Consecutive Project Library revisions (e.g. a batch of 6 approved proposals)
 *   are grouped into one clean receipt when they happen within `groupWindowMs`
 *   with no intervening conversation turns.
 * - Rollback revisions render as quiet undo notices and clear the "undoable" flag
 *   on earlier update receipts they superseded.
 * - Executed non-wiki staged actions (repository, table, comments, etc.) render
 *   as action receipts; executed `project_wiki_write` actions are excluded when
 *   project wiki revisions represent them so approvals never split into two cards.
 * - Rejected/cancelled actions are intentionally omitted so the thread stays clean.
 */
export function buildMatterThreadReceipts(input: {
  projectId?: string;
  revisions: WikiRevisionRecord[];
  executedActions: StagedActionRecord[];
  threadEntryTimes?: number[];
  groupWindowMs?: number;
}): MatterThreadReceipt[] {
  const {
    projectId,
    revisions,
    executedActions,
    threadEntryTimes = [],
    groupWindowMs = 60_000,
  } = input;

  const sortedTurnTimes = [...threadEntryTimes]
    .filter((t) => Number.isFinite(t) && t > 0)
    .sort((a, b) => a - b);

  const receipts: MatterThreadReceipt[] = [];
  const sortedRevs = [...revisions].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);

  let currentGroup: WikiRevisionRecord[] = [];
  const flushWikiGroup = () => {
    if (currentGroup.length === 0) return;
    const firstRev = currentGroup[0]!;
    const lastRev = currentGroup[currentGroup.length - 1]!;
    const effectiveProjectId = projectId || lastRev.projectId;
    const filesMap = new Map<string, MatterWikiReceiptFile>();
    for (const rev of currentGroup) {
      for (const ch of rev.changes) {
        const prev = filesMap.get(ch.relativePath);
        if (!prev) {
          filesMap.set(ch.relativePath, {
            path: ch.relativePath,
            firstSeq: rev.seq,
            lastSeq: rev.seq,
            added: ch.linesAdded,
            removed: ch.linesRemoved,
            fileKind: ch.fileKind,
          });
        } else {
          prev.firstSeq = Math.min(prev.firstSeq, rev.seq);
          prev.lastSeq = Math.max(prev.lastSeq, rev.seq);
          prev.added += ch.linesAdded;
          prev.removed += ch.linesRemoved;
        }
      }
    }
    const files = [...filesMap.values()];
    if (files.length > 0 && effectiveProjectId) {
      receipts.push({
        kind: "wiki_update",
        id: `receipt:wiki:${firstRev.seq}-${lastRev.seq}`,
        at: lastRev.createdAt,
        projectId: effectiveProjectId,
        firstSeq: firstRev.seq,
        lastSeq: lastRev.seq,
        revisionCount: currentGroup.length,
        revisions: [...currentGroup],
        files,
        isLatestWikiGroup: false,
      });
    }
    currentGroup = [];
  };

  let latestRollbackSeq = 0;

  for (const rev of sortedRevs) {
    if (rev.actorType === "rollback") {
      flushWikiGroup();
      latestRollbackSeq = Math.max(latestRollbackSeq, rev.seq);
      const effectiveProjectId = projectId || rev.projectId;
      if (effectiveProjectId) {
        const paths = [...new Set(rev.changes.map((c) => c.relativePath).filter(Boolean))];
        receipts.push({
          kind: "wiki_rollback",
          id: `receipt:wiki-rollback:${rev.seq}`,
          at: rev.createdAt,
          projectId: effectiveProjectId,
          seq: rev.seq,
          revision: rev,
          paths,
        });
      }
      continue;
    }

    if (currentGroup.length > 0) {
      const prev = currentGroup[currentGroup.length - 1]!;
      const withinWindow = rev.createdAt - prev.createdAt <= groupWindowMs;
      const interrupted = hasInterveningTimestamp(sortedTurnTimes, prev.createdAt, rev.createdAt);
      if (!withinWindow || interrupted) {
        flushWikiGroup();
      }
    }
    currentGroup.push(rev);
  }
  flushWikiGroup();

  // Only the latest wiki update group (if not superseded by a later rollback) offers "撤销改动"
  let latestUpdateIdx = -1;
  for (let i = receipts.length - 1; i >= 0; i -= 1) {
    const r = receipts[i]!;
    if (r.kind === "wiki_update") {
      if (r.lastSeq > latestRollbackSeq) {
        latestUpdateIdx = i;
      }
      break;
    }
  }
  if (latestUpdateIdx >= 0) {
    const latest = receipts[latestUpdateIdx]!;
    if (latest.kind === "wiki_update") {
      latest.isLatestWikiGroup = true;
    }
  }

  const hasWikiReceipt = Boolean(projectId) || sortedRevs.length > 0;
  for (const act of executedActions) {
    if (act.status !== "executed") continue;
    // Project wiki writes are already represented by WikiRevisionRecord receipts
    if (act.actionType === "project_wiki_write" && hasWikiReceipt) continue;
    receipts.push({
      kind: "staged_action",
      id: `receipt:action:${act.id}`,
      at: act.executedAt ?? act.updatedAt ?? act.createdAt,
      action: act,
    });
  }

  receipts.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return receipts;
}

export function interleaveThreadEntriesAndReceipts<T extends { at: number }>(
  entries: T[],
  receipts: MatterThreadReceipt[],
): InterleavedThreadItem<T>[] {
  if (receipts.length === 0) {
    return entries.map((entry, entryIndex) => ({ kind: "entry", entry, entryIndex }));
  }

  const result: InterleavedThreadItem<T>[] = [];
  let rIdx = 0;

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]!;
    while (rIdx < receipts.length && receipts[rIdx]!.at <= entry.at) {
      result.push({ kind: "receipt", receipt: receipts[rIdx]! });
      rIdx += 1;
    }
    result.push({ kind: "entry", entry, entryIndex });
  }

  while (rIdx < receipts.length) {
    result.push({ kind: "receipt", receipt: receipts[rIdx]! });
    rIdx += 1;
  }

  return result;
}
