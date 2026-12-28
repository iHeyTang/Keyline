import { useEffect, useMemo, useRef, useState } from "react";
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
import {
  formatAgentEngineSummary,
  normalizeEngineProviderLabel,
  selectSuggestedIndependentReviewer,
} from "../shared/partner-squad";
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

export function IndependentVerifyButton({
  matterId,
  ownerAgentId,
  agents,
  providers,
  busy = false,
  disabled = false,
  disabledTitle,
  onTriggerVerify,
}: {
  matterId: string;
  ownerAgentId?: string;
  agents: readonly AgentProfile[];
  providers: readonly RuntimeProviderRecord[];
  busy?: boolean;
  disabled?: boolean;
  disabledTitle?: string;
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
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const isDisabled = busy || disabled || submitting;

  useEffect(() => {
    if ((busy || disabled) && open) {
      setOpen(false);
    }
  }, [busy, disabled, open]);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const owner = useMemo(() => activeAgents.find((a) => a.id === ownerAgentId), [activeAgents, ownerAgentId]);
  const ownerProviderId = (owner?.runtimeProviderId || "keyline-ai").trim();
  const availableProviders = useMemo(() => providers.filter((p) => p.available), [providers]);

  const suggestedChoice = useMemo(
    () => selectSuggestedIndependentReviewer(activeAgents, ownerAgentId, availableProviders),
    [activeAgents, ownerAgentId, availableProviders],
  );
  const suggestedAgent = useMemo(
    () => (suggestedChoice?.agentId ? activeAgents.find((a) => a.id === suggestedChoice.agentId) : undefined) ?? owner,
    [suggestedChoice, activeAgents, owner],
  );
  const suggestedProvider = useMemo(
    () => (suggestedChoice?.providerId ? availableProviders.find((p) => p.id === suggestedChoice.providerId) : undefined),
    [suggestedChoice, availableProviders],
  );

  const singlePartnerSingleEngine = activeAgents.length <= 1 && availableProviders.length <= 1;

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
    if (isDisabled) return;
    setSubmitting(true);
    setVerifyError(null);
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
    } catch (err) {
      setVerifyError(
        extractErrorMessage(err, tr("发起独立复核失败，请稍后重试。", "Failed to start verification. Please try again.")),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const autoSubtitle = useMemo(() => {
    if (suggestedChoice?.kind === "agent" && suggestedAgent) {
      if (suggestedChoice.crossEngine) {
        return tr(
          "优先由异构引擎伙伴「{name}」干净上下文复核",
          "Prefers cross-engine partner {name} in a fresh context",
          { name: suggestedAgent.name },
        );
      }
      if (!suggestedChoice.sameAsOwner) {
        return tr(
          "默认由「{name}」独立只读上下文复核",
          "Defaults to {name} in an isolated read-only context",
          { name: suggestedAgent.name },
        );
      }
      return tr(
        "以「{name}」全新只读隔离上下文独立验货",
        "Clean read-only self-review by {name} in an isolated context",
        { name: suggestedAgent.name },
      );
    }
    if (suggestedChoice?.kind === "provider" && suggestedProvider) {
      return tr(
        "默认切换至异构引擎「{engine}」干净上下文复核",
        "Switches to alternate engine {engine} in a fresh context",
        { engine: suggestedProvider.name },
      );
    }
    return tr("当前引擎全新只读上下文", "Fresh read-only context on current engine");
  }, [suggestedChoice, suggestedAgent, suggestedProvider, tr]);

  return (
    <div className="kl-verify-anchor" ref={popRef}>
      <button
        type="button"
        className="kl-verify-trigger-btn"
        disabled={isDisabled}
        aria-expanded={open}
        title={isDisabled && disabledTitle
          ? disabledTitle
          : tr("拉起干净只读上下文进行跨引擎独立复核", "Run an isolated read-only cross-engine independent review")}
        onClick={() => {
          setVerifyError(null);
          setOpen((v) => !v);
        }}
      >
        {suggestedAgent && (
          <PartnerAvatar agent={suggestedAgent} size="xs" animated={false} fallbackLabel="AI" />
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
              role="radio"
              aria-checked={selectedMode === "auto"}
              className="kl-verify-opt"
              data-selected={selectedMode === "auto" || undefined}
              onClick={() => {
                setSelectedMode("auto");
                setVerifyError(null);
              }}
            >
              <span className="kl-verify-opt-title">{tr("智能推荐（优先异构引擎）", "Recommended (alternate engine first)")}</span>
              <span className="kl-verify-opt-sub">{autoSubtitle}</span>
            </button>
            {activeAgents.map((ag) => {
              const key = `agent:${ag.id}`;
              const isOwner = Boolean(ownerAgentId && ag.id === ownerAgentId);
              const agProviderId = (ag.runtimeProviderId || "keyline-ai").trim();
              const isCrossEngine = !isOwner && agProviderId !== ownerProviderId;
              const engineSummary = formatAgentEngineSummary(ag, providers);
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selectedMode === key}
                  className="kl-verify-opt"
                  data-selected={selectedMode === key || undefined}
                  onClick={() => {
                    setSelectedMode(key);
                    setVerifyError(null);
                  }}
                >
                  <span className="kl-verify-opt-row">
                    <PartnerAvatar agent={ag} size="xs" animated={false} fallbackLabel="AI" />
                    <span className="kl-verify-opt-title">{ag.name}</span>
                    {isOwner && (
                      <span className="kl-verify-tag is-muted">{tr("当前主办 · 干净上下文", "Lead · Clean Context")}</span>
                    )}
                    {isCrossEngine && (
                      <span className="kl-verify-tag is-cross">{tr("跨引擎", "Cross-engine")}</span>
                    )}
                    <span className="kl-verify-engine-pill">{engineSummary}</span>
                  </span>
                </button>
              );
            })}
            {availableProviders.length > 0 && activeAgents.length > 0 && (
              <div className="kl-verify-divider">{tr("或直接指定复核引擎", "Or pick a specific engine")}</div>
            )}
            {availableProviders.map((prov) => {
              const key = `provider:${prov.id}`;
              const isCrossEngine = prov.id.trim() !== ownerProviderId;
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selectedMode === key}
                  className="kl-verify-opt"
                  data-selected={selectedMode === key || undefined}
                  onClick={() => {
                    setSelectedMode(key);
                    setVerifyError(null);
                  }}
                >
                  <span className="kl-verify-opt-row">
                    <RuntimeEngineIcon provider={prov} size={14} />
                    <span className="kl-verify-opt-title">{prov.name}</span>
                    {isCrossEngine && (
                      <span className="kl-verify-tag is-cross">{tr("跨引擎", "Cross-engine")}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          {singlePartnerSingleEngine && (
            <p className="kl-verify-note">
              {tr(
                "当前仅配置了 1 位伙伴与 1 个引擎，将在全新只读隔离上下文中做无偏见自检。接入第二个引擎后可自动启用跨引擎交叉验货。",
                "Only one partner and engine are available, so verification runs in an isolated read-only context. Add a second engine to unlock cross-engine verification.",
              )}
            </p>
          )}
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
          {verifyError && (
            <p className="kl-verify-error" role="alert">{verifyError}</p>
          )}
          <div className="kl-verify-pop-foot">
            <button type="button" className="kl-verify-cancel" onClick={() => setOpen(false)}>
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="kl-verify-submit"
              disabled={isDisabled}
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
    ? tr("复核通过", "Approved")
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
        extractErrorMessage(err, tr("处理复核意见失败，请稍后重试。", "Failed to save review action. Please try again.")),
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
