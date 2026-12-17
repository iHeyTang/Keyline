import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  MatterLedgerDeliverable,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerItemStatus,
  MatterLedgerPatchInput,
  MatterScopeDriftSuggestion,
  MatterWorkingLedger,
} from "../../packages/agent/protocol.ts";
import {
  LEDGER_DELIVERABLE_STATUS_META,
  LEDGER_DELIVERABLE_STATUS_ORDER,
  LEDGER_ITEM_STATUS_META,
  LEDGER_ITEM_STATUS_ORDER,
  buildContinueItemPrompt,
  buildVerifyDeliverablesPrompt,
  summarizeLedgerPresentation,
  type LedgerTone,
  type MatterOverviewTabId,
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

function DeliverableStatusChip({
  deliverable,
  onOpenDeliverable,
}: {
  deliverable: MatterLedgerDeliverable;
  onOpenDeliverable: (deliverable: MatterLedgerDeliverable) => void;
}) {
  const { tr } = useI18n();
  const meta = LEDGER_DELIVERABLE_STATUS_META[deliverable.status] ?? LEDGER_DELIVERABLE_STATUS_META.unknown;
  const tooltipLines = [
    deliverable.label,
    tr("状态：{status}{scope}", "Status: {status}{scope}", {
      status: meta.label,
      scope: deliverable.scope ? ` · ${deliverable.scope}` : "",
    }),
    ...(deliverable.note ? [deliverable.note] : []),
    ...(deliverable.href ? [tr("点击打开链接", "Click to open link")] : []),
  ].join("\n");
  return (
    <Tooltip content={tooltipLines} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="pp-ledger-del-chip"
        onClick={() => onOpenDeliverable(deliverable)}
      >
        <LedgerStatusIndicator tone={meta.tone} />
        <span className="pp-ledger-del-chip-label">{deliverable.label}</span>
      </button>
    )} />
  );
}

export interface MatterLedgerContextStripProps {
  ledger?: MatterWorkingLedger;
  overviewOpen?: boolean;
  onOpenDeliverable: (deliverable: MatterLedgerDeliverable) => void;
  onOpenOverviewTab?: (tab: MatterOverviewTabId) => void;
}

/**
 * Calm single-line pinned progress strip above the conversation stream.
 * Gives instant peripheral visibility into active focus, cumulative progress,
 * and key external deliverables; clicking opens the right Overview sidebar directly.
 */
export function MatterLedgerContextStrip({
  ledger,
  overviewOpen = false,
  onOpenDeliverable,
  onOpenOverviewTab,
}: MatterLedgerContextStripProps) {
  const { tr, locale } = useI18n();
  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger, locale]);

  const orderedDeliverables = useMemo(() => {
    if (!ledger?.deliverables.length) return [];
    const active = ledger.deliverables.filter((d) => d.status === "open" || d.status === "draft");
    const rest = ledger.deliverables.filter((d) => d.status !== "open" && d.status !== "draft");
    return [...active, ...rest];
  }, [ledger?.deliverables]);

  if (!ledger || (!stats.hasContent && !ledger.scopeDrift)) return null;

  const visibleDeliverables = orderedDeliverables.slice(0, 3);
  const overflowDeliverables = Math.max(0, orderedDeliverables.length - visibleDeliverables.length);
  const focusItem = stats.activeFocusItem;
  const primaryTab: MatterOverviewTabId = (stats.totalItems > 0 || Boolean(ledger.scopeDrift)) ? "items" : "deliverables";

  return (
    <section className="pp-ledger-strip" aria-label={tr("任务全局态势条", "Task overview progress bar")}>
      <div className="pp-ledger-strip-bar">
        <Tooltip
          content={overviewOpen ? tr("在右侧概览查看详情", "View details in the Overview sidebar") : tr("点击打开右侧概览", "Click to open Overview sidebar")}
          placement="down"
          delay="slow"
          renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ledger-strip-toggle"
              aria-label={tr("在右侧概览查看任务进度", "View task progress in Overview sidebar")}
              disabled={!onOpenOverviewTab}
              onClick={() => onOpenOverviewTab?.(primaryTab)}
            >
              <span className="pp-ledger-strip-focus">
                <LedgerStatusIndicator
                  tone={focusItem ? LEDGER_ITEM_STATUS_META[focusItem.status].tone : (stats.unfinishedCount > 0 ? "busy" : "done")}
                />
                <span className="pp-ledger-strip-focus-title">
                  {focusItem ? tr("聚焦：{title}", "Focus: {title}", { title: focusItem.title }) : tr("任务进度", "Task Progress")}
                </span>
              </span>

              {stats.totalItems > 0 && (
                <span className="pp-ledger-strip-counts">
                  <span className="pp-ledger-count-pill" data-tone={stats.doneCount === stats.totalItems ? "done" : "muted"}>
                    {tr("{done}/{total} 完成", "{done}/{total} done", { done: stats.doneCount, total: stats.totalItems })}
                  </span>
                  {stats.partialCount > 0 && (
                    <span className="pp-ledger-count-pill" data-tone="warn">
                      {tr("{count} 部分", "{count} partial", { count: stats.partialCount })}
                    </span>
                  )}
                  {stats.blockedCount > 0 && (
                    <span className="pp-ledger-count-pill" data-tone="error">
                      {tr("{count} 阻塞", "{count} blocked", { count: stats.blockedCount })}
                    </span>
                  )}
                  {stats.deferredCount > 0 && (
                    <span className="pp-ledger-count-pill" data-tone="muted">
                      {tr("{count} 暂缓", "{count} deferred", { count: stats.deferredCount })}
                    </span>
                  )}
                </span>
              )}
              {onOpenOverviewTab && (
                <span className="pp-ledger-strip-arrow" aria-hidden="true">›</span>
              )}
            </button>
          )}
        />

        {ledger.scopeDrift && onOpenOverviewTab && (
          <Tooltip
            content={tr(
              "检测到「{title}」偏离当前主线：{reason}\n点击在右侧概览查看拆分建议",
              "Detected scope drift for \"{title}\": {reason}\nClick to view split suggestion in Overview",
              { title: ledger.scopeDrift.suggestedTitle, reason: ledger.scopeDrift.reason },
            )}
            placement="down"
            renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-ledger-drift-pill"
                onClick={() => onOpenOverviewTab("items")}
              >
                <span className="pp-ledger-dot" data-tone="warn" aria-hidden="true" />
                <span>{tr("偏离主线 · 可拆分", "Scope Drift · Split")}</span>
              </button>
            )}
          />
        )}

        {visibleDeliverables.length > 0 && (
          <div className="pp-ledger-strip-deliverables" aria-label={tr("累计外部产出", "External deliverables")}>
            {visibleDeliverables.map((del) => (
              <DeliverableStatusChip
                key={del.id}
                deliverable={del}
                onOpenDeliverable={onOpenDeliverable}
              />
            ))}
            {overflowDeliverables > 0 && onOpenOverviewTab && (
              <Tooltip
                content={tr("在右侧概览查看全部 {count} 项产出", "View all {count} deliverables in Overview", { count: orderedDeliverables.length })}
                placement="down"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-ledger-strip-btn"
                    aria-label={tr("查看其余 {count} 项产出", "View {count} more deliverables", { count: overflowDeliverables })}
                    onClick={() => onOpenOverviewTab("deliverables")}
                  >
                    +{overflowDeliverables}
                  </button>
                )}
              />
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export interface MatterLedgerOverviewBoardProps {
  matterKey?: string;
  ledger?: MatterWorkingLedger;
  activeTab: MatterOverviewTabId;
  onSelectTab: (tab: MatterOverviewTabId) => void;
  subtaskCount: number;
  subtaskCountLabel?: string;
  hasRunningSubtask?: boolean;
  matterProgressLabel?: string;
  matterProgressPct?: number;
  matterProgressTone?: "done" | "ready" | "busy" | "warn" | "muted";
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
 * Clean tabbed Matter Overview panel for the right sidebar:
 * Compact top progress header + secondary segmented tabs (事项 / 产出 / 子任务 / 信息).
 */
export function MatterLedgerOverviewBoard({
  matterKey,
  ledger,
  activeTab,
  onSelectTab,
  subtaskCount,
  subtaskCountLabel,
  hasRunningSubtask = false,
  matterProgressLabel,
  matterProgressPct,
  matterProgressTone = "busy",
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
  const [itemFilter, setItemFilter] = useState<"all" | "open" | "deferred">("all");
  const [deliverableFilter, setDeliverableFilter] = useState<"all" | "open" | null>(null);
  const [addingItem, setAddingItem] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [newStatus, setNewStatus] = useState<MatterLedgerItemStatus>("todo");

  useEffect(() => {
    setItemFilter("all");
    setDeliverableFilter(null);
    setAddingItem(false);
  }, [matterKey]);

  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger, locale]);
  const delById = useMemo(
    () => new Map((ledger?.deliverables ?? []).map((d) => [d.id, d])),
    [ledger?.deliverables],
  );

  const visibleItems = useMemo(() => {
    if (!ledger) return [];
    if (itemFilter === "open") {
      return ledger.items.filter((it) => it.status !== "done" && it.status !== "deferred");
    }
    if (itemFilter === "deferred") {
      return ledger.items.filter((it) => it.status === "deferred");
    }
    return ledger.items;
  }, [ledger, itemFilter]);

  const hasMixedDeliverables = stats.openDeliverableCount > 0
    && stats.openDeliverableCount < stats.totalDeliverables;
  const effectiveDeliverableFilter: "all" | "open" = deliverableFilter
    ?? (hasMixedDeliverables && stats.totalDeliverables >= 6 ? "open" : "all");

  const visibleDeliverables = useMemo(() => {
    if (!ledger) return [];
    if (effectiveDeliverableFilter === "open") {
      return ledger.deliverables.filter((d) => d.status === "open" || d.status === "draft");
    }
    return ledger.deliverables;
  }, [ledger, effectiveDeliverableFilter]);

  const handleAddItem = async () => {
    const cleanTitle = newTitle.trim();
    if (!cleanTitle || busy) return;
    await onPatchLedger({
      upsertItems: [{
        title: cleanTitle,
        status: newStatus,
        ...(newSummary.trim() ? { summary: newSummary.trim() } : {}),
      }],
    });
    setNewTitle("");
    setNewSummary("");
    setNewStatus("todo");
    setAddingItem(false);
  };

  const showProgressHeader = stats.totalItems > 0
    || Boolean(stats.openLoopWarning)
    || Boolean(ledger?.goalSummary)
    || Boolean(matterProgressLabel)
    || curating
    || Boolean(curateError);
  const curatorLabel = ledger?.curatedBy
    ? (ledger.curatedBy.model
        ? `${ledger.curatedBy.providerName ? `${ledger.curatedBy.providerName} · ` : ""}${ledger.curatedBy.model}`
        : (ledger.curatedBy.providerName || tr("系统辅助模型", "System Assistant Model")))
    : null;
  const barPct = stats.totalItems > 0 ? stats.progressPct : (matterProgressPct ?? 0);
  const barTone = stats.totalItems > 0
    ? (stats.blockedCount > 0 ? "warn" : (stats.doneCount === stats.totalItems ? "done" : "busy"))
    : matterProgressTone;
  const headerMetricText = stats.totalItems > 0
    ? `${stats.doneCount}/${stats.totalItems} (${stats.progressPct}%)`
    : (matterProgressLabel || "");

  const tabs: Array<{
    id: MatterOverviewTabId;
    label: string;
    badge?: string;
    dotTone?: "accent" | "warn" | "busy";
  }> = [
    {
      id: "items",
      label: tr("事项", "Matters"),
      ...(stats.totalItems > 0 ? { badge: String(stats.totalItems) } : {}),
      ...((stats.blockedCount > 0 || Boolean(ledger?.scopeDrift)) ? { dotTone: "warn" as const } : {}),
    },
    {
      id: "deliverables",
      label: tr("产出", "Deliverables"),
      ...(stats.totalDeliverables > 0 ? { badge: String(stats.totalDeliverables) } : {}),
      ...(stats.openDeliverableCount > 0 ? { dotTone: "busy" as const } : {}),
    },
    ...(subtaskCount > 0
      ? [{
          id: "subtasks" as const,
          label: tr("子任务", "Subtasks"),
          badge: subtaskCountLabel || String(subtaskCount),
          ...(hasRunningSubtask ? { dotTone: "busy" as const } : {}),
        }]
      : []),
    {
      id: "info",
      label: tr("信息", "Info"),
    },
  ];

  const effectiveTab: MatterOverviewTabId = tabs.some((t) => t.id === activeTab)
    ? activeTab
    : (tabs[0]?.id ?? "info");

  const addItemFormNode = (
    <div className="pp-ledger-add-form">
      <input
        type="text"
        className="pp-ledger-input"
        placeholder={tr("新增事项名称…", "New matter title…")}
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
      <input
        type="text"
        className="pp-ledger-input"
        placeholder={tr("进展或待处理说明（可选）", "Progress or follow-up notes (optional)")}
        value={newSummary}
        onChange={(e) => setNewSummary(e.target.value)}
      />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
        <select
          className="pp-ledger-status-select"
          value={newStatus}
          onChange={(e) => setNewStatus(e.target.value as MatterLedgerItemStatus)}
        >
          {LEDGER_ITEM_STATUS_ORDER.map((st) => (
            <option key={st} value={st}>{LEDGER_ITEM_STATUS_META[st].label}</option>
          ))}
        </select>
        <div style={{ display: "inline-flex", gap: 6 }}>
          <Button variant="text" size="small" onClick={() => setAddingItem(false)}>{tr("取消", "Cancel")}</Button>
          <Button variant="filled" size="small" disabled={!newTitle.trim() || busy} onClick={() => { void handleAddItem(); }}>
            {tr("添加", "Add")}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="pp-overview-shell">
      {showProgressHeader && (
        <div className="pp-overview-progress-head">
          {ledger?.goalSummary && (
            <p className="pp-overview-goal-summary">{ledger.goalSummary}</p>
          )}
          {(stats.totalItems > 0 || matterProgressLabel) && (
            <div className="pp-overview-progress-row">
              <div className="pp-progress-bar pp-overview-progress-bar">
                <div
                  className="pp-progress-fill"
                  data-tone={barTone}
                  style={{ width: `${barPct}%` }}
                />
              </div>
              {headerMetricText && (
                <span className="pp-mono pp-overview-progress-metric">{headerMetricText}</span>
              )}
            </div>
          )}
          {(curating || stats.openLoopWarning || curatorLabel) && (
            <div className="pp-overview-progress-meta">
              {curating ? (
                <span className="pp-overview-curating-note">
                  <span className="pp-overview-curating-dot" aria-hidden="true" />
                  <span>{tr("正在由系统辅助模型整理概览…", "Organizing overview with system assistant model…")}</span>
                </span>
              ) : stats.openLoopWarning ? (
                <span className="pp-ledger-open-loop-note">{stats.openLoopWarning}</span>
              ) : (
                <span className="pp-overview-derived-note">
                  {tr("系统辅助整理", "Curated by assistant")}{curatorLabel ? ` · ${curatorLabel}` : ""}
                </span>
              )}
              {!curating && (stats.hasContent || Boolean(ledger?.goalSummary)) && (
                <button
                  type="button"
                  className="pp-ledger-strip-btn"
                  disabled={busy}
                  onClick={() => { void onReconcileFromHistory(); }}
                >
                  {tr("重新整理", "Re-organize")}
                </button>
              )}
            </div>
          )}
          {curateError && (
            <div className="pp-overview-curate-error">{curateError}</div>
          )}
        </div>
      )}

      <div className="pp-overview-tabs" role="tablist" aria-label={tr("任务概览分类", "Task overview sections")}>
        {tabs.map((tab) => {
          const isActive = effectiveTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              className="pp-overview-tab"
              data-active={isActive || undefined}
              onClick={() => onSelectTab(tab.id)}
            >
              {tab.dotTone && (
                <span className="pp-overview-tab-dot" data-tone={tab.dotTone} aria-hidden="true" />
              )}
              <span>{tab.label}</span>
              {tab.badge && (
                <span className="pp-overview-tab-badge">{tab.badge}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab 1: 事项 */}
      {effectiveTab === "items" && (() => {
        const drift = ledger?.scopeDrift;
        const driftedItemIdSet = new Set(drift?.itemIds ?? []);
        const driftedItems = drift?.itemIds?.length && ledger
          ? drift.itemIds
              .map((id) => ledger.items.find((it) => it.id === id))
              .filter((it): it is MatterLedgerItem => Boolean(it))
          : [];
        const driftBannerNode = drift ? (
          <div className="pp-ledger-drift-card" role="region" aria-label={tr("偏离主线拆分建议", "Scope drift split suggestion")}>
            <div className="pp-ledger-drift-head">
              <span className="pp-ledger-drift-badge">{tr("检测到支线偏离", "Scope Drift Detected")}</span>
              <strong className="pp-ledger-drift-title">{drift.suggestedTitle}</strong>
            </div>
            <p className="pp-ledger-drift-reason">{drift.reason}</p>
            {driftedItems.length > 0 && (
              <div className="pp-ledger-drift-items" aria-label={tr("涉及事项", "Related matters")}>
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
                {tr("留在当前任务", "Keep in Current Task")}
              </Button>
            </div>
          </div>
        ) : null;

        return (
        <div className="pp-overview-pane" role="tabpanel" aria-label={tr("事项", "Matters")}>
          {!ledger || ledger.items.length === 0 ? (
            <div className="pp-overview-pane-stack">
              {driftBannerNode}
              <div className="pp-xray-card pp-ledger-board">
                <p className="pp-ledger-empty-hint">
                  {tr(
                    "每轮任务交付后，系统辅助模型会在后台自动提炼并去重核心事项与产出，你也可以随时手动整理或添加。",
                    "After each task turn, the system assistant model automatically extracts and deduplicates key matters and deliverables. You can also organize or add them manually at any time.",
                  )}
                </p>
                {addingItem ? addItemFormNode : (
                  <div className="pp-ledger-empty-actions">
                    <Button
                      variant="glass"
                      size="small"
                      disabled={busy || curating}
                      onClick={() => { void onReconcileFromHistory(); }}
                    >
                      {curating ? tr("整理中…", "Organizing…") : tr("整理概览", "Organize Overview")}
                    </Button>
                    <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
                      {tr("+ 添加事项", "+ Add Matter")}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="pp-overview-pane-stack">
              {driftBannerNode}
              {stats.totalItems >= 4 && (
                <div className="pp-overview-pane-toolbar">
                  <div className="pp-ledger-board-filters" role="tablist" aria-label={tr("按状态筛选事项", "Filter matters by status")}>
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={itemFilter === "all" || undefined}
                      onClick={() => setItemFilter("all")}
                    >
                      {tr("全部 {count}", "All {count}", { count: stats.totalItems })}
                    </button>
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={itemFilter === "open" || undefined}
                      onClick={() => setItemFilter("open")}
                    >
                      {tr("待办 {count}", "Open {count}", { count: stats.unfinishedCount })}
                    </button>
                    {stats.deferredCount > 0 && (
                      <button
                        type="button"
                        className="pp-ledger-filter-btn"
                        data-active={itemFilter === "deferred" || undefined}
                        onClick={() => setItemFilter("deferred")}
                      >
                        {tr("暂缓 {count}", "Deferred {count}", { count: stats.deferredCount })}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {visibleItems.map((item) => {
                const meta = LEDGER_ITEM_STATUS_META[item.status] ?? LEDGER_ITEM_STATUS_META.in_progress;
                const isFocused = ledger.activeFocusItemId === item.id;
                const isDrifted = driftedItemIdSet.has(item.id);
                const linkedDels = (item.deliverableIds ?? [])
                  .map((id) => delById.get(id))
                  .filter((d): d is MatterLedgerDeliverable => Boolean(d));
                return (
                  <div
                    key={item.id}
                    className="pp-ledger-item-card"
                    data-focused={isFocused || undefined}
                    data-drifted={isDrifted || undefined}
                    data-status={item.status}
                  >
                    <div className="pp-ledger-item-card-top">
                      <div className="pp-ledger-row-head" style={{ flex: 1, minWidth: 0 }}>
                        <LedgerStatusIndicator tone={meta.tone} />
                        <span className="pp-ledger-row-title">{item.title}</span>
                        {isFocused && <span className="pp-ledger-focus-tag">{tr("聚焦", "Focus")}</span>}
                        {isDrifted && <span className="pp-ledger-drift-item-tag">{tr("支线", "Side Track")}</span>}
                      </div>
                      <select
                        className="pp-ledger-status-select"
                        data-tone={meta.tone}
                        aria-label={tr("修改「{title}」状态", "Change status of \"{title}\"", { title: item.title })}
                        disabled={busy}
                        value={item.status}
                        onChange={(e) => {
                          const nextStatus = e.target.value as MatterLedgerItemStatus;
                          void onPatchLedger({
                            upsertItems: [{ id: item.id, title: item.title, status: nextStatus }],
                          });
                        }}
                      >
                        {LEDGER_ITEM_STATUS_ORDER.map((st) => (
                          <option key={st} value={st}>{LEDGER_ITEM_STATUS_META[st].label}</option>
                        ))}
                      </select>
                    </div>

                    {item.summary && (
                      <p className="pp-ledger-row-summary">{item.summary}</p>
                    )}

                    {((item.scopes?.length ?? 0) > 0 || linkedDels.length > 0) && (
                      <div className="pp-ledger-row-chips">
                        {(item.scopes ?? []).map((sc) => (
                          <span key={sc} className="pp-ledger-scope-tag">{sc}</span>
                        ))}
                        {linkedDels.map((del) => (
                          <DeliverableStatusChip
                            key={del.id}
                            deliverable={del}
                            onOpenDeliverable={onOpenDeliverable}
                          />
                        ))}
                      </div>
                    )}

                    <div className="pp-ledger-item-card-actions">
                      {item.sourceTaskId && onJumpToTurn && (
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          onClick={() => onJumpToTurn(item.sourceTaskId!)}
                        >
                          {tr("定位对话", "Jump to Turn")}
                        </button>
                      )}
                      {onContinueItem && (
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          onClick={() => {
                            if (!isFocused) {
                              void onPatchLedger({ activeFocusItemId: item.id });
                            }
                            onContinueItem(item, buildContinueItemPrompt(item, delById));
                          }}
                        >
                          {tr("聚焦继续", "Focus & Continue")}
                        </button>
                      )}
                      {onSplitItem && item.status !== "done" && (
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          title={tr("将该事项拆出为独立新任务", "Split this matter into a standalone task")}
                          onClick={() => onSplitItem(item)}
                        >
                          {tr("拆新任务", "Split Task")}
                        </button>
                      )}
                      {!isFocused && (
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          disabled={busy}
                          onClick={() => { void onPatchLedger({ activeFocusItemId: item.id }); }}
                        >
                          {tr("设为焦点", "Set Focus")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="pp-ledger-strip-btn"
                        style={{ marginLeft: "auto" }}
                        disabled={busy}
                        title={tr("移除此项", "Remove this item")}
                        onClick={() => { void onPatchLedger({ removeItemIds: [item.id] }); }}
                      >
                        {tr("移除", "Remove")}
                      </button>
                    </div>
                  </div>
                );
              })}

              {addingItem ? addItemFormNode : (
                <div className="pp-overview-pane-foot-actions">
                  <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
                    {tr("+ 添加事项", "+ Add Matter")}
                  </Button>
                  <Button
                    variant="text"
                    size="small"
                    disabled={busy || curating}
                    onClick={() => { void onReconcileFromHistory(); }}
                  >
                    {curating ? tr("整理中…", "Organizing…") : tr("重新整理", "Re-organize")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        );
      })()}

      {/* Tab 2: 产出（外部 MR/PR/分支/文档活状态） */}
      {effectiveTab === "deliverables" && (
        <div className="pp-overview-pane" role="tabpanel" aria-label={tr("产出", "Deliverables")}>
          {!ledger || ledger.deliverables.length === 0 ? (
            <div className="pp-xray-card pp-ledger-board">
              <p className="pp-ledger-empty-hint">
                {tr(
                  "任务实际创建或直接推进的 MR / PR、分支与版本化文档，会由系统辅助模型自动汇聚并去重。",
                  "MRs/PRs, branches, and versioned documents created or advanced by this task are automatically collected and deduplicated by the system assistant model.",
                )}
              </p>
              <div className="pp-ledger-empty-actions">
                <Button
                  variant="glass"
                  size="small"
                  disabled={busy || curating}
                  onClick={() => { void onReconcileFromHistory(); }}
                >
                  {curating ? tr("整理中…", "Organizing…") : tr("整理概览", "Organize Overview")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="pp-overview-pane-stack">
              <div className="pp-overview-pane-toolbar">
                {hasMixedDeliverables ? (
                  <div className="pp-ledger-board-filters" role="tablist" aria-label={tr("筛选外部产出", "Filter external deliverables")}>
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={effectiveDeliverableFilter === "open" || undefined}
                      onClick={() => setDeliverableFilter("open")}
                    >
                      {tr("未合入 {count}", "Open {count}", { count: stats.openDeliverableCount })}
                    </button>
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={effectiveDeliverableFilter === "all" || undefined}
                      onClick={() => setDeliverableFilter("all")}
                    >
                      {tr("全部 {count}", "All {count}", { count: stats.totalDeliverables })}
                    </button>
                  </div>
                ) : (
                  <span className="pp-overview-toolbar-count">
                    {tr("共 {count} 项产出", stats.totalDeliverables === 1 ? "{count} deliverable" : "{count} deliverables", { count: stats.totalDeliverables })}
                  </span>
                )}
                {canSendPrompt && onSendLedgerPrompt && (
                  <button
                    type="button"
                    className="pp-ledger-strip-btn"
                    disabled={busy}
                    onClick={() => { void onSendLedgerPrompt(buildVerifyDeliverablesPrompt(ledger.deliverables)); }}
                  >
                    {tr("核对远端", "Verify Remote")}
                  </button>
                )}
              </div>

              {visibleDeliverables.map((del) => {
                const meta = LEDGER_DELIVERABLE_STATUS_META[del.status] ?? LEDGER_DELIVERABLE_STATUS_META.unknown;
                return (
                  <div key={del.id} className="pp-ledger-deliverable-row">
                    <div className="pp-ledger-deliverable-main">
                      <button
                        type="button"
                        className="pp-ledger-deliverable-link"
                        data-clickable={Boolean(del.href) || undefined}
                        onClick={() => onOpenDeliverable(del)}
                      >
                        <LedgerStatusIndicator tone={meta.tone} />
                        <span className="pp-ledger-del-chip-label">{del.label}</span>
                        {del.scope && <span className="pp-ledger-scope-tag">{del.scope}</span>}
                      </button>
                      {del.note && <span className="pp-ledger-deliverable-note">{del.note}</span>}
                    </div>
                    <select
                      className="pp-ledger-status-select"
                      data-tone={meta.tone}
                      aria-label={tr("修改「{label}」状态", "Change status of \"{label}\"", { label: del.label })}
                      disabled={busy}
                      value={del.status}
                      onChange={(e) => {
                        const nextStatus = e.target.value as MatterLedgerDeliverableStatus;
                        void onPatchLedger({
                          upsertDeliverables: [{ id: del.id, label: del.label, status: nextStatus }],
                        });
                      }}
                    >
                      {LEDGER_DELIVERABLE_STATUS_ORDER.map((st) => (
                        <option key={st} value={st}>{LEDGER_DELIVERABLE_STATUS_META[st].label}</option>
                      ))}
                    </select>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: 子任务 */}
      {effectiveTab === "subtasks" && (
        <div className="pp-overview-pane" role="tabpanel" aria-label={tr("子任务", "Subtasks")}>
          <div className="pp-xray-card">
            {renderSubtasks()}
          </div>
        </div>
      )}

      {/* Tab 4: 信息（任务元数据与管理操作） */}
      {effectiveTab === "info" && (
        <div className="pp-overview-pane" role="tabpanel" aria-label={tr("信息", "Info")}>
          {renderTaskInfo()}
        </div>
      )}
    </div>
  );
}
