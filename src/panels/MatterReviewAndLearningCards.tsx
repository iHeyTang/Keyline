import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfile,
  BackgroundTask,
  MemoryLearningReceipt,
  RuntimeProviderRecord,
  TaskReview,
} from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";

export function IndependentVerifyButton({
  matterId,
  ownerAgentId,
  agents,
  providers,
  busy = false,
  onTriggerVerify,
}: {
  matterId: string;
  ownerAgentId?: string;
  agents: readonly AgentProfile[];
  providers: readonly RuntimeProviderRecord[];
  busy?: boolean;
  onTriggerVerify: (params: {
    taskId: string;
    reviewerAgentId?: string;
    reviewerProviderId?: string;
    focusPoints?: string;
  }) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [focusPoints, setFocusPoints] = useState("");
  const popRef = useRef<HTMLDivElement | null>(null);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const owner = useMemo(() => activeAgents.find((a) => a.id === ownerAgentId), [activeAgents, ownerAgentId]);
  const availableProviders = useMemo(() => providers.filter((p) => p.available), [providers]);

  const suggestedReviewer = useMemo(() => {
    const altEnginePeer = activeAgents.find(
      (a) => a.id !== ownerAgentId && owner && a.runtimeProviderId !== owner.runtimeProviderId,
    );
    return altEnginePeer ?? activeAgents.find((a) => a.id !== ownerAgentId) ?? owner;
  }, [activeAgents, owner, ownerAgentId]);

  const [selectedMode, setSelectedMode] = useState<string>("auto");

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const handleConfirm = async () => {
    if (submitting || busy) return;
    setSubmitting(true);
    try {
      const payload: {
        taskId: string;
        reviewerAgentId?: string;
        reviewerProviderId?: string;
        focusPoints?: string;
      } = {
        taskId: matterId,
        ...(focusPoints.trim() ? { focusPoints: focusPoints.trim() } : {}),
      };
      if (selectedMode.startsWith("agent:")) {
        payload.reviewerAgentId = selectedMode.slice("agent:".length);
      } else if (selectedMode.startsWith("provider:")) {
        payload.reviewerProviderId = selectedMode.slice("provider:".length);
      }
      await onTriggerVerify(payload);
      setFocusPoints("");
      setOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="kl-verify-anchor" ref={popRef}>
      <button
        type="button"
        className="kl-verify-trigger-btn"
        disabled={busy || submitting}
        aria-expanded={open}
        title={tr("拉起干净只读上下文进行跨引擎独立复核", "Run an isolated read-only cross-engine independent review")}
        onClick={() => setOpen((v) => !v)}
      >
        {suggestedReviewer && (
          <PartnerAvatar agent={suggestedReviewer} size="xs" animated={false} fallbackLabel="AI" />
        )}
        <span>{tr("独立复核", "Verify")}</span>
      </button>
      {open && (
        <div className="kl-verify-popover" role="dialog" aria-label={tr("发起跨引擎独立复核", "Start independent verification")}>
          <div className="kl-verify-pop-head">
            <strong>{tr("跨引擎独立复核", "Independent Verification")}</strong>
            <span>{tr("只读干净上下文，不带作者偏见直接验货", "Fresh read-only context with zero author bias")}</span>
          </div>
          <div className="kl-verify-options" role="radiogroup" aria-label={tr("选择复核方式", "Choose reviewer")}>
            <button
              type="button"
              className="kl-verify-opt"
              data-selected={selectedMode === "auto" || undefined}
              onClick={() => setSelectedMode("auto")}
            >
              <span className="kl-verify-opt-title">{tr("智能推荐（优先异构引擎）", "Recommended (alternate engine first)")}</span>
              <span className="kl-verify-opt-sub">
                {suggestedReviewer
                  ? tr("默认由「{name}」干净上下文复核", "Defaults to {name} in a fresh context", { name: suggestedReviewer.name })
                  : tr("当前引擎全新只读上下文", "Fresh read-only context on current engine")}
              </span>
            </button>
            {activeAgents.map((ag) => {
              const key = `agent:${ag.id}`;
              const prov = providers.find((p) => p.id === ag.runtimeProviderId);
              return (
                <button
                  key={key}
                  type="button"
                  className="kl-verify-opt"
                  data-selected={selectedMode === key || undefined}
                  onClick={() => setSelectedMode(key)}
                >
                  <span className="kl-verify-opt-row">
                    <PartnerAvatar agent={ag} size="xs" animated={false} fallbackLabel="AI" />
                    <span className="kl-verify-opt-title">{ag.name}</span>
                    {prov && <span className="kl-verify-engine-pill">{prov.name}</span>}
                  </span>
                </button>
              );
            })}
            {availableProviders.length > 1 && (
              <div className="kl-verify-divider">{tr("或直接指定复核引擎", "Or pick a specific engine")}</div>
            )}
            {availableProviders.map((prov) => {
              const key = `provider:${prov.id}`;
              return (
                <button
                  key={key}
                  type="button"
                  className="kl-verify-opt"
                  data-selected={selectedMode === key || undefined}
                  onClick={() => setSelectedMode(key)}
                >
                  <span className="kl-verify-opt-row">
                    <RuntimeEngineIcon provider={prov} size={14} />
                    <span className="kl-verify-opt-title">{prov.name}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <input
            type="text"
            className="kl-verify-focus-input"
            value={focusPoints}
            onChange={(e) => setFocusPoints(e.target.value)}
            placeholder={tr("可选：重点检查方向（如安全边界、逻辑漏洞、文案语气）", "Optional focus (e.g. edge cases, tone, security)")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleConfirm();
              }
            }}
          />
          <div className="kl-verify-pop-foot">
            <button type="button" className="kl-verify-cancel" onClick={() => setOpen(false)}>
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="kl-verify-submit"
              disabled={submitting || busy}
              onClick={() => void handleConfirm()}
            >
              {submitting ? tr("发起中…", "Starting…") : tr("发起独立复核", "Start Verification")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ReviewVerdictActionBar({
  matterId,
  review,
  reviewer,
  onAction,
}: {
  matterId: string;
  review: TaskReview;
  reviewer?: AgentProfile;
  onAction: (params: { taskId: string; reviewId: string; action: "revise" | "accept" }) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [busy, setBusy] = useState<"revise" | "accept" | null>(null);
  const [doneAction, setDoneAction] = useState<"revise" | "accept" | null>(null);

  if (review.verdict === "pending") return null;

  const isApproved = review.verdict === "approved";
  const badgeText = isApproved
    ? tr("复核通过", "Approved")
    : review.verdict === "changes_requested"
      ? tr("发现 {count} 处风险待修订", "{count} findings to revise", { count: Math.max(1, review.issues.length) })
      : tr("待你拍板确认", "Needs your decision");

  const run = async (action: "revise" | "accept") => {
    if (busy) return;
    setBusy(action);
    try {
      await onAction({ taskId: matterId, reviewId: review.id, action });
      setDoneAction(action);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="kl-review-verdict-card" data-verdict={review.verdict}>
      <div className="kl-review-verdict-head">
        {reviewer && <PartnerAvatar agent={reviewer} size="xs" animated={false} fallbackLabel="AI" />}
        <span className="kl-review-verdict-pill" data-verdict={review.verdict}>{badgeText}</span>
        <span className="kl-review-verdict-summary">{review.summary}</span>
      </div>
      {review.issues.length > 0 && (
        <ul className="kl-review-verdict-issues">
          {review.issues.slice(0, 6).map((issue, idx) => (
            <li key={idx}>{issue}</li>
          ))}
        </ul>
      )}
      {!isApproved && !doneAction && (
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
      {doneAction && (
        <div className="kl-review-verdict-done">
          {doneAction === "revise"
            ? tr("已将复核意见交由主办伙伴修订。", "Sent review feedback to the lead partner for revision.")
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
  onToggleExpand,
}: {
  subtasks: readonly BackgroundTask[];
  agentsById: ReadonlyMap<string, AgentProfile>;
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  expanded: boolean;
  onToggleExpand: () => void;
}) {
  const { tr } = useI18n();
  const visible = useMemo(
    () => subtasks.filter((s) => s.taskKind === "subtask" || s.taskKind === "review"),
    [subtasks],
  );
  if (visible.length === 0) return null;

  const running = visible.filter((s) => s.status === "running" || s.status === "queued");
  const completed = visible.filter((s) => s.status === "completed");
  const failed = visible.filter((s) => s.status === "failed");

  return (
    <section
      className="kl-quiet-squad-card"
      data-running={running.length > 0 || undefined}
      aria-label={tr("专精小队协作进度", "Specialist squad progress")}
    >
      <button
        type="button"
        className="kl-quiet-squad-head"
        aria-expanded={expanded}
        onClick={onToggleExpand}
      >
        <span className="kl-quiet-squad-avatars">
          {visible.slice(0, 5).map((sub) => {
            const ag = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
            const isBusy = sub.status === "running" || sub.status === "queued";
            return (
              <span key={sub.id} className="kl-quiet-squad-avatar-chip" data-busy={isBusy || undefined}>
                <PartnerAvatar agent={ag} size="xs" animated={isBusy} scene={isBusy ? "tooling" : "idle"} fallbackLabel="AI" />
              </span>
            );
          })}
        </span>
        <span className="kl-quiet-squad-copy">
          <strong>
            {running.length > 0
              ? tr("专精小队并行推进中 · {running} 进行中 / {done} 已完成", "Squad running in parallel · {running} active / {done} done", { running: running.length, done: completed.length })
              : failed.length > 0
                ? tr("小队协作完成 · {done} 完成 / {failed} 受阻", "Squad finished · {done} done / {failed} blocked", { done: completed.length, failed: failed.length })
                : tr("专精小队已完成 {total} 路协同", "Squad completed {total} parallel steps", { total: visible.length })}
          </strong>
        </span>
        <span className="kl-quiet-squad-toggle">
          {expanded ? tr("收起过程 ▴", "Collapse ▴") : tr("展开过程 ▾", "Expand ▾")}
        </span>
      </button>
      {expanded && (
        <div className="kl-quiet-squad-rows">
          {visible.map((sub) => {
            const ag = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
            const prov = ag ? providersById.get(sub.runtimeProviderId ?? ag.runtimeProviderId) : undefined;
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
            return (
              <div key={sub.id} className="kl-quiet-squad-row" data-status={sub.status}>
                <PartnerAvatar agent={ag} size="xs" animated={isBusy} scene={isBusy ? "tooling" : "idle"} fallbackLabel="AI" />
                <span className="kl-quiet-squad-actor">{ag?.name ?? tr("专精", "Specialist")}</span>
                {prov && <span className="kl-quiet-squad-engine">{prov.name}</span>}
                <span className="kl-quiet-squad-title">{sub.title}</span>
                <span className="kl-quiet-squad-status" data-status={sub.status}>{statusText}</span>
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
  receipts: readonly MemoryLearningReceipt[];
  onUndo: (receipt: MemoryLearningReceipt) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [undoneIds, setUndoneIds] = useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);

  const visible = receipts.filter((r) => !undoneIds.has(r.id));
  if (visible.length === 0) return null;

  return (
    <div className="kl-learning-receipts" aria-label={tr("本次自主学习沉淀", "Learned preferences")}>
      {visible.slice(-3).map((r) => (
        <div key={r.id} className="kl-learning-receipt-row">
          <span className="kl-learning-receipt-badge">{r.scopeLabel}</span>
          <span className="kl-learning-receipt-text">{tr("已自动记住：{summary}", "Remembered: {summary}", { summary: r.summary })}</span>
          <button
            type="button"
            className="kl-learning-receipt-undo"
            disabled={busyId === r.id}
            onClick={async () => {
              setBusyId(r.id);
              try {
                await onUndo(r);
                setUndoneIds((prev) => new Set(prev).add(r.id));
              } finally {
                setBusyId(null);
              }
            }}
          >
            {busyId === r.id ? tr("撤销中…", "Undoing…") : tr("撤销", "Undo")}
          </button>
        </div>
      ))}
    </div>
  );
}
