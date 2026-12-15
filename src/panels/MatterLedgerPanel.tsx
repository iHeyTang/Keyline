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
  const meta = LEDGER_DELIVERABLE_STATUS_META[deliverable.status] ?? LEDGER_DELIVERABLE_STATUS_META.unknown;
  const tooltipLines = [
    deliverable.label,
    `状态：${meta.label}${deliverable.scope ? ` · ${deliverable.scope}` : ""}`,
    ...(deliverable.note ? [deliverable.note] : []),
    ...(deliverable.href ? ["点击打开链接"] : []),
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
  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger]);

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
    <section className="pp-ledger-strip" aria-label="任务全局态势条">
      <div className="pp-ledger-strip-bar">
        <Tooltip
          content={overviewOpen ? "在右侧概览查看详情" : "点击打开右侧概览"}
          placement="down"
          delay="slow"
          renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ledger-strip-toggle"
              aria-label="在右侧概览查看任务进度"
              disabled={!onOpenOverviewTab}
              onClick={() => onOpenOverviewTab?.(primaryTab)}
            >
              <span className="pp-ledger-strip-focus">
                <LedgerStatusIndicator
                  tone={focusItem ? LEDGER_ITEM_STATUS_META[focusItem.status].tone : (stats.unfinishedCount > 0 ? "busy" : "done")}
                />
                <span className="pp-ledger-strip-focus-title">
                  {focusItem ? `聚焦：${focusItem.title}` : "任务进度"}
                </span>
              </span>

              {stats.totalItems > 0 && (
                <span className="pp-ledger-strip-counts">
                  <span className="pp-ledger-count-pill" data-tone={stats.doneCount === stats.totalItems ? "done" : "muted"}>
                    {stats.doneCount}/{stats.totalItems} 完成
                  </span>
                  {stats.partialCount > 0 && (
                    <span className="pp-ledger-count-pill" data-tone="warn">{stats.partialCount} 部分</span>
                  )}
                  {stats.blockedCount > 0 && (
                    <span className="pp-ledger-count-pill" data-tone="error">{stats.blockedCount} 阻塞</span>
                  )}
                  {stats.deferredCount > 0 && (
                    <span className="pp-ledger-count-pill" data-tone="muted">{stats.deferredCount} 暂缓</span>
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
            content={`检测到「${ledger.scopeDrift.suggestedTitle}」偏离当前主线：${ledger.scopeDrift.reason}\n点击在右侧概览查看拆分建议`}
            placement="down"
            renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-ledger-drift-pill"
                onClick={() => onOpenOverviewTab("items")}
              >
                <span className="pp-ledger-dot" data-tone="warn" aria-hidden="true" />
                <span>偏离主线 · 可拆分</span>
              </button>
            )}
          />
        )}

        {visibleDeliverables.length > 0 && (
          <div className="pp-ledger-strip-deliverables" aria-label="累计外部产出">
            {visibleDeliverables.map((del) => (
              <DeliverableStatusChip
                key={del.id}
                deliverable={del}
                onOpenDeliverable={onOpenDeliverable}
              />
            ))}
            {overflowDeliverables > 0 && onOpenOverviewTab && (
              <Tooltip content={`在右侧概览查看全部 ${orderedDeliverables.length} 项产出`} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ledger-strip-btn"
                  aria-label={`查看其余 ${overflowDeliverables} 项产出`}
                  onClick={() => onOpenOverviewTab("deliverables")}
                >
                  +{overflowDeliverables}
                </button>
              )} />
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

  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger]);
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
        : (ledger.curatedBy.providerName || "系统辅助模型"))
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
      label: "事项",
      ...(stats.totalItems > 0 ? { badge: String(stats.totalItems) } : {}),
      ...((stats.blockedCount > 0 || Boolean(ledger?.scopeDrift)) ? { dotTone: "warn" as const } : {}),
    },
    {
      id: "deliverables",
      label: "产出",
      ...(stats.totalDeliverables > 0 ? { badge: String(stats.totalDeliverables) } : {}),
      ...(stats.openDeliverableCount > 0 ? { dotTone: "busy" as const } : {}),
    },
    ...(subtaskCount > 0
      ? [{
          id: "subtasks" as const,
          label: "子任务",
          badge: subtaskCountLabel || String(subtaskCount),
          ...(hasRunningSubtask ? { dotTone: "busy" as const } : {}),
        }]
      : []),
    {
      id: "info",
      label: "信息",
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
        placeholder="新增事项名称…"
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
        placeholder="进展或待处理说明（可选）"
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
          <Button variant="text" size="small" onClick={() => setAddingItem(false)}>取消</Button>
          <Button variant="filled" size="small" disabled={!newTitle.trim() || busy} onClick={() => { void handleAddItem(); }}>
            添加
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
                  <span>正在由系统辅助模型整理概览…</span>
                </span>
              ) : stats.openLoopWarning ? (
                <span className="pp-ledger-open-loop-note">{stats.openLoopWarning}</span>
              ) : (
                <span className="pp-overview-derived-note">
                  系统辅助整理{curatorLabel ? ` · ${curatorLabel}` : ""}
                </span>
              )}
              {!curating && (stats.hasContent || Boolean(ledger?.goalSummary)) && (
                <button
                  type="button"
                  className="pp-ledger-strip-btn"
                  disabled={busy}
                  onClick={() => { void onReconcileFromHistory(); }}
                >
                  重新整理
                </button>
              )}
            </div>
          )}
          {curateError && (
            <div className="pp-overview-curate-error">{curateError}</div>
          )}
        </div>
      )}

      <div className="pp-overview-tabs" role="tablist" aria-label="任务概览分类">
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
          <div className="pp-ledger-drift-card" role="region" aria-label="偏离主线拆分建议">
            <div className="pp-ledger-drift-head">
              <span className="pp-ledger-drift-badge">检测到支线偏离</span>
              <strong className="pp-ledger-drift-title">{drift.suggestedTitle}</strong>
            </div>
            <p className="pp-ledger-drift-reason">{drift.reason}</p>
            {driftedItems.length > 0 && (
              <div className="pp-ledger-drift-items" aria-label="涉及事项">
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
                  拆为新任务
                </Button>
              )}
              <Button
                variant="text"
                size="small"
                disabled={busy}
                onClick={() => { void onPatchLedger({ dismissScopeDrift: true }); }}
              >
                留在当前任务
              </Button>
            </div>
          </div>
        ) : null;

        return (
        <div className="pp-overview-pane" role="tabpanel" aria-label="事项">
          {!ledger || ledger.items.length === 0 ? (
            <div className="pp-overview-pane-stack">
              {driftBannerNode}
              <div className="pp-xray-card pp-ledger-board">
                <p className="pp-ledger-empty-hint">
                  每轮任务交付后，系统辅助模型会在后台自动提炼并去重核心事项与产出，你也可以随时手动整理或添加。
                </p>
                {addingItem ? addItemFormNode : (
                  <div className="pp-ledger-empty-actions">
                    <Button
                      variant="glass"
                      size="small"
                      disabled={busy || curating}
                      onClick={() => { void onReconcileFromHistory(); }}
                    >
                      {curating ? "整理中…" : "整理概览"}
                    </Button>
                    <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
                      + 添加事项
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
                  <div className="pp-ledger-board-filters" role="tablist" aria-label="按状态筛选事项">
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={itemFilter === "all" || undefined}
                      onClick={() => setItemFilter("all")}
                    >
                      全部 {stats.totalItems}
                    </button>
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={itemFilter === "open" || undefined}
                      onClick={() => setItemFilter("open")}
                    >
                      待办 {stats.unfinishedCount}
                    </button>
                    {stats.deferredCount > 0 && (
                      <button
                        type="button"
                        className="pp-ledger-filter-btn"
                        data-active={itemFilter === "deferred" || undefined}
                        onClick={() => setItemFilter("deferred")}
                      >
                        暂缓 {stats.deferredCount}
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
                        {isFocused && <span className="pp-ledger-focus-tag">聚焦</span>}
                        {isDrifted && <span className="pp-ledger-drift-item-tag">支线</span>}
                      </div>
                      <select
                        className="pp-ledger-status-select"
                        data-tone={meta.tone}
                        aria-label={`修改「${item.title}」状态`}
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
                          定位对话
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
                          聚焦继续
                        </button>
                      )}
                      {onSplitItem && item.status !== "done" && (
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          title="将该事项拆出为独立新任务"
                          onClick={() => onSplitItem(item)}
                        >
                          拆新任务
                        </button>
                      )}
                      {!isFocused && (
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          disabled={busy}
                          onClick={() => { void onPatchLedger({ activeFocusItemId: item.id }); }}
                        >
                          设为焦点
                        </button>
                      )}
                      <button
                        type="button"
                        className="pp-ledger-strip-btn"
                        style={{ marginLeft: "auto" }}
                        disabled={busy}
                        title="移除此项"
                        onClick={() => { void onPatchLedger({ removeItemIds: [item.id] }); }}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                );
              })}

              {addingItem ? addItemFormNode : (
                <div className="pp-overview-pane-foot-actions">
                  <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
                    + 添加事项
                  </Button>
                  <Button
                    variant="text"
                    size="small"
                    disabled={busy || curating}
                    onClick={() => { void onReconcileFromHistory(); }}
                  >
                    {curating ? "整理中…" : "重新整理"}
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
        <div className="pp-overview-pane" role="tabpanel" aria-label="产出">
          {!ledger || ledger.deliverables.length === 0 ? (
            <div className="pp-xray-card pp-ledger-board">
              <p className="pp-ledger-empty-hint">
                任务实际创建或直接推进的 MR / PR、分支与版本化文档，会由系统辅助模型自动汇聚并去重。
              </p>
              <div className="pp-ledger-empty-actions">
                <Button
                  variant="glass"
                  size="small"
                  disabled={busy || curating}
                  onClick={() => { void onReconcileFromHistory(); }}
                >
                  {curating ? "整理中…" : "整理概览"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="pp-overview-pane-stack">
              <div className="pp-overview-pane-toolbar">
                {hasMixedDeliverables ? (
                  <div className="pp-ledger-board-filters" role="tablist" aria-label="筛选外部产出">
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={effectiveDeliverableFilter === "open" || undefined}
                      onClick={() => setDeliverableFilter("open")}
                    >
                      未合入 {stats.openDeliverableCount}
                    </button>
                    <button
                      type="button"
                      className="pp-ledger-filter-btn"
                      data-active={effectiveDeliverableFilter === "all" || undefined}
                      onClick={() => setDeliverableFilter("all")}
                    >
                      全部 {stats.totalDeliverables}
                    </button>
                  </div>
                ) : (
                  <span className="pp-overview-toolbar-count">共 {stats.totalDeliverables} 项产出</span>
                )}
                {canSendPrompt && onSendLedgerPrompt && (
                  <button
                    type="button"
                    className="pp-ledger-strip-btn"
                    disabled={busy}
                    onClick={() => { void onSendLedgerPrompt(buildVerifyDeliverablesPrompt(ledger.deliverables)); }}
                  >
                    核对远端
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
                      aria-label={`修改「${del.label}」状态`}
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
        <div className="pp-overview-pane" role="tabpanel" aria-label="子任务">
          <div className="pp-xray-card">
            {renderSubtasks()}
          </div>
        </div>
      )}

      {/* Tab 4: 信息（任务元数据与管理操作） */}
      {effectiveTab === "info" && (
        <div className="pp-overview-pane" role="tabpanel" aria-label="信息">
          {renderTaskInfo()}
        </div>
      )}
    </div>
  );
}
