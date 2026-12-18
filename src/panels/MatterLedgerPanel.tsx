import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  MatterLedgerDeliverable,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerPatchInput,
  MatterScopeDriftSuggestion,
  MatterWorkingLedger,
} from "../../packages/agent/protocol.ts";
import {
  LEDGER_DELIVERABLE_STATUS_META,
  buildContinueItemPrompt,
  buildVerifyDeliverablesPrompt,
  isOpenMergeDeliverable,
  summarizeLedgerPresentation,
  type LedgerTone,
  type MatterOverviewSectionId,
} from "../shared/matter-ledger-presentation";
import { useI18n } from "../shared/i18n";
import "./styles/matter-ledger.css";

function LedgerStatusIndicator({ tone }: { tone: LedgerTone }) {
  if (tone === "done") {
    return (
      <svg
        className="pp-ledger-done-icon"
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.2 8.2 7.1 10.1 10.9 6.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return <span className="pp-ledger-dot" data-tone={tone} aria-hidden="true" />;
}

function MoreDotsGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.75" cy="8" r="1.15" />
      <circle cx="8" cy="8" r="1.15" />
      <circle cx="12.25" cy="8" r="1.15" />
    </svg>
  );
}

function DisclosureChevron({ open }: { open: boolean }) {
  return (
    <svg
      className="pp-ov-chev"
      data-open={open || undefined}
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.2 2.6 7.8 6 4.2 9.4" />
    </svg>
  );
}

interface OpenMenuState {
  key: string;
  placement: "down" | "up";
}

export interface MatterLedgerOverviewBoardProps {
  matterKey?: string;
  ledger?: MatterWorkingLedger;
  focusSection?: { section: MatterOverviewSectionId; seq: number } | null;
  subtaskCount: number;
  subtaskCountLabel?: string;
  hasRunningSubtask?: boolean;
  taskInfoSummary?: string;
  renderSubtasks: () => ReactNode;
  renderTaskInfo: () => ReactNode;
  busy?: boolean;
  curating?: boolean;
  curateError?: string | null;
  canSendPrompt?: boolean;
  hasMultiTurnHistory?: boolean;
  onPatchLedger: (patch: MatterLedgerPatchInput) => Promise<void>;
  onReconcileFromHistory: () => Promise<void>;
  onJumpToTurn?: (taskId: string) => void;
  onContinueItem?: (item: MatterLedgerItem, prompt: string) => void;
  onSplitItem?: (item: MatterLedgerItem) => void;
  onSplitDrift?: (drift: MatterScopeDriftSuggestion) => void;
  onSendLedgerPrompt?: (prompt: string) => Promise<void> | void;
  onOpenDeliverable: (deliverable: MatterLedgerDeliverable) => void;
}

/**
 * Single-page minimalist Matter Overview for the right sidebar:
 * Goal summary -> Open checklist (completed/deferred collapsed) -> External links (deduped)
 * -> Subtasks (when present) -> Collapsible Task Info.
 */
export function MatterLedgerOverviewBoard({
  matterKey,
  ledger,
  focusSection,
  subtaskCount,
  subtaskCountLabel,
  hasRunningSubtask = false,
  taskInfoSummary,
  renderSubtasks,
  renderTaskInfo,
  busy = false,
  curating = false,
  curateError = null,
  canSendPrompt = false,
  hasMultiTurnHistory: _hasMultiTurnHistory = false,
  onPatchLedger,
  onReconcileFromHistory,
  onJumpToTurn,
  onContinueItem,
  onSplitItem,
  onSplitDrift,
  onSendLedgerPrompt,
  onOpenDeliverable,
}: MatterLedgerOverviewBoardProps) {
  const { tr, locale } = useI18n();
  const [addingItem, setAddingItem] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [deferredExpanded, setDeferredExpanded] = useState(false);
  const [subtasksExpanded, setSubtasksExpanded] = useState(() => hasRunningSubtask);
  const [infoExpandedOverride, setInfoExpandedOverride] = useState<boolean | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenuState | null>(null);

  const itemsSectionRef = useRef<HTMLElement | null>(null);
  const linksSectionRef = useRef<HTMLElement | null>(null);
  const subtasksSectionRef = useRef<HTMLElement | null>(null);
  const infoSectionRef = useRef<HTMLElement | null>(null);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);

  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger, locale]);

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
    // Surface blocked items at the top of the open checklist
    open.sort((a, b) => {
      const aBlocked = a.status === "blocked" ? 0 : 1;
      const bBlocked = b.status === "blocked" ? 0 : 1;
      return aBlocked - bBlocked;
    });
    return { openItems: open, doneItems: done, deferredItems: deferred };
  }, [ledger?.items]);

  const orderedLinks = useMemo(() => {
    const active = stats.externalDeliverables.filter((d) => isOpenMergeDeliverable(d));
    const rest = stats.externalDeliverables.filter((d) => !isOpenMergeDeliverable(d));
    return [...active, ...rest];
  }, [stats.externalDeliverables]);

  const hasPrimaryContent = stats.hasContent || Boolean(ledger?.goalSummary) || Boolean(ledger?.scopeDrift) || subtaskCount > 0;
  const infoExpanded = infoExpandedOverride ?? !hasPrimaryContent;

  useEffect(() => {
    setAddingItem(false);
    setNewTitle("");
    setNewSummary("");
    setDoneExpanded(false);
    setDeferredExpanded(false);
    setSubtasksExpanded(hasRunningSubtask);
    setInfoExpandedOverride(null);
    setOpenMenu(null);
  }, [matterKey]);

  useEffect(() => {
    if (hasRunningSubtask) {
      setSubtasksExpanded(true);
    }
  }, [hasRunningSubtask]);

  useEffect(() => {
    if (!focusSection) return;
    const { section } = focusSection;
    if (section === "subtasks") setSubtasksExpanded(true);
    if (section === "info") setInfoExpandedOverride(true);
    const targetRef = section === "links"
      ? linksSectionRef
      : section === "subtasks"
        ? subtasksSectionRef
        : section === "info"
          ? infoSectionRef
          : itemsSectionRef;
    requestAnimationFrame(() => {
      targetRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, [focusSection]);

  useEffect(() => {
    if (!addingItem) return;
    requestAnimationFrame(() => addInputRef.current?.focus());
  }, [addingItem]);

  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenu]);

  const toggleMenu = (key: string, anchor: HTMLElement) => {
    setOpenMenu((prev) => {
      if (prev?.key === key) return null;
      const rect = anchor.getBoundingClientRect();
      const placement: "down" | "up" = rect.bottom + 210 > window.innerHeight ? "up" : "down";
      return { key, placement };
    });
  };

  const handleAddItem = async () => {
    const cleanTitle = newTitle.trim();
    if (!cleanTitle || busy) return;
    await onPatchLedger({
      upsertItems: [{
        title: cleanTitle,
        status: "todo",
        ...(newSummary.trim() ? { summary: newSummary.trim() } : {}),
      }],
    });
    setNewTitle("");
    setNewSummary("");
    setAddingItem(false);
  };

  const curatorLabel = ledger?.curatedBy
    ? (ledger.curatedBy.model
        ? `${ledger.curatedBy.providerName ? `${ledger.curatedBy.providerName} · ` : ""}${ledger.curatedBy.model}`
        : (ledger.curatedBy.providerName || tr("系统辅助模型", "System Assistant Model")))
    : null;

  const showTopHeader = Boolean(ledger?.goalSummary)
    || curating
    || Boolean(curateError)
    || Boolean(curatorLabel);

  const drift = ledger?.scopeDrift;
  const driftedItems = drift?.itemIds?.length && ledger
    ? drift.itemIds
        .map((id) => ledger.items.find((it) => it.id === id))
        .filter((it): it is MatterLedgerItem => Boolean(it))
    : [];

  const renderItemRow = (item: MatterLedgerItem, variant: "open" | "done" | "deferred") => {
    const menuKey = `item:${item.id}`;
    const isMenuOpen = openMenu?.key === menuKey;
    const isBlocked = item.status === "blocked";
    const isDone = variant === "done";
    const isDeferred = variant === "deferred";

    return (
      <div
        key={item.id}
        className="pp-ov-item"
        data-variant={variant}
        data-blocked={isBlocked || undefined}
        data-menu-open={isMenuOpen || undefined}
      >
        <button
          type="button"
          className="pp-ov-check"
          data-checked={isDone || undefined}
          data-blocked={isBlocked || undefined}
          data-deferred={isDeferred || undefined}
          disabled={busy}
          aria-label={isDone
            ? tr("将「{title}」标为未完成", "Mark \"{title}\" as open", { title: item.title })
            : tr("将「{title}」标为已完成", "Mark \"{title}\" as done", { title: item.title })}
          onClick={() => {
            void onPatchLedger({
              upsertItems: [{
                id: item.id,
                title: item.title,
                status: isDone ? "in_progress" : "done",
              }],
            });
          }}
        >
          {isDone ? (
            <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.4 6.2 4.9 8.7 9.6 3.5" />
            </svg>
          ) : isBlocked ? (
            <span className="pp-ov-check-dot" aria-hidden="true" />
          ) : null}
        </button>

        <div className="pp-ov-item-body">
          <div className="pp-ov-item-head">
            <span className="pp-ov-item-title">{item.title}</span>
            {isBlocked && (
              <span className="pp-ov-item-flag" data-tone="error">{tr("阻塞", "Blocked")}</span>
            )}
          </div>
          {!isDone && item.summary && (
            <p className="pp-ov-item-summary" title={item.summary}>{item.summary}</p>
          )}
        </div>

        <div
          className="pp-ov-row-menu-wrap"
          ref={isMenuOpen ? menuContainerRef : undefined}
        >
          <button
            type="button"
            className="pp-ov-more-btn"
            aria-label={tr("「{title}」更多操作", "More actions for \"{title}\"", { title: item.title })}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              toggleMenu(menuKey, e.currentTarget);
            }}
          >
            <MoreDotsGlyph />
          </button>

          {isMenuOpen && (
            <div
              className="pp-ov-menu"
              data-placement={openMenu.placement}
              role="menu"
              aria-label={tr("事项操作", "Item actions")}
            >
              {!isDone && onContinueItem && (
                <button
                  type="button"
                  role="menuitem"
                  className="pp-ov-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onContinueItem(item, buildContinueItemPrompt(item, delById));
                  }}
                >
                  {isDeferred ? tr("解除暂缓并继续", "Resume & Continue") : tr("继续推进", "Continue")}
                </button>
              )}
              {item.sourceTaskId && onJumpToTurn && (
                <button
                  type="button"
                  role="menuitem"
                  className="pp-ov-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onJumpToTurn(item.sourceTaskId!);
                  }}
                >
                  {tr("定位对话", "Jump to Turn")}
                </button>
              )}
              {!isDone && onSplitItem && (
                <button
                  type="button"
                  role="menuitem"
                  className="pp-ov-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onSplitItem(item);
                  }}
                >
                  {tr("拆为新任务", "Split into Task")}
                </button>
              )}
              <div className="pp-ov-menu-sep" role="separator" />
              {!isDone && !isDeferred && (
                <button
                  type="button"
                  role="menuitem"
                  className="pp-ov-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    void onPatchLedger({
                      upsertItems: [{
                        id: item.id,
                        title: item.title,
                        status: isBlocked ? "in_progress" : "blocked",
                      }],
                    });
                  }}
                >
                  {isBlocked ? tr("取消阻塞", "Clear Blocked") : tr("标记阻塞", "Mark Blocked")}
                </button>
              )}
              {!isDone && (
                <button
                  type="button"
                  role="menuitem"
                  className="pp-ov-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    void onPatchLedger({
                      upsertItems: [{
                        id: item.id,
                        title: item.title,
                        status: isDeferred ? "todo" : "deferred",
                      }],
                    });
                  }}
                >
                  {isDeferred ? tr("恢复待办", "Move to Open") : tr("暂缓处理", "Defer")}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="pp-ov-menu-item"
                data-destructive="true"
                onClick={() => {
                  setOpenMenu(null);
                  void onPatchLedger({ removeItemIds: [item.id] });
                }}
              >
                {tr("移除", "Remove")}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="pp-ov-shell">
      {/* 1. Compact Goal Summary + Curator Status */}
      {showTopHeader && (
        <header className="pp-ov-head">
          {ledger?.goalSummary && (
            <p className="pp-ov-goal">{ledger.goalSummary}</p>
          )}
          {(curating || curatorLabel || Boolean(ledger?.goalSummary)) && (
            <div className="pp-ov-meta-row">
              {curating ? (
                <span className="pp-overview-curating-note">
                  <span className="pp-overview-curating-dot" aria-hidden="true" />
                  <span>{tr("正在整理概览…", "Organizing overview…")}</span>
                </span>
              ) : (
                <span className="pp-overview-derived-note">
                  {curatorLabel
                    ? tr("自动整理 · {model}", "Auto-curated · {model}", { model: curatorLabel })
                    : tr("自动整理", "Auto-curated")}
                </span>
              )}
              {!curating && (
                <button
                  type="button"
                  className="pp-ov-text-action"
                  disabled={busy}
                  onClick={() => { void onReconcileFromHistory(); }}
                >
                  {tr("重新整理", "Refresh")}
                </button>
              )}
            </div>
          )}
          {curateError && (
            <div className="pp-overview-curate-error">{curateError}</div>
          )}
        </header>
      )}

      {/* Scope Drift Split Banner (only when genuinely drifted) */}
      {drift && (
        <div className="pp-ledger-drift-card" role="region" aria-label={tr("偏离主线拆分建议", "Scope drift split suggestion")}>
          <div className="pp-ledger-drift-head">
            <span className="pp-ledger-drift-badge">{tr("检测到支线偏离", "Scope Drift Detected")}</span>
            <strong className="pp-ledger-drift-title">{drift.suggestedTitle}</strong>
          </div>
          <p className="pp-ledger-drift-reason">{drift.reason}</p>
          {driftedItems.length > 0 && (
            <div className="pp-ledger-drift-items" aria-label={tr("涉及事项", "Related items")}>
              {driftedItems.map((it) => (
                <span key={it.id} className="pp-ledger-scope-tag">{it.title}</span>
              ))}
            </div>
          )}
          <div className="pp-ledger-drift-actions">
            {onSplitDrift && (
              <Button
                variant="filled"
                size="small"
                disabled={busy}
                onClick={() => onSplitDrift(drift)}
              >
                {tr("拆为新任务", "Split into New Task")}
              </Button>
            )}
            <Button
              variant="text"
              size="small"
              disabled={busy}
              onClick={() => { void onPatchLedger({ dismissScopeDrift: true }); }}
            >
              {tr("留在当前任务", "Keep Here")}
            </Button>
          </div>
        </div>
      )}

      {/* 2. Minimalist Checklist Section */}
      <section className="pp-ov-section" ref={itemsSectionRef} aria-label={tr("待办清单", "Checklist")}>
        <div className="pp-ov-sec-head">
          <div className="pp-ov-sec-title-wrap">
            <span className="pp-ov-sec-title">{tr("待办", "To-Do")}</span>
            {openItems.length > 0 && (
              <span className="pp-ov-sec-count">{openItems.length}</span>
            )}
          </div>
          <div className="pp-ov-sec-actions">
            {!showTopHeader && !curating && (
              <button
                type="button"
                className="pp-ov-text-action"
                disabled={busy}
                onClick={() => { void onReconcileFromHistory(); }}
              >
                {tr("整理概览", "Organize")}
              </button>
            )}
            <button
              type="button"
              className="pp-ov-text-action"
              disabled={busy}
              onClick={() => setAddingItem((v) => !v)}
            >
              {addingItem ? tr("取消", "Cancel") : tr("+ 添加", "+ Add")}
            </button>
          </div>
        </div>

        {addingItem && (
          <div className="pp-ov-add-form">
            <input
              ref={addInputRef}
              type="text"
              className="pp-ledger-input"
              placeholder={tr("输入待办事项，按回车添加…", "Add a to-do item, press Enter…")}
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newTitle.trim()) {
                  e.preventDefault();
                  void handleAddItem();
                } else if (e.key === "Escape") {
                  setAddingItem(false);
                }
              }}
            />
            <div className="pp-ov-add-row">
              <input
                type="text"
                className="pp-ledger-input"
                placeholder={tr("备注（可选）", "Note (optional)")}
                value={newSummary}
                onChange={(e) => setNewSummary(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newTitle.trim()) {
                    e.preventDefault();
                    void handleAddItem();
                  } else if (e.key === "Escape") {
                    setAddingItem(false);
                  }
                }}
              />
              <Button variant="filled" size="small" disabled={!newTitle.trim() || busy} onClick={() => { void handleAddItem(); }}>
                {tr("添加", "Add")}
              </Button>
            </div>
          </div>
        )}

        {openItems.length > 0 ? (
          <div className="pp-ov-list">
            {openItems.map((item) => renderItemRow(item, "open"))}
          </div>
        ) : (
          !addingItem && (
            <p className="pp-ov-empty-line">
              {doneItems.length > 0 || deferredItems.length > 0
                ? tr("当前待办已全部收口", "All open items are complete")
                : tr("暂无待办事项", "No open items")}
            </p>
          )
        )}

        {doneItems.length > 0 && (
          <div className="pp-ov-fold">
            <button
              type="button"
              className="pp-ov-fold-toggle"
              aria-expanded={doneExpanded}
              onClick={() => setDoneExpanded((v) => !v)}
            >
              <DisclosureChevron open={doneExpanded} />
              <span>{tr("已完成 {count}", "Completed {count}", { count: doneItems.length })}</span>
            </button>
            {doneExpanded && (
              <div className="pp-ov-list pp-ov-list-folded">
                {doneItems.map((item) => renderItemRow(item, "done"))}
              </div>
            )}
          </div>
        )}

        {deferredItems.length > 0 && (
          <div className="pp-ov-fold">
            <button
              type="button"
              className="pp-ov-fold-toggle"
              aria-expanded={deferredExpanded}
              onClick={() => setDeferredExpanded((v) => !v)}
            >
              <DisclosureChevron open={deferredExpanded} />
              <span>{tr("已暂缓 {count}", "Deferred {count}", { count: deferredItems.length })}</span>
            </button>
            {deferredExpanded && (
              <div className="pp-ov-list pp-ov-list-folded">
                {deferredItems.map((item) => renderItemRow(item, "deferred"))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3. External Links Section (Deduped: only external MR/PR & web URLs; hidden when empty) */}
      {orderedLinks.length > 0 && (
        <section className="pp-ov-section" ref={linksSectionRef} aria-label={tr("外部链接", "External Links")}>
          <div className="pp-ov-sec-head">
            <div className="pp-ov-sec-title-wrap">
              <span className="pp-ov-sec-title">{tr("外部链接", "External Links")}</span>
              <span className="pp-ov-sec-count">{orderedLinks.length}</span>
            </div>
            {stats.openDeliverableCount > 0 && canSendPrompt && onSendLedgerPrompt && (
              <button
                type="button"
                className="pp-ov-text-action"
                disabled={busy}
                onClick={() => { void onSendLedgerPrompt(buildVerifyDeliverablesPrompt(orderedLinks)); }}
              >
                {tr("核对远端", "Verify Remote")}
              </button>
            )}
          </div>

          <div className="pp-ov-list">
            {orderedLinks.map((del) => {
              const meta = LEDGER_DELIVERABLE_STATUS_META[del.status] ?? LEDGER_DELIVERABLE_STATUS_META.unknown;
              const menuKey = `link:${del.id}`;
              const isMenuOpen = openMenu?.key === menuKey;
              const isMergeKind = del.kind === "mr" || del.kind === "pr";
              const linkTooltip = [
                del.label,
                ...(del.scope ? [del.scope] : []),
                ...(del.note ? [del.note] : []),
                ...(del.href ? [del.href] : []),
              ].join("\n");

              const statusOptions: Array<{ status: MatterLedgerDeliverableStatus; label: string }> = isMergeKind
                ? [
                    { status: "open", label: tr("标记为未合入", "Mark Open") },
                    { status: "merged", label: tr("标记为已合入", "Mark Merged") },
                    { status: "closed", label: tr("标记为已关闭", "Mark Closed") },
                  ]
                : [
                    { status: "ready", label: tr("标记为就绪", "Mark Ready") },
                    { status: "closed", label: tr("标记为已关闭", "Mark Closed") },
                  ];

              return (
                <div
                  key={del.id}
                  className="pp-ov-link-row"
                  data-menu-open={isMenuOpen || undefined}
                >
                  <Tooltip
                    content={linkTooltip}
                    placement="down"
                    delay="slow"
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-ov-link-main"
                        data-clickable={Boolean(del.href) || undefined}
                        onClick={() => onOpenDeliverable(del)}
                      >
                        <LedgerStatusIndicator tone={meta.tone} />
                        <span className="pp-ov-link-label">{del.label}</span>
                        {del.scope && (
                          <span className="pp-ov-link-scope">{del.scope}</span>
                        )}
                      </button>
                    )}
                  />
                  <span className="pp-ov-link-status" data-tone={meta.tone}>
                    {meta.label}
                  </span>
                  <div
                    className="pp-ov-row-menu-wrap"
                    ref={isMenuOpen ? menuContainerRef : undefined}
                  >
                    <button
                      type="button"
                      className="pp-ov-more-btn"
                      aria-label={tr("「{label}」更多操作", "More actions for \"{label}\"", { label: del.label })}
                      aria-haspopup="menu"
                      aria-expanded={isMenuOpen}
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleMenu(menuKey, e.currentTarget);
                      }}
                    >
                      <MoreDotsGlyph />
                    </button>
                    {isMenuOpen && (
                      <div
                        className="pp-ov-menu"
                        data-placement={openMenu.placement}
                        role="menu"
                        aria-label={tr("外部链接操作", "External link actions")}
                      >
                        {statusOptions
                          .filter((opt) => opt.status !== del.status)
                          .map((opt) => (
                            <button
                              key={opt.status}
                              type="button"
                              role="menuitem"
                              className="pp-ov-menu-item"
                              onClick={() => {
                                setOpenMenu(null);
                                void onPatchLedger({
                                  upsertDeliverables: [{ id: del.id, label: del.label, status: opt.status }],
                                });
                              }}
                            >
                              {opt.label}
                            </button>
                          ))}
                        <div className="pp-ov-menu-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          className="pp-ov-menu-item"
                          data-destructive="true"
                          onClick={() => {
                            setOpenMenu(null);
                            void onPatchLedger({ removeDeliverableIds: [del.id] });
                          }}
                        >
                          {tr("移除", "Remove")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 4. Subtasks Section (only shown when multi-agent subtasks exist) */}
      {subtaskCount > 0 && (
        <section className="pp-ov-section" ref={subtasksSectionRef} aria-label={tr("子任务", "Subtasks")}>
          <button
            type="button"
            className="pp-ov-fold-header"
            aria-expanded={subtasksExpanded}
            onClick={() => setSubtasksExpanded((v) => !v)}
          >
            <DisclosureChevron open={subtasksExpanded} />
            <span className="pp-ov-sec-title">{tr("子任务", "Subtasks")}</span>
            <span className="pp-ov-sec-count">{subtaskCountLabel || String(subtaskCount)}</span>
            {hasRunningSubtask && (
              <span className="pp-ledger-dot" data-tone="busy" aria-hidden="true" />
            )}
          </button>
          {subtasksExpanded && (
            <div className="pp-ov-subtasks-body">
              {renderSubtasks()}
            </div>
          )}
        </section>
      )}

      {/* 5. Collapsible Task Info Section */}
      <section className="pp-ov-section" ref={infoSectionRef} aria-label={tr("任务信息", "Task Info")}>
        <button
          type="button"
          className="pp-ov-fold-header"
          aria-expanded={infoExpanded}
          onClick={() => setInfoExpandedOverride(!infoExpanded)}
        >
          <DisclosureChevron open={infoExpanded} />
          <span className="pp-ov-sec-title">{tr("任务信息", "Task Info")}</span>
          {!infoExpanded && taskInfoSummary && (
            <span className="pp-ov-fold-preview">{taskInfoSummary}</span>
          )}
        </button>
        {infoExpanded && (
          <div className="pp-ov-info-body">
            {renderTaskInfo()}
          </div>
        )}
      </section>
    </div>
  );
}
