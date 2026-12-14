import { useMemo, useState } from "react";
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
              {focusItem ? `聚焦：${focusItem.title}` : "任务活账本"}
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
            <Tooltip content="在右侧概览中展开完整活账本" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-ledger-strip-btn"
                aria-label="在右侧概览中打开活账本"
                onClick={onOpenOverviewSidebar}
              >
                <LedgerBoardGlyph />
                <span>账本</span>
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
                    保存为活账本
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
  ledger?: MatterWorkingLedger;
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
 * Full interactive Working Ledger board embedded in the Matter Overview right sidebar.
 */
export function MatterLedgerOverviewBoard({
  ledger,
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
  const [filter, setFilter] = useState<"all" | "open" | "deferred">("all");
  const [addingItem, setAddingItem] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [newStatus, setNewStatus] = useState<MatterLedgerItemStatus>("todo");

  const stats = useMemo(() => summarizeLedgerPresentation(ledger), [ledger]);
  const delById = useMemo(
    () => new Map((ledger?.deliverables ?? []).map((d) => [d.id, d])),
    [ledger?.deliverables],
  );

  const visibleItems = useMemo(() => {
    if (!ledger) return [];
    if (filter === "open") {
      return ledger.items.filter((it) => it.status !== "done" && it.status !== "deferred");
    }
    if (filter === "deferred") {
      return ledger.items.filter((it) => it.status === "deferred");
    }
    return ledger.items;
  }, [ledger, filter]);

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

  if (!ledger || !stats.hasContent) {
    return (
      <div className="pp-xray-card pp-ledger-board">
        <div className="pp-section-label">
          <span>任务活账本</span>
          <span style={{ fontSize: 11, color: "var(--pp-ink-faint)", fontWeight: 400 }}>共享工作记忆</span>
        </div>
        <p className="pp-ledger-empty-hint">
          多轮推进多件事时，这里会自动汇总工作项（A/B/C）、外部 MR/PR 产出和暂缓决策，防止做到后面忘了前面。
        </p>
        {addingItem ? (
          <div className="pp-ledger-add-form">
            <input
              type="text"
              className="pp-ledger-input"
              placeholder="工作项名称（如：1. 应用预览）"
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
              placeholder="当前进展或要求（可选）"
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
        ) : (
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
                让伙伴梳理账本
              </Button>
            )}
            <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
              + 手动添加
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pp-xray-card pp-ledger-board">
      <div className="pp-ledger-board-head">
        <div className="pp-section-label" style={{ marginBottom: 0, flex: 1 }}>
          <span>任务活账本</span>
          {stats.totalItems > 0 && (
            <span className="pp-mono">{stats.doneCount}/{stats.totalItems} ({stats.progressPct}%)</span>
          )}
        </div>
      </div>

      {stats.totalItems > 0 && (
        <div className="pp-progress-bar" style={{ marginTop: -4 }}>
          <div
            className="pp-progress-fill"
            data-tone={stats.blockedCount > 0 ? "warn" : (stats.doneCount === stats.totalItems ? "ready" : "busy")}
            style={{ width: `${stats.progressPct}%` }}
          />
        </div>
      )}

      {stats.openLoopWarning && (
        <div className="pp-ledger-open-loop-note" style={{ fontSize: 11.5 }}>
          <span>{stats.openLoopWarning}</span>
        </div>
      )}

      {ledger.derived && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 11.5, color: "var(--keyline-text-secondary)" }}>
          <span>已从历史对话自动梳理预览</span>
          <button
            type="button"
            className="pp-ledger-strip-btn"
            disabled={busy}
            onClick={() => { void onReconcileFromHistory(); }}
          >
            固化保存
          </button>
        </div>
      )}

      {/* 1. Work Items */}
      <div className="pp-ledger-subsection">
        <div className="pp-ledger-subsection-title">
          <span>工作项 ({stats.totalItems})</span>
          {stats.totalItems >= 4 && (
            <div className="pp-ledger-board-filters" role="tablist" aria-label="按状态筛选工作项">
              <button
                type="button"
                className="pp-ledger-filter-btn"
                data-active={filter === "all" || undefined}
                onClick={() => setFilter("all")}
              >
                全部
              </button>
              <button
                type="button"
                className="pp-ledger-filter-btn"
                data-active={filter === "open" || undefined}
                onClick={() => setFilter("open")}
              >
                待办 {stats.unfinishedCount}
              </button>
              {stats.deferredCount > 0 && (
                <button
                  type="button"
                  className="pp-ledger-filter-btn"
                  data-active={filter === "deferred" || undefined}
                  onClick={() => setFilter("deferred")}
                >
                  暂缓 {stats.deferredCount}
                </button>
              )}
            </div>
          )}
        </div>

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
                  title="从账本移除此项"
                  onClick={() => { void onPatchLedger({ removeItemIds: [item.id] }); }}
                >
                  移除
                </button>
              </div>
            </div>
          );
        })}

        {addingItem ? (
          <div className="pp-ledger-add-form">
            <input
              type="text"
              className="pp-ledger-input"
              placeholder="新增工作项名称…"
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
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Button variant="text" size="small" onClick={() => setAddingItem(true)}>
              + 添加工作项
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
      </div>

      {/* 2. External Deliverables */}
      {ledger.deliverables.length > 0 && (
        <div className="pp-ledger-subsection">
          <div className="pp-ledger-subsection-title">
            <span>外部产出与活状态 ({ledger.deliverables.length})</span>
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
          {ledger.deliverables.map((del) => {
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

      {/* 3. Decisions & Deferrals */}
      {ledger.decisions.length > 0 && (
        <div className="pp-ledger-subsection">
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
  );
}

/**
 * Quiet 1-line global anchor rendered beneath turns that updated the Working Ledger.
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
      <span className="pp-turn-ledger-anchor-text">账本同步：{delta.summary}</span>
      {globalLabel && (
        <span className="pp-turn-ledger-anchor-global">· {globalLabel}</span>
      )}
    </button>
  );
}
