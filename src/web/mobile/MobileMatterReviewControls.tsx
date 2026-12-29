import { useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import {
  canActOnReviewVerdict,
  type ReviewRecordLike,
} from "../../shared/matter-review-learning.ts";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

export function MobileReviewVerdictBox({
  review,
  reviewId,
  verdict,
  reviewerName,
  issues,
  latestFollowupCreatedAt,
  actedAction,
  busyAction = null,
  workstationOnline,
  onAction,
}: {
  review?: ReviewRecordLike | null;
  reviewId?: string;
  verdict?: string;
  reviewerName?: string;
  issues: readonly string[];
  latestFollowupCreatedAt?: number | null;
  actedAction?: "revise" | "accept";
  busyAction?: "revise" | "accept" | null;
  workstationOnline: boolean;
  onAction?: (reviewId: string, action: "revise" | "accept") => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [detailOpen, setDetailOpen] = useState(false);

  const resolvedReviewId = review?.id ?? reviewId;
  const resolvedVerdict = review?.verdict ?? verdict;
  const resolvedAction = actedAction ?? review?.acknowledgedAction ?? undefined;
  const isBusy = busyAction !== null;

  const effectiveReview: ReviewRecordLike | null = resolvedReviewId && resolvedVerdict
    ? {
        id: resolvedReviewId,
        verdict: resolvedVerdict,
        decidedAt: review?.decidedAt,
        createdAt: review?.createdAt,
        acknowledgedAction: resolvedAction ?? null,
        superseded: review?.superseded,
      }
    : null;

  const canShowActions = Boolean(
    resolvedReviewId
    && onAction
    && !resolvedAction
    && canActOnReviewVerdict(effectiveReview, { latestFollowupCreatedAt }),
  );

  if (issues.length === 0 && !canShowActions && !resolvedAction) {
    return null;
  }

  const verdictBadge = resolvedVerdict === "approved"
    ? { label: tr("核查通过", "Passed"), tone: "is-ready" }
    : resolvedVerdict === "escalated"
      ? { label: tr("需拍板确认", "Needs Decision"), tone: "is-warn" }
      : resolvedVerdict === "changes_requested" || resolvedVerdict === "needs_changes" || resolvedVerdict === "rejected"
        ? { label: tr("发现需修订项", "Changes Requested"), tone: "is-warn" }
        : { label: tr("成果核查", "Review"), tone: "is-purple" };

  const triggerAction = async (action: "revise" | "accept", closeSheetAfter = false) => {
    if (!resolvedReviewId || !onAction || !workstationOnline || isBusy) return;
    await onAction(resolvedReviewId, action);
    if (closeSheetAfter) setDetailOpen(false);
  };

  const sheetSubtitle = (
    <>
      <span className={`m-pill ${verdictBadge.tone}`}>{verdictBadge.label}</span>
      {reviewerName && <span>{reviewerName}</span>}
      {issues.length > 0 && (
        <span>· {tr("{n} 条核查意见", "{n} findings", { n: issues.length })}</span>
      )}
    </>
  );

  return (
    <>
      <div className="m-review-verdict-box" data-verdict={resolvedVerdict ?? "unknown"}>
        <div className="m-review-verdict-head">
          <span className={`m-pill ${verdictBadge.tone}`}>{verdictBadge.label}</span>
          {reviewerName && <span className="m-review-verdict-reviewer">{reviewerName}</span>}
          {issues.length > 0 && (
            <span className="m-review-verdict-count">
              {tr("{n} 条意见", "{n} findings", { n: issues.length })}
            </span>
          )}
        </div>

        {issues.length > 0 && (
          <div className="m-review-issue-summary">
            <p className="m-review-issue-preview">{issues[0]}</p>
            <button
              type="button"
              className="m-review-detail-trigger"
              aria-haspopup="dialog"
              aria-expanded={detailOpen}
              onClick={() => setDetailOpen(true)}
            >
              <span>{tr("查看 {n} 条核查详情", "View {n} review findings", { n: issues.length })}</span>
              <span className="m-sys-notice-chev" aria-hidden="true">›</span>
            </button>
          </div>
        )}

        {canShowActions && resolvedReviewId && onAction ? (
          <div className="m-review-verdict-actions">
            <button
              type="button"
              className="m-btn m-btn-primary m-btn-sm"
              disabled={!workstationOnline || isBusy}
              onClick={() => { void triggerAction("revise"); }}
            >
              {busyAction === "revise" ? tr("处理中…", "Working…") : tr("按意见修订", "Revise per Feedback")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              disabled={!workstationOnline || isBusy}
              onClick={() => { void triggerAction("accept"); }}
            >
              {busyAction === "accept" ? tr("处理中…", "Working…") : tr("忽略，直接采用", "Ignore & Accept")}
            </button>
          </div>
        ) : resolvedAction === "revise" ? (
          <div className="m-review-verdict-done">
            <span className="m-pill is-accent">{tr("已下发修订意见", "Revision Dispatched")}</span>
          </div>
        ) : resolvedAction === "accept" ? (
          <div className="m-review-verdict-done">
            <span className="m-pill is-ready">{tr("已确认采用当前交付", "Deliverable Accepted")}</span>
          </div>
        ) : null}
      </div>

      {issues.length > 0 && (
        <MobileBottomSheet
          open={detailOpen}
          title={tr("核查意见", "Review Findings")}
          subtitle={sheetSubtitle}
          onClose={() => setDetailOpen(false)}
          footer={
            canShowActions && resolvedReviewId && onAction ? (
              <div className="m-doc-review-actions">
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-sm"
                  disabled={!workstationOnline || isBusy}
                  onClick={() => { void triggerAction("accept", true); }}
                >
                  {busyAction === "accept" ? tr("处理中…", "Working…") : tr("忽略，直接采用", "Ignore & Accept")}
                </button>
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-sm"
                  disabled={!workstationOnline || isBusy}
                  onClick={() => { void triggerAction("revise", true); }}
                >
                  {busyAction === "revise" ? tr("处理中…", "Working…") : tr("按意见修订", "Revise per Feedback")}
                </button>
              </div>
            ) : resolvedAction === "revise" ? (
              <div className="m-review-verdict-done">
                <span className="m-pill is-accent">{tr("已下发修订意见", "Revision Dispatched")}</span>
              </div>
            ) : resolvedAction === "accept" ? (
              <div className="m-review-verdict-done">
                <span className="m-pill is-ready">{tr("已确认采用当前交付", "Deliverable Accepted")}</span>
              </div>
            ) : undefined
          }
        >
          <ol className="m-review-issues-list is-sheet" aria-label={tr("核查要点", "Review findings")}>
            {issues.map((issue, idx) => (
              <li key={idx}>{issue}</li>
            ))}
          </ol>
        </MobileBottomSheet>
      )}
    </>
  );
}
