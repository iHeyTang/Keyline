import { useEffect, useMemo, useState } from "react";
import type {
  AgentProfile,
  BackgroundTask,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";
import { useI18n } from "../shared/i18n";
import { formatCompactModelLabel } from "../shared/runtime-inheritance";
import {
  canActOnReviewVerdict,
  type LearningReceiptLike,
  type ReviewRecordLike,
} from "../shared/matter-review-learning";
import { normalizeEngineProviderLabel } from "../shared/partner-squad";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  return fallback;
}

export function ReviewVerdictActionBar({
  matterId,
  review,
  reviewer,
  latestFollowupCreatedAt,
  onAction,
}: {
  matterId: string;
  review: ReviewRecordLike;
  reviewer?: AgentProfile;
  latestFollowupCreatedAt?: number | null;
  onAction: (params: { taskId: string; reviewId: string; action: "revise" | "accept" }) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [busy, setBusy] = useState<"revise" | "accept" | null>(null);
  const [doneAction, setDoneAction] = useState<"revise" | "accept" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setBusy(null);
    setDoneAction(null);
    setErrorMsg(null);
  }, [review.id]);

  if (review.verdict === "pending") return null;

  const issues = review.issues ?? [];
  const isApproved = review.verdict === "approved";
  const resolvedAction = doneAction ?? review.acknowledgedAction ?? null;
  const canAct = !resolvedAction && canActOnReviewVerdict(review, { latestFollowupCreatedAt });

  const badgeText = isApproved
    ? tr("核查通过", "Passed")
    : review.verdict === "changes_requested" || review.verdict === "needs_changes"
      ? tr("发现 {count} 处风险待修订", "{count} findings to revise", { count: Math.max(1, issues.length) })
      : tr("待你拍板确认", "Needs your decision");

  const run = async (action: "revise" | "accept") => {
    if (busy) return;
    setBusy(action);
    setErrorMsg(null);
    try {
      await onAction({ taskId: matterId, reviewId: review.id, action });
      setDoneAction(action);
    } catch (err) {
      setErrorMsg(
        extractErrorMessage(err, tr("处理核查意见失败，请稍后重试。", "Failed to save review action. Please try again.")),
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="kl-review-verdict-card" data-verdict={review.verdict}>
      <div className="kl-review-verdict-head">
        {reviewer && <PartnerAvatar agent={reviewer} size="xs" animated={false} fallbackLabel="AI" />}
        <span className="kl-review-verdict-pill" data-verdict={review.verdict}>{badgeText}</span>
        {review.summary && <span className="kl-review-verdict-summary">{review.summary}</span>}
      </div>
      {issues.length > 0 && (
        <ul className="kl-review-verdict-issues">
          {issues.slice(0, 6).map((issue, idx) => (
            <li key={idx}>{issue}</li>
          ))}
        </ul>
      )}
      {canAct && (
        <div className="kl-review-verdict-actions">
          <button
            type="button"
            className="kl-review-btn-primary"
            disabled={Boolean(busy)}
            onClick={() => void run("revise")}
          >
            {busy === "revise" ? tr("发送修订中…", "Sending…") : tr("按意见修订", "Revise by feedback")}
          </button>
          <button
            type="button"
            className="kl-review-btn-secondary"
            disabled={Boolean(busy)}
            onClick={() => void run("accept")}
          >
            {busy === "accept" ? tr("处理中…", "Saving…") : tr("忽略，直接采用", "Ignore & adopt")}
          </button>
        </div>
      )}
      {errorMsg && (
        <p className="kl-review-verdict-error" role="alert">{errorMsg}</p>
      )}
      {resolvedAction && (
        <div className="kl-review-verdict-done">
          {resolvedAction === "revise"
            ? tr("已将核查意见交由主办伙伴修订。", "Sent review feedback to the lead partner for revision.")
            : tr("已确认直接采用当前交付成果。", "Adopted the current deliverable.")}
        </div>
      )}
    </div>
  );
}

export function QuietParallelSquadCard({
  subtasks,
  agentsById,
  providersById,
  expanded,
  showRowsWhenExpanded = false,
  onToggleExpand,
  onSelectSubtask,
}: {
  subtasks: readonly BackgroundTask[];
  agentsById: ReadonlyMap<string, AgentProfile>;
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  expanded: boolean;
  showRowsWhenExpanded?: boolean;
  onToggleExpand: () => void;
  onSelectSubtask?: (subtaskId: string) => void;
}) {
  const { tr } = useI18n();
  const visible = useMemo(
    () => subtasks.filter((s) => s.taskKind === "subtask" || s.taskKind === "review"),
    [subtasks],
  );
  const providerList = useMemo(() => [...providersById.values()], [providersById]);

  const engineBadges = useMemo(() => {
    const seen = new Map<string, { key: string; provider?: RuntimeProviderRecord; label: string; busy: boolean }>();
    for (const sub of visible) {
      const ag = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
      const resolvedProviderId = sub.runtimeProviderId ?? ag?.runtimeProviderId;
      const prov = resolvedProviderId ? providersById.get(resolvedProviderId) : undefined;
      const key = prov ? runtimeEngineKey(prov) : (resolvedProviderId ?? "default");
      const isBusy = sub.status === "running" || sub.status === "queued";
      const existing = seen.get(key);
      if (existing) {
        if (isBusy) existing.busy = true;
      } else {
        const label = prov?.name ?? (resolvedProviderId ? normalizeEngineProviderLabel(resolvedProviderId, providerList) : "AI");
        seen.set(key, { key, provider: prov, label, busy: isBusy });
      }
    }
    return [...seen.values()].slice(0, 4);
  }, [visible, agentsById, providersById, providerList]);

  if (visible.length === 0) return null;

  const running = visible.filter((s) => s.status === "running" || s.status === "queued");
  const completed = visible.filter((s) => s.status === "completed");
  const failed = visible.filter((s) => s.status === "failed");
  const fallbackAgent = visible[0]?.assigneeAgentId ? agentsById.get(visible[0].assigneeAgentId) : undefined;

  return (
    <section
      className="kl-quiet-squad-card"
      data-running={running.length > 0 || undefined}
      data-expanded={expanded || undefined}
      aria-label={tr("后台并行步骤进度", "Background parallel steps progress")}
    >
      <button
        type="button"
        className="kl-quiet-squad-head"
        aria-expanded={expanded}
        onClick={onToggleExpand}
      >
        <span className="kl-quiet-squad-avatars">
          {engineBadges.some((b) => b.provider) ? (
            engineBadges.map((chip) => (
              <span
                key={chip.key}
                className="kl-quiet-squad-engine-chip"
                data-busy={chip.busy || undefined}
                title={chip.label}
              >
                {chip.provider ? (
                  <RuntimeEngineIcon provider={chip.provider} size={14} />
                ) : (
                  <PartnerAvatar agent={fallbackAgent} size="xs" animated={chip.busy} scene={chip.busy ? "tooling" : "idle"} fallbackLabel="AI" />
                )}
              </span>
            ))
          ) : (
            <span className="kl-quiet-squad-avatar-chip" data-busy={running.length > 0 || undefined}>
              <PartnerAvatar agent={fallbackAgent} size="xs" animated={running.length > 0} scene={running.length > 0 ? "tooling" : "idle"} fallbackLabel="AI" />
            </span>
          )}
        </span>
        <span className="kl-quiet-squad-copy">
          <strong>
            {running.length > 0
              ? (completed.length > 0
                ? tr("后台并行推进中 · {running} 进行中 / {done} 已完成", "Running in parallel · {running} active / {done} done", { running: running.length, done: completed.length })
                : tr("后台并行推进中 · {running} 项进行中", "Running in parallel · {running} active", { running: running.length }))
              : failed.length > 0
                ? tr("后台并行完成 · {done} 完成 / {failed} 受阻", "Parallel steps finished · {done} done / {failed} blocked", { done: completed.length, failed: failed.length })
                : tr("后台已完成 {total} 个并行步骤", "Completed {total} parallel steps", { total: visible.length })}
          </strong>
        </span>
        <span className="kl-quiet-squad-toggle">
          {expanded ? tr("收起过程 ▴", "Collapse ▴") : tr("展开过程 ▾", "Expand ▾")}
        </span>
      </button>
      {expanded && showRowsWhenExpanded && (
        <div className="kl-quiet-squad-rows">
          {visible.map((sub) => {
            const ag = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
            const resolvedProviderId = sub.runtimeProviderId ?? ag?.runtimeProviderId;
            const prov = resolvedProviderId ? providersById.get(resolvedProviderId) : undefined;
            const engineLabel = prov?.name ?? (resolvedProviderId ? normalizeEngineProviderLabel(resolvedProviderId, providerList) : "");
            const modelShort = sub.runtimeModel ? formatCompactModelLabel(sub.runtimeModel) : "";
            const badgeText = [engineLabel, modelShort].filter(Boolean).join(" · ");
            const isBusy = sub.status === "running" || sub.status === "queued";
            const statusText = sub.status === "completed"
              ? tr("已完成", "Done")
              : sub.status === "running"
                ? tr("推进中", "Running")
                : sub.status === "queued"
                  ? tr("排队中", "Queued")
                  : sub.status === "failed"
                    ? tr("受阻", "Blocked")
                    : tr("已停止", "Stopped");
            const rowContent = (
              <>
                {prov ? (
                  <span className="kl-quiet-squad-row-icon" data-busy={isBusy || undefined}>
                    <RuntimeEngineIcon provider={prov} size={14} />
                  </span>
                ) : (
                  <PartnerAvatar agent={ag} size="xs" animated={isBusy} scene={isBusy ? "tooling" : "idle"} fallbackLabel="AI" />
                )}
                {badgeText && <span className="kl-quiet-squad-engine">{badgeText}</span>}
                <span className="kl-quiet-squad-title">{sub.title}</span>
                <span className="kl-quiet-squad-status" data-status={sub.status}>{statusText}</span>
              </>
            );
            return onSelectSubtask ? (
              <button
                key={sub.id}
                type="button"
                className="kl-quiet-squad-row is-clickable"
                data-status={sub.status}
                onClick={() => onSelectSubtask(sub.id)}
              >
                {rowContent}
              </button>
            ) : (
              <div key={sub.id} className="kl-quiet-squad-row" data-status={sub.status}>
                {rowContent}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function LearningReceiptStrip({
  receipts,
  onUndo,
}: {
  receipts: readonly LearningReceiptLike[];
  onUndo: (receipt: LearningReceiptLike) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [undoneIds, setUndoneIds] = useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);

  const visible = receipts.filter((r) => r.undone !== true && !undoneIds.has(r.id));
  if (visible.length === 0 && !undoError) return null;

  return (
    <div className="kl-learning-receipts" aria-label={tr("本次自主学习沉淀", "Learned preferences")}>
      {visible.slice(-3).map((r) => {
        const badgeLabel = r.scopeLabel
          || (r.scope.startsWith("agent:") ? tr("伙伴经验", "Partner Memory") : tr("全局偏好", "Global Preference"));
        return (
          <div key={r.id} className="kl-learning-receipt-row">
            <span className="kl-learning-receipt-badge">{badgeLabel}</span>
            <span className="kl-learning-receipt-text">{tr("已自动记住：{summary}", "Remembered: {summary}", { summary: r.summary })}</span>
            <button
              type="button"
              className="kl-learning-receipt-undo"
              disabled={busyId === r.id}
              onClick={async () => {
                setBusyId(r.id);
                setUndoError(null);
                try {
                  await onUndo(r);
                  setUndoneIds((prev) => new Set(prev).add(r.id));
                } catch (err) {
                  setUndoError(
                    extractErrorMessage(err, tr("撤销自动沉淀记忆失败，请稍后重试。", "Failed to undo learned preference.")),
                  );
                } finally {
                  setBusyId(null);
                }
              }}
            >
              {busyId === r.id ? tr("撤销中…", "Undoing…") : tr("撤销", "Undo")}
            </button>
          </div>
        );
      })}
      {undoError && (
        <p className="kl-learning-receipt-error" role="alert">{undoError}</p>
      )}
    </div>
  );
}
