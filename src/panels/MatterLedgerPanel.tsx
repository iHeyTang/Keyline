import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  MatterLedgerDeliverable,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerItemStatus,
  MatterLedgerPatchInput,
  MatterLedgerTurnDelta,
  MatterWorkingLedger,
} from "../../packages/agent/protocol.ts";
import {
  LEDGER_DECISION_KIND_META,
  LEDGER_DELIVERABLE_STATUS_META,
  LEDGER_DELIVERABLE_STATUS_ORDER,
  LEDGER_ITEM_STATUS_META,
  LEDGER_ITEM_STATUS_ORDER,
  buildContinueItemPrompt,
  buildSyncLedgerPrompt,
  buildVerifyDeliverablesPrompt,
  summarizeLedgerPresentation,
  type MatterOverviewTabId,
} from "../shared/matter-ledger-presentation";
import "./styles/matter-ledger.css";

function LedgerBoardGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.2" y="2.4" width="11.6" height="11.2" rx="2.2" />
      <path d="M5.2 6h5.6M5.2 9h3.8M5.2 11.6h2.6" />
    </svg>
  );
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
        <span className="pp-ledger-dot" data-tone={meta.tone} />
        <span className="pp-ledger-del-chip-label">{deliverable.label}</span>
      </button>
    )} />
  );
}

export interface MatterLedgerContextStripProps {
  ledger?: MatterWorkingLedger;
  busy?: boolean;
  canSendPrompt?: boolean;
  showSidebarAction?: boolean;
  onPatchLedger: (patch: MatterLedgerPatchInput) => Promise<void>;
  onPersistDerived?: () => Promise<void>;
  onJumpToTurn?: (taskId: string) => void;
  onContinueItem?: (item: MatterLedgerItem, prompt: string) => void;
  onSendLedgerPrompt?: (prompt: string) => Promise<void> | void;
  onOpenDeliverable: (deliverable: MatterLedgerDeliverable) => void;
  onOpenOverviewSidebar?: () => void;
}

/**
 * Calm, collapsible pinned context strip above the conversation stream.
 * Gives instant peripheral visibility into the Matter's active focus, cumulative A/B/C progress,
 * and open external deliverables (MRs/PRs/docs) so local turn replies never cause global disorientation.
 */
export function MatterLedgerContextStrip({
  ledger,
  busy = false,
  canSendPrompt = false,
  showSidebarAction = true,
  onPatchLedger,
  onPersistDerived,
  onJumpToTurn,
  onContinueItem,
  onSendLedgerPrompt,
  onOpenDeliverable,
  onOpenOverviewSidebar,
}: MatterLedgerContextStripProps) {
  const [expanded, setExpanded] = useState(false);
  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger]);
  const delById = useMemo(
    () => new Map((ledger?.deliverables ?? []).map((d) => [d.id, d])),
    [ledger?.deliverables],
  );

  if (!ledger || !stats.hasContent) return null;

  const visibleDeliverables = ledger.deliverables.slice(0, 3);
  const overflowDeliverables = Math.max(0, ledger.deliverables.length - visibleDeliverables.length);
  const focusItem = stats.activeFocusItem;

  return (
    <section className="pp-ledger-strip" aria-label="任务全局态势条">
      <div className="pp-ledger-strip-bar">
        <button
          type="button"
          className="pp-ledger-strip-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="pp-ledger-strip-focus">
            <span
              className="pp-ledger-dot"
              data-tone={focusItem ? LEDGER_ITEM_STATUS_META[focusItem.status].tone : (stats.unfinishedCount > 0 ? "accent" : "ready")}
            />
            <span className="pp-ledger-strip-focus-title">
              {focusItem ? `聚焦：${focusItem.title}` : "任务进度"}
            </span>
          </span>

          {stats.totalItems > 0 && (
            <span className="pp-ledger-strip-counts">
              <span className="pp-ledger-count-pill" data-tone={stats.doneCount === stats.totalItems ? "ready" : "muted"}>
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
          <span className="pp-ledger-strip-chev" data-open={expanded || undefined} aria-hidden="true">▾</span>
        </button>

        {visibleDeliverables.length > 0 && (
          <div className="pp-ledger-strip-deliverables" aria-label="累计外部产出">
            {visibleDeliverables.map((del) => (
              <DeliverableStatusChip
                key={del.id}
                deliverable={del}
                onOpenDeliverable={onOpenDeliverable}
              />
            ))}
            {overflowDeliverables > 0 && (
              <button
                type="button"
                className="pp-ledger-strip-btn"
                onClick={() => setExpanded(true)}
              >
                +{overflowDeliverables}
              </button>
            )}
          </div>
        )}

        <div className="pp-ledger-strip-actions">
          {showSidebarAction && onOpenOverviewSidebar && (
            <Tooltip content="在右侧概览中查看完整进度" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-ledger-strip-btn"
                aria-label="在右侧概览中打开任务进度"
                onClick={onOpenOverviewSidebar}
              >
                <LedgerBoardGlyph />
                <span>概览</span>
              </button>
            )} />
          )}
        </div>
      </div>

      {expanded && (
        <div className="pp-ledger-drawer">
          <div className="pp-ledger-drawer-inner">
            <div className="pp-ledger-drawer-meta">
              <span>
                {ledger.goalSummary || `全局进度：${stats.totalItems > 0 ? `${stats.doneCount}/${stats.totalItems} 项已完成` : `${stats.totalDeliverables} 项产出`}`}
                {ledger.derived ? " · 已从历史对话自动梳理" : ""}
              </span>
              {stats.openLoopWarning && (
                <span className="pp-ledger-open-loop-note">{stats.openLoopWarning}</span>
              )}
            </div>

            {ledger.items.length > 0 && (
              <div className="pp-ledger-drawer-rows" role="list" aria-label="工作项清单">
                {ledger.items.map((item) => {
                  const meta = LEDGER_ITEM_STATUS_META[item.status] ?? LEDGER_ITEM_STATUS_META.in_progress;
                  const isFocused = ledger.activeFocusItemId === item.id;
                  const linkedDels = (item.deliverableIds ?? [])
                    .map((id) => delById.get(id))
                    .filter((d): d is MatterLedgerDeliverable => Boolean(d));
                  return (
                    <div
                      key={item.id}
                      role="listitem"
                      className="pp-ledger-row"
                      data-focused={isFocused || undefined}
                      data-status={item.status}
                    >
                      <div className="pp-ledger-row-main">
                        <div className="pp-ledger-row-head">
                          <span className="pp-ledger-dot" data-tone={meta.tone} />
                          <span className="pp-ledger-row-title">{item.title}</span>
                          {isFocused && <span className="pp-ledger-focus-tag">当前聚焦</span>}
                          {(item.scopes ?? []).map((sc) => (
                            <span key={sc} className="pp-ledger-scope-tag">{sc}</span>
                          ))}
                        </div>
                        {item.summary && (
                          <p className="pp-ledger-row-summary">{item.summary}</p>
                        )}
                        {linkedDels.length > 0 && (
                          <div className="pp-ledger-row-chips">
                            {linkedDels.map((del) => (
                              <DeliverableStatusChip
                                key={del.id}
                                deliverable={del}
                                onOpenDeliverable={onOpenDeliverable}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="pp-ledger-row-actions">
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
                        {item.sourceTaskId && onJumpToTurn && (
                          <button
                            type="button"
                            className="pp-ledger-strip-btn"
                            title="定位到上次处理此项的对话"
                            onClick={() => {
                              setExpanded(false);
                              onJumpToTurn(item.sourceTaskId!);
                            }}
                          >
                            定位
                          </button>
                        )}
                        {onContinueItem && (
                          <button
                            type="button"
                            className="pp-ledger-strip-btn"
                            title="带上下文切回继续处理此项"
                            onClick={() => {
                              setExpanded(false);
                              onContinueItem(item, buildContinueItemPrompt(item, delById));
                            }}
                          >
                            继续
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="pp-ledger-drawer-foot">
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {ledger.derived && onPersistDerived && (
                  <button
                    type="button"
                    className="pp-ledger-strip-btn"
                    disabled={busy}
                    onClick={() => { void onPersistDerived(); }}
                  >
                    保存进度
                  </button>
                )}
                {canSendPrompt && onSendLedgerPrompt && ledger.deliverables.length > 0 && (
                  <button
                    type="button"
                    className="pp-ledger-strip-btn"
                    disabled={busy}
                    onClick={() => {
                      setExpanded(false);
                      void onSendLedgerPrompt(buildVerifyDeliverablesPrompt(ledger.deliverables));
                    }}
                  >
                    核对远端产出状态
                  </button>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {showSidebarAction && onOpenOverviewSidebar && (
                  <button
                    type="button"
                    className="pp-ledger-strip-btn"
                    onClick={() => {
                      setExpanded(false);
                      onOpenOverviewSidebar();
                    }}
                  >
                    在右侧概览管理 →
                  </button>
                )}
                <button
                  type="button"
                  className="pp-ledger-strip-btn"
                  onClick={() => setExpanded(false)}
                >
                  收起
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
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
  matterProgressTone?: "ready" | "busy" | "warn" | "muted";
  renderSubtasks: () => ReactNode;
  renderTaskInfo: () => ReactNode;
  busy?: boolean;
  canSendPrompt?: boolean;
  hasMultiTurnHistory?: boolean;
  onPatchLedger: (patch: MatterLedgerPatchInput) => Promise<void>;
  onReconcileFromHistory: () => Promise<void>;
  onJumpToTurn?: (taskId: string) => void;
  onContinueItem?: (item: MatterLedgerItem, prompt: string) => void;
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
  canSendPrompt = false,
  hasMultiTurnHistory = false,
  onPatchLedger,
  onReconcileFromHistory,
  onJumpToTurn,
  onContinueItem,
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
    || Boolean(ledger?.derived)
    || Boolean(matterProgressLabel);
  const barPct = stats.totalItems > 0 ? stats.progressPct : (matterProgressPct ?? 0);
  const barTone = stats.totalItems > 0
    ? (stats.blockedCount > 0 ? "warn" : (stats.doneCount === stats.totalItems ? "ready" : "busy"))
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
      ...(stats.blockedCount > 0 ? { dotTone: "warn" as const } : {}),
    },
    {
      id: "deliverables",
      label: "产出",
      ...(stats.totalDeliverables > 0 ? { badge: String(stats.totalDeliverables) } : {}),
      ...(stats.openDeliverableCount > 0 ? { dotTone: "accent" as const } : {}),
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
          {(stats.openLoopWarning || ledger?.derived) && (
            <div className="pp-overview-progress-meta">
              {stats.openLoopWarning ? (
                <span className="pp-ledger-open-loop-note">{stats.openLoopWarning}</span>
              ) : (
                <span className="pp-overview-derived-note">已从历史对话自动梳理</span>
              )}
              {ledger?.derived && (
                <button
                  type="button"
                  className="pp-ledger-strip-btn"
                  disabled={busy}
                  onClick={() => { void onReconcileFromHistory(); }}
                >
                  固化保存
                </button>
              )}
            </div>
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

      {/* Tab 1: 事项（工作项 + 已拍板/暂缓） */}
      {effectiveTab === "items" && (
        <div className="pp-overview-pane" role="tabpanel" aria-label="事项">
          {!ledger || (ledger.items.length === 0 && ledger.decisions.length === 0) ? (
            <div className="pp-xray-card pp-ledger-board">
              <p className="pp-ledger-empty-hint">
                多轮推进多件事时，这里会自动汇总待办事项、关联产出与已拍板决策，方便随时掌握进度。
              </p>
              {addingItem ? addItemFormNode : (
                <div className="pp-ledger-empty-actions">
                  {hasMultiTurnHistory && (
                    <Button variant="glass" size="small" disabled={busy} onClick={() => { void onReconcileFromHistory(); }}>
                      从历史扫描
                    </Button>
                  )}
                  {canSendPrompt && onSendLedgerPrompt && (
                    <Button
                      variant="glass"
                      size="small"
                      disabled={busy}
                      onClick={() => { void onSendLedgerPrompt(buildSyncLedgerPrompt()); }}
                    >
                      梳理任务进度
                    </Button>
                  )}
                  <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
                    + 添加事项
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="pp-overview-pane-stack">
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
                const linkedDels = (item.deliverableIds ?? [])
                  .map((id) => delById.get(id))
                  .filter((d): d is MatterLedgerDeliverable => Boolean(d));
                return (
                  <div
                    key={item.id}
                    className="pp-ledger-item-card"
                    data-focused={isFocused || undefined}
                    data-status={item.status}
                  >
                    <div className="pp-ledger-item-card-top">
                      <div className="pp-ledger-row-head" style={{ flex: 1, minWidth: 0 }}>
                        <span className="pp-ledger-dot" data-tone={meta.tone} />
                        <span className="pp-ledger-row-title">{item.title}</span>
                        {isFocused && <span className="pp-ledger-focus-tag">聚焦</span>}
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
                  {canSendPrompt && onSendLedgerPrompt && (
                    <Button
                      variant="text"
                      size="small"
                      disabled={busy}
                      onClick={() => { void onSendLedgerPrompt(buildSyncLedgerPrompt()); }}
                    >
                      让伙伴全量核对
                    </Button>
                  )}
                </div>
              )}

              {ledger.decisions.length > 0 && (
                <div className="pp-ledger-subsection" style={{ marginTop: 4 }}>
                  <div className="pp-ledger-subsection-title">
                    <span>已拍板与暂缓 ({ledger.decisions.length})</span>
                  </div>
                  {ledger.decisions.map((dec) => {
                    const kindMeta = LEDGER_DECISION_KIND_META[dec.kind] ?? LEDGER_DECISION_KIND_META.decided;
                    return (
                      <div key={dec.id} className="pp-ledger-decision-row">
                        <div className="pp-ledger-decision-copy">
                          <div className="pp-ledger-decision-head">
                            <span className="pp-ledger-count-pill" data-tone={kindMeta.tone}>{kindMeta.label}</span>
                            <span>{dec.title}</span>
                          </div>
                          {dec.detail && <div className="pp-ledger-decision-detail">{dec.detail}</div>}
                        </div>
                        <button
                          type="button"
                          className="pp-ledger-strip-btn"
                          disabled={busy}
                          title="移除记录"
                          onClick={() => { void onPatchLedger({ removeDecisionIds: [dec.id] }); }}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 2: 产出（外部 MR/PR/分支/文档活状态） */}
      {effectiveTab === "deliverables" && (
        <div className="pp-overview-pane" role="tabpanel" aria-label="产出">
          {!ledger || ledger.deliverables.length === 0 ? (
            <div className="pp-xray-card pp-ledger-board">
              <p className="pp-ledger-empty-hint">
                任务关联的 MR / PR、分支与版本化文档会自动汇聚在这里，并追踪远端合入状态。
              </p>
              <div className="pp-ledger-empty-actions">
                {hasMultiTurnHistory && (
                  <Button variant="glass" size="small" disabled={busy} onClick={() => { void onReconcileFromHistory(); }}>
                    从历史扫描
                  </Button>
                )}
                {canSendPrompt && onSendLedgerPrompt && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => { void onSendLedgerPrompt(buildSyncLedgerPrompt()); }}
                  >
                    梳理任务进度
                  </Button>
                )}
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
                        <span className="pp-ledger-dot" data-tone={meta.tone} />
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

/**
 * Quiet 1-line global anchor rendered beneath turns that updated task progress.
 * Eliminates local-vs-global scope confusion right inside the chat stream.
 */
export function MatterTurnLedgerDeltaBadge({
  delta,
  globalLabel,
  onOpenLedger,
}: {
  delta: MatterLedgerTurnDelta;
  globalLabel: string;
  onOpenLedger: () => void;
}) {
  return (
    <button
      type="button"
      className="pp-turn-ledger-anchor"
      onClick={onOpenLedger}
    >
      <LedgerBoardGlyph />
      <span className="pp-turn-ledger-anchor-text">进度更新：{delta.summary}</span>
      {globalLabel && (
        <span className="pp-turn-ledger-anchor-global">· {globalLabel}</span>
      )}
    </button>
  );
}
