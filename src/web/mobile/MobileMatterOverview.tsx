import { memo, useMemo, useState } from "react";
import type {
  MatterLedgerDeliverable,
  MatterLedgerItem,
  MatterLedgerPatchInput,
  MatterScopeDriftSuggestion,
  MatterWorkingLedger,
} from "../../../packages/agent/protocol.ts";
import { useI18n } from "../../shared/i18n.ts";
import {
  LEDGER_DECISION_KIND_META,
  LEDGER_DELIVERABLE_STATUS_META,
  LEDGER_ITEM_STATUS_META,
  buildContinueItemPrompt,
  buildVerifyDeliverablesPrompt,
  isOpenMergeDeliverable,
  summarizeLedgerPresentation,
  type LedgerTone,
} from "../../shared/matter-ledger-presentation.ts";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

function ledgerTonePillClass(tone: LedgerTone): string {
  switch (tone) {
    case "ready": return "is-ready";
    case "busy": return "is-busy";
    case "accent": return "is-accent";
    case "warn": return "is-warn";
    case "error": return "is-danger";
    case "done": return "is-done";
    case "muted":
    default:
      return "is-muted";
  }
}

export const MobileMatterOverviewLedger = memo(function MobileMatterOverviewLedger({
  ledger,
  curating = false,
  busy = false,
  workstationOnline = true,
  canSendPrompt = false,
  onPatchLedger,
  onReconcileLedger,
  onContinueItem,
  onSplitDrift,
  onSendVerifyPrompt,
  onOpenDeliverable,
}: {
  ledger?: MatterWorkingLedger;
  curating?: boolean;
  busy?: boolean;
  workstationOnline?: boolean;
  canSendPrompt?: boolean;
  onPatchLedger?: (patch: MatterLedgerPatchInput) => Promise<void>;
  onReconcileLedger?: () => Promise<void>;
  onContinueItem?: (item: MatterLedgerItem, prompt: string) => void;
  onSplitDrift?: (drift: MatterScopeDriftSuggestion) => void;
  onSendVerifyPrompt?: (prompt: string) => Promise<void> | void;
  onOpenDeliverable?: (deliverable: MatterLedgerDeliverable) => void;
}) {
  const { tr } = useI18n();
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [deferredExpanded, setDeferredExpanded] = useState(false);
  const [decisionsExpanded, setDecisionsExpanded] = useState(false);

  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger]);
  const delById = useMemo(
    () => new Map(stats.externalDeliverables.map((d) => [d.id, d])),
    [stats.externalDeliverables],
  );

  const { openItems, doneItems, deferredItems } = useMemo(() => {
    const open: MatterLedgerItem[] = [];
    const done: MatterLedgerItem[] = [];
    const deferred: MatterLedgerItem[] = [];
    for (const item of ledger?.items ?? []) {
      if (item.status === "done") done.push(item);
      else if (item.status === "deferred") deferred.push(item);
      else open.push(item);
    }
    open.sort((a, b) => (a.status === "blocked" ? 0 : 1) - (b.status === "blocked" ? 0 : 1));
    return { openItems: open, doneItems: done, deferredItems: deferred };
  }, [ledger?.items]);

  const orderedLinks = useMemo(() => {
    const active = stats.externalDeliverables.filter((d) => isOpenMergeDeliverable(d));
    const rest = stats.externalDeliverables.filter((d) => !isOpenMergeDeliverable(d));
    return [...active, ...rest];
  }, [stats.externalDeliverables]);

  const decisions = ledger?.decisions ?? [];
  const drift = ledger?.scopeDrift;
  const driftedItems = useMemo(() => {
    if (!drift?.itemIds?.length || !ledger) return [];
    return drift.itemIds
      .map((id) => ledger.items.find((it) => it.id === id))
      .filter((it): it is MatterLedgerItem => Boolean(it));
  }, [drift, ledger]);

  const curatorLabel = ledger?.curatedBy
    ? (ledger.curatedBy.model
      ? `${ledger.curatedBy.providerName ? `${ledger.curatedBy.providerName} · ` : ""}${ledger.curatedBy.model}`
      : (ledger.curatedBy.providerName || tr("系统辅助模型", "System Assistant")))
    : null;

  const canMutate = workstationOnline && !busy && Boolean(onPatchLedger);

  const handleAddItem = async () => {
    const cleanTitle = newTitle.trim();
    if (!cleanTitle || !onPatchLedger || !canMutate) return;
    await onPatchLedger({
      upsertItems: [{
        title: cleanTitle,
        status: "todo",
        ...(newSummary.trim() ? { summary: newSummary.trim() } : {}),
      }],
    });
    setNewTitle("");
    setNewSummary("");
    setAddSheetOpen(false);
  };

  const renderLedgerRow = (item: MatterLedgerItem, variant: "open" | "done" | "deferred") => {
    const isDone = variant === "done";
    const isBlocked = item.status === "blocked";
    const statusMeta = LEDGER_ITEM_STATUS_META[item.status] ?? LEDGER_ITEM_STATUS_META.todo;

    return (
      <div
        key={item.id}
        className="m-ledger-row"
        data-variant={variant}
        data-blocked={isBlocked || undefined}
      >
        <button
          type="button"
          className="m-ledger-check"
          data-checked={isDone || undefined}
          data-blocked={isBlocked || undefined}
          disabled={!canMutate}
          aria-label={isDone
            ? tr("将「{title}」标为未完成", "Mark \"{title}\" as open", { title: item.title })
            : tr("将「{title}」标为已完成", "Mark \"{title}\" as done", { title: item.title })}
          onClick={() => {
            void onPatchLedger?.({
              upsertItems: [{
                id: item.id,
                title: item.title,
                status: isDone ? "in_progress" : "done",
              }],
            });
          }}
        >
          {isDone ? "✓" : isBlocked ? "!" : ""}
        </button>

        <div className="m-ledger-row-body">
          <div className="m-ledger-row-top">
            <span className="m-ledger-row-title">{item.title}</span>
            {variant === "open" && item.status !== "todo" && (
              <span className={`m-pill ${ledgerTonePillClass(statusMeta.tone)}`}>
                {statusMeta.shortLabel}
              </span>
            )}
          </div>
          {!isDone && item.summary && (
            <p className="m-ledger-row-summary">{item.summary}</p>
          )}
          {!isDone && onContinueItem && (
            <div className="m-ledger-row-actions">
              <button
                type="button"
                className="m-dock-link-btn"
                onClick={() => onContinueItem(item, buildContinueItemPrompt(item, delById))}
              >
                {variant === "deferred" ? tr("解除暂缓并继续", "Resume & continue") : tr("继续推进", "Continue")}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  if (!ledger && !curating && !onReconcileLedger) return null;

  return (
    <div className="m-ledger-wrap">
      {(ledger?.goalSummary || curating || curatorLabel || onReconcileLedger) && (
        <div className="m-card m-card-pad m-ledger-goal-card">
          <div className="m-ledger-sec-head">
            <span className="m-ledger-sec-title">{tr("工作台账", "Working Overview")}</span>
            {onReconcileLedger && !curating && (
              <button
                type="button"
                className="m-dock-link-btn"
                disabled={!workstationOnline || busy}
                onClick={() => { void onReconcileLedger(); }}
              >
                {ledger ? tr("重新整理", "Refresh") : tr("整理概览", "Organize")}
              </button>
            )}
          </div>

          {ledger?.goalSummary && (
            <p className="m-ledger-goal-text">{ledger.goalSummary}</p>
          )}

          <div className="m-ledger-meta-row">
            {curating ? (
              <span className="m-ledger-curating">
                <span className="m-spinner is-sm" />
                <span>{tr("正在整理概览…", "Organizing overview…")}</span>
              </span>
            ) : curatorLabel ? (
              <span>{tr("自动整理 · {model}", "Auto-curated · {model}", { model: curatorLabel })}</span>
            ) : stats.compactGlobalLabel ? (
              <span>{stats.compactGlobalLabel}</span>
            ) : null}
          </div>
        </div>
      )}

      {drift && (
        <div className="m-ledger-drift-card" role="region" aria-label={tr("偏离主线拆分建议", "Scope drift split suggestion")}>
          <div className="m-ledger-drift-head">
            <span className="m-pill is-warn">{tr("检测到支线偏离", "Scope Drift")}</span>
            <strong className="m-ledger-drift-title">{drift.suggestedTitle}</strong>
          </div>
          <p className="m-ledger-drift-reason">{drift.reason}</p>
          {driftedItems.length > 0 && (
            <div className="m-ledger-drift-tags">
              {driftedItems.map((it) => (
                <span key={it.id} className="m-pill is-muted">{it.title}</span>
              ))}
            </div>
          )}
          <div className="m-ledger-drift-actions">
            {onSplitDrift && (
              <button
                type="button"
                className="m-btn m-btn-primary m-btn-sm"
                disabled={!workstationOnline || busy}
                onClick={() => onSplitDrift(drift)}
              >
                {tr("拆为新任务", "Split into Task")}
              </button>
            )}
            {onPatchLedger && (
              <button
                type="button"
                className="m-btn m-btn-secondary m-btn-sm"
                disabled={!canMutate}
                onClick={() => { void onPatchLedger({ dismissScopeDrift: true }); }}
              >
                {tr("留在当前任务", "Keep Here")}
              </button>
            )}
          </div>
        </div>
      )}

      {(ledger || addSheetOpen) && (
        <section className="m-ledger-section" aria-label={tr("事项清单", "Checklist")}>
          <div className="m-section-head">
            <span>
              {openItems.length > 0
                ? tr("事项清单 ({n} 待办)", "Checklist ({n} open)", { n: openItems.length })
                : tr("事项清单", "Checklist")}
            </span>
            {onPatchLedger && (
              <button
                type="button"
                className="m-dock-link-btn"
                aria-haspopup="dialog"
                aria-expanded={addSheetOpen}
                disabled={!canMutate}
                onClick={() => setAddSheetOpen(true)}
              >
                {tr("+ 添加待办", "+ Add To-Do")}
              </button>
            )}
          </div>

          {openItems.length > 0 ? (
            <div className="m-list-group">
              {openItems.map((item) => renderLedgerRow(item, "open"))}
            </div>
          ) : (
            <div className="m-card m-card-pad m-ledger-empty">
              {doneItems.length > 0 || deferredItems.length > 0
                ? tr("当前待办已全部收口", "All open items are complete")
                : tr("暂无待办事项", "No open items")}
            </div>
          )}

          {doneItems.length > 0 && (
            <div className="m-ledger-fold">
              <button
                type="button"
                className="m-ledger-fold-btn"
                aria-expanded={doneExpanded}
                onClick={() => setDoneExpanded((v) => !v)}
              >
                <span className="m-sys-notice-chev" data-open={doneExpanded || undefined} aria-hidden="true">›</span>
                <span>{tr("已完成 ({count})", "Completed ({count})", { count: doneItems.length })}</span>
              </button>
              {doneExpanded && (
                <div className="m-list-group">
                  {doneItems.map((item) => renderLedgerRow(item, "done"))}
                </div>
              )}
            </div>
          )}

          {deferredItems.length > 0 && (
            <div className="m-ledger-fold">
              <button
                type="button"
                className="m-ledger-fold-btn"
                aria-expanded={deferredExpanded}
                onClick={() => setDeferredExpanded((v) => !v)}
              >
                <span className="m-sys-notice-chev" data-open={deferredExpanded || undefined} aria-hidden="true">›</span>
                <span>{tr("已暂缓 ({count})", "Deferred ({count})", { count: deferredItems.length })}</span>
              </button>
              {deferredExpanded && (
                <div className="m-list-group">
                  {deferredItems.map((item) => renderLedgerRow(item, "deferred"))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {orderedLinks.length > 0 && (
        <section className="m-ledger-section" aria-label={tr("关联产出与链接", "Linked deliverables")}>
          <div className="m-section-head">
            <span>{tr("关联产出 ({n})", "External Links ({n})", { n: orderedLinks.length })}</span>
            {stats.openDeliverableCount > 0 && canSendPrompt && onSendVerifyPrompt && (
              <button
                type="button"
                className="m-dock-link-btn"
                disabled={!workstationOnline || busy}
                onClick={() => { void onSendVerifyPrompt(buildVerifyDeliverablesPrompt(orderedLinks)); }}
              >
                {tr("核对远端", "Verify remote")}
              </button>
            )}
          </div>
          <div className="m-list-group">
            {orderedLinks.map((del) => {
              const meta = LEDGER_DELIVERABLE_STATUS_META[del.status] ?? LEDGER_DELIVERABLE_STATUS_META.unknown;
              const clickable = Boolean(del.href && onOpenDeliverable);
              return (
                <button
                  key={del.id}
                  type="button"
                  className={`m-list-cell${clickable ? "" : " is-static"}`}
                  disabled={!clickable}
                  onClick={() => clickable && onOpenDeliverable?.(del)}
                >
                  <div className="m-cell-body">
                    <span className="m-cell-title" style={{ whiteSpace: "normal" }}>{del.label}</span>
                    {(del.scope || del.note) && (
                      <span className="m-cell-sub" style={{ whiteSpace: "normal" }}>
                        {[del.scope, del.note].filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </div>
                  <span className={`m-pill ${ledgerTonePillClass(meta.tone)}`}>{meta.label}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {decisions.length > 0 && (
        <section className="m-ledger-section" aria-label={tr("关键决策记录", "Key decisions")}>
          <button
            type="button"
            className="m-ledger-fold-btn"
            aria-expanded={decisionsExpanded}
            onClick={() => setDecisionsExpanded((v) => !v)}
          >
            <span className="m-sys-notice-chev" data-open={decisionsExpanded || undefined} aria-hidden="true">›</span>
            <span>{tr("决策记录 ({count})", "Decisions ({count})", { count: decisions.length })}</span>
          </button>
          {decisionsExpanded && (
            <div className="m-list-group">
              {decisions.map((dec) => {
                const kindMeta = LEDGER_DECISION_KIND_META[dec.kind] ?? LEDGER_DECISION_KIND_META.decided;
                return (
                  <div key={dec.id} className="m-list-cell is-static">
                    <div className="m-cell-body">
                      <div className="m-ledger-row-top">
                        <span className={`m-pill ${ledgerTonePillClass(kindMeta.tone)}`}>{kindMeta.label}</span>
                        <span className="m-ledger-row-title">{dec.title}</span>
                      </div>
                      {dec.detail && (
                        <p className="m-ledger-row-summary">{dec.detail}</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
      <MobileBottomSheet
        open={addSheetOpen}
        title={tr("添加待办事项", "Add To-Do Item")}
        onClose={() => setAddSheetOpen(false)}
        footer={(
          <div className="m-doc-review-actions">
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              onClick={() => setAddSheetOpen(false)}
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-primary m-btn-sm"
              disabled={!canMutate || !newTitle.trim()}
              onClick={() => { void handleAddItem(); }}
            >
              {tr("添加待办", "Add item")}
            </button>
          </div>
        )}
      >
        <div className="m-field">
          <label className="m-field-label" htmlFor="m-ledger-add-title">
            {tr("待办内容", "To-Do Title")}
          </label>
          <input
            id="m-ledger-add-title"
            type="text"
            className="m-input"
            placeholder={tr("输入待办事项…", "Add a to-do item…")}
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canMutate && newTitle.trim()) {
                e.preventDefault();
                void handleAddItem();
              }
            }}
            disabled={!canMutate}
            autoFocus
          />
        </div>
        <div className="m-field">
          <label className="m-field-label" htmlFor="m-ledger-add-summary">
            {tr("备注（可选）", "Note (optional)")}
          </label>
          <input
            id="m-ledger-add-summary"
            type="text"
            className="m-input"
            placeholder={tr("补充上下文或验收标准…", "Optional details or acceptance notes…")}
            value={newSummary}
            onChange={(e) => setNewSummary(e.target.value)}
            disabled={!canMutate}
          />
        </div>
      </MobileBottomSheet>
    </div>
  );
});
