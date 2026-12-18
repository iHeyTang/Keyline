import type { StagedActionRecord, WikiRevisionRecord } from "../../packages/agent/protocol.ts";

export interface MatterWikiReceiptFile {
  path: string;
  firstSeq: number;
  lastSeq: number;
  added: number;
  removed: number;
  fileKind?: string;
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

export type InterleavedThreadItem<T> =
  | { kind: "entry"; entry: T; entryIndex: number }
  | { kind: "receipt"; receipt: MatterThreadReceipt };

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
 * - Executed non-wiki staged actions (PR, Feishu Bitable, comments, etc.) render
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
