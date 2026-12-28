// Pure shared domain helpers for review matching, verdict actions,
// transparent undoable learning receipts, and legacy direct-chat detection.
// Shared across Desktop, Cloud PC, and Cloud Mobile PWA.

export interface ReviewRecordLike {
  id: string;
  taskId?: string;
  reviewerAgentId?: string;
  reviewRunId?: string | null;
  round?: number;
  verdict: string;
  summary?: string;
  issues?: string[];
  decidedAt?: number | null;
  createdAt?: number;
  acknowledgedAction?: "revise" | "accept" | null;
  superseded?: boolean;
}

export interface LearningReceiptLike {
  id: string;
  scope: string;
  scopeLabel?: string;
  key: string;
  summary: string;
  agentId?: string | null;
  projectId?: string | null;
  rootTaskId?: string | null;
  createdAt?: number;
  previousValue?: string | null;
  undone?: boolean;
}

export function matchReviewForTimelineItem<T extends ReviewRecordLike>(
  reviews: readonly T[],
  opts: {
    reviewId?: string | null;
    runId?: string | null;
    taskId?: string | null;
    reviewerAgentId?: string | null;
    round?: number | null;
  },
): T | undefined {
  if (reviews.length === 0) return undefined;
  if (opts.reviewId) {
    const exact = reviews.find((r) => r.id === opts.reviewId);
    if (exact) return exact;
  }
  if (opts.runId) {
    const byRun = reviews.find((r) => r.reviewRunId && r.reviewRunId === opts.runId);
    if (byRun) return byRun;
  }
  if (opts.taskId && typeof opts.round === "number") {
    const byTaskRound = reviews.find((r) => r.taskId === opts.taskId && r.round === opts.round);
    if (byTaskRound) return byTaskRound;
  }
  if (opts.reviewerAgentId && typeof opts.round === "number") {
    const byAgentRound = reviews.find(
      (r) => r.reviewerAgentId === opts.reviewerAgentId && r.round === opts.round,
    );
    if (byAgentRound) return byAgentRound;
  }
  if (opts.taskId && opts.reviewerAgentId) {
    const matches = reviews.filter(
      (r) => r.taskId === opts.taskId && r.reviewerAgentId === opts.reviewerAgentId,
    );
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

const ACTIONABLE_REVIEW_VERDICTS = new Set([
  "changes_requested",
  "needs_changes",
  "rejected",
  "escalated",
]);

export function canActOnReviewVerdict(
  review: ReviewRecordLike | null | undefined,
  opts?: { latestFollowupCreatedAt?: number | null },
): boolean {
  if (!review) return false;
  const verdict = String(review.verdict || "").toLowerCase();
  if (!ACTIONABLE_REVIEW_VERDICTS.has(verdict)) return false;
  if (review.superseded === true) return false;
  if (review.acknowledgedAction === "revise" || review.acknowledgedAction === "accept") return false;
  const decidedAt = typeof review.decidedAt === "number" ? review.decidedAt : review.createdAt ?? 0;
  if (
    typeof opts?.latestFollowupCreatedAt === "number"
    && decidedAt > 0
    && opts.latestFollowupCreatedAt > decidedAt
  ) {
    return false;
  }
  return true;
}

export function normalizeLearningReceipt(raw: unknown): LearningReceiptLike | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const scope = typeof row.scope === "string" ? row.scope.trim() : "";
  const key = typeof row.key === "string" ? row.key.trim() : "";
  const summary = typeof row.summary === "string" ? row.summary.trim() : "";
  if (!scope || !key || !summary) return null;
  const id = typeof row.id === "string" && row.id.trim()
    ? row.id.trim()
    : `${scope}::${key}`;
  return {
    id,
    scope,
    scopeLabel: typeof row.scopeLabel === "string" && row.scopeLabel.trim() ? row.scopeLabel.trim() : undefined,
    key,
    summary,
    agentId: typeof row.agentId === "string" ? row.agentId : null,
    projectId: typeof row.projectId === "string" ? row.projectId : null,
    rootTaskId: typeof row.rootTaskId === "string" ? row.rootTaskId : null,
    createdAt: typeof row.createdAt === "number" ? row.createdAt : undefined,
    previousValue: typeof row.previousValue === "string" ? row.previousValue : null,
    undone: row.undone === true,
  };
}

export function learningReceiptIdentity(r: Pick<LearningReceiptLike, "scope" | "key"> & { id?: string | null }): string {
  const id = typeof r.id === "string" ? r.id.trim() : "";
  return id || `${r.scope}::${r.key}`;
}

export function mergeLearningReceipts(
  persisted: readonly LearningReceiptLike[],
  live: readonly LearningReceiptLike[],
): LearningReceiptLike[] {
  const byIdentity = new Map<string, LearningReceiptLike>();
  for (const item of persisted) {
    byIdentity.set(learningReceiptIdentity(item), item);
  }
  for (const item of live) {
    const ident = learningReceiptIdentity(item);
    const prev = byIdentity.get(ident);
    if (!prev) {
      byIdentity.set(ident, item);
    } else {
      // Preserve undone = true if either persisted or live marked it undone
      byIdentity.set(ident, {
        ...prev,
        ...item,
        undone: prev.undone === true || item.undone === true,
      });
    }
  }
  return [...byIdentity.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

export interface LegacyChannelCandidateLike {
  id: string;
  kind?: string;
  archived?: boolean;
  parentTaskId?: string | null;
  lastReplyAt?: number | null;
  hasUnmigratedRuns?: boolean;
}

export function isLegacyMigratableChannel(
  ch: LegacyChannelCandidateLike | null | undefined,
  authoritativeIds?: readonly string[] | ReadonlySet<string> | null,
): boolean {
  if (!ch || !ch.id) return false;
  if (ch.id.startsWith("ext:") || ch.kind === "external") return false;
  if (ch.archived) return false;
  if (authoritativeIds) {
    if (authoritativeIds instanceof Set) return authoritativeIds.has(ch.id);
    if (Array.isArray(authoritativeIds)) return authoritativeIds.includes(ch.id);
  }
  if (typeof ch.hasUnmigratedRuns === "boolean") {
    return ch.hasUnmigratedRuns;
  }
  if (ch.parentTaskId || ch.id.startsWith("channel:task:") || ch.id.startsWith("channel:matter:")) {
    return false;
  }
  return Boolean(ch.lastReplyAt);
}

export interface ParallelSubtaskLike {
  id: string;
  status: string;
  parentTaskId?: string | null;
  createdAt?: number;
  finishedAt?: number | null;
}

/**
 * Selects only the currently active parallel wave of subtasks for the pinned
 * bottom progress dock. Once all subtasks finish, returns an empty array so
 * the dock disappears automatically and completed subtasks stay in their
 * chronological position inside the conversation stream.
 */
export function selectActiveParallelSubtasks<T extends ParallelSubtaskLike>(
  foldableSubtasks: readonly T[],
  rootTaskId?: string | null,
): T[] {
  const active = foldableSubtasks.filter((s) => s.status === "running" || s.status === "queued");
  if (active.length === 0) return [];

  const activeParentIds = new Set(
    active
      .map((s) => s.parentTaskId)
      .filter((pid): pid is string => Boolean(pid && pid !== rootTaskId)),
  );
  let earliestActiveCreatedAt = Infinity;
  for (const s of active) {
    if (typeof s.createdAt === "number" && s.createdAt < earliestActiveCreatedAt) {
      earliestActiveCreatedAt = s.createdAt;
    }
  }

  const wave = foldableSubtasks.filter((sub) => {
    if (sub.status === "running" || sub.status === "queued") return true;
    if (sub.parentTaskId && activeParentIds.has(sub.parentTaskId)) return true;
    if (earliestActiveCreatedAt !== Infinity) {
      if (typeof sub.finishedAt === "number" && sub.finishedAt >= earliestActiveCreatedAt) return true;
      if (typeof sub.createdAt === "number" && Math.abs(sub.createdAt - earliestActiveCreatedAt) <= 60_000) return true;
    }
    return false;
  });

  return wave.length >= 2 ? wave : [];
}
