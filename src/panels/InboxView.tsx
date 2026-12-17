import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile, Artifact, Channel, ExternalChannelLink, InboxItem, InboxItemKind, MatterDocument, MatterSummary, MatterXray,
} from "../../packages/agent/protocol.ts";
import { extractReadableSummary, stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";
import { formatDurationMs } from "../shared/matter-dag-layout";
import {
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  formatInboxItemCompactLabel,
  getSecretInputCopy,
  groupPendingInboxItems,
  resolveInboxItemSource,
  type ApprovalResolveExtra,
  type InboxPendingGroup,
  type InboxSourceKind,
  type InboxSourceMeta,
} from "../shared/approval-presentation";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { AgentArtifactCard, AgentArtifactPreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import { AgentMarkdown } from "./AgentMarkdown";
import { ApprovalRichText } from "./ApprovalRichText";
import { ApprovalDetailBlock } from "./ComposerApprovalDock";
import { DocumentSidebar, formatRelativeDay } from "./DocumentSidebar";
import { DeskHeader } from "./DeskHeader";
import { DeskListSidebar, DeskListSidebarToggle, useDeskListSidebar } from "./DeskListSidebar";
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { DecisionCard } from "./PaperclipViews";
import { PartnerAvatar } from "./PartnerAvatar";
import { WorkspaceDiffPanel } from "./WorkspaceDiffPanel";
import { StagedActionsPanel } from "./StagedActionsPanel";
import { CopyActionIcon } from "./RunExecutionTrace";

function InboxSourceIcon({ kind }: { kind: InboxSourceKind }) {
  if (kind === "task") {
    return (
      <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
        <path d="m5.6 8.2 1.7 1.7 3.2-3.5" />
      </svg>
    );
  }
  if (kind === "external_chat") {
    return (
      <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="5.7" />
        <path d="M2.6 8h10.8M8 2.3c1.6 1.5 2.4 3.5 2.4 5.7S9.6 12.2 8 13.7C6.4 12.2 5.6 10.2 5.6 8S6.4 3.8 8 2.3Z" />
      </svg>
    );
  }
  return (
    <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5A2.5 2.5 0 0 1 5.5 2h5A2.5 2.5 0 0 1 13 4.5v4A2.5 2.5 0 0 1 10.5 11H7.2L4.2 13.5V11A2.3 2.3 0 0 1 3 9V4.5Z" />
    </svg>
  );
}

type InboxFilter = "pending" | "history";

const KIND_META: Record<
  InboxItemKind,
  {
    pendingLabel: string;
    resolvedLabel: string;
    tone: "warn" | "busy" | "ready";
  }
> = {
  decision: {
    pendingLabel: "待拍板",
    resolvedLabel: "已拍板",
    tone: "warn",
  },
  staged_action: {
    pendingLabel: "待执行动作",
    resolvedLabel: "已处理动作",
    tone: "warn",
  },
  plan_review: {
    pendingLabel: "待审方案",
    resolvedLabel: "已审阅",
    tone: "busy",
  },
  matter_completed: {
    pendingLabel: "待验收",
    resolvedLabel: "已验收",
    tone: "ready",
  },
};

function formatClockStamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}/${day} ${hh}:${mm}`;
}

function summarizePendingKinds(items: InboxItem[]): string {
  let decisions = 0;
  let stagedActions = 0;
  let plans = 0;
  let deliveries = 0;
  for (const item of items) {
    if (item.kind === "decision") decisions += 1;
    else if (item.kind === "staged_action") stagedActions += 1;
    else if (item.kind === "plan_review") plans += 1;
    else deliveries += 1;
  }
  const parts: string[] = [];
  if (decisions > 0) parts.push(`${decisions} 项待拍板`);
  if (stagedActions > 0) parts.push(`${stagedActions} 项待执行动作`);
  if (plans > 0) parts.push(`${plans} 份待审方案`);
  if (deliveries > 0) parts.push(`${deliveries} 项待验收`);
  return parts.join(" · ");
}

export function InboxView({
  pendingItems,
  agents,
  channels = [],
  externalChannelLinks = [],
  matters = [],
  onRefresh,
  onResolveApproval,
  onOpenMatter,
  onOpenChannel,
  onOpenLink,
}: {
  pendingItems: InboxItem[];
  agents: AgentProfile[];
  channels?: Channel[];
  externalChannelLinks?: ExternalChannelLink[];
  matters?: MatterSummary[];
  onRefresh: () => Promise<void> | void;
  onResolveApproval: (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<void> | void;
  onOpenMatter: (rootTaskId: string, opts?: { approvalId?: string; documentId?: string }) => void;
  onOpenChannel: (target: { channelId?: string; agentId?: string; approvalId?: string; documentId?: string }) => void;
  onOpenLink: (url: string) => void;
}) {
  const [filter, setFilter] = useState<InboxFilter>("pending");
  const [searchQuery, setSearchQuery] = useState("");
  const [allItems, setAllItems] = useState<InboxItem[]>(pendingItems);
  const [selectedId, setSelectedId] = useState<string>("");
  const [selectedGroupId, setSelectedGroupId] = useState<string>("");
  const [dismissing, setDismissing] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [previewArtifact, setPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [extraArtifactsByMatter, setExtraArtifactsByMatter] = useState<Record<string, Artifact[]>>({});
  const platformCaps = usePlatformCapabilities();

  const listRail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.inboxRailOpen",
  });
  const [inboxLayoutRef, inboxLayoutWidth] = useContainerWidth<HTMLDivElement>();

  const inboxPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: inboxLayoutWidth,
      centerMin: 400,
      left: {
        open: listRail.open,
        desired: listRail.width,
        min: 200,
        max: 420,
      },
    }),
    [inboxLayoutWidth, listRail.open, listRail.width],
  );

  const agentsById = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );
  const channelsById = useMemo(
    () => new Map(channels.map((c) => [c.id, c])),
    [channels],
  );
  const externalChannelLinksById = useMemo(
    () => new Map(externalChannelLinks.map((link) => [link.channelId, link])),
    [externalChannelLinks],
  );
  const mattersById = useMemo(
    () => new Map(matters.map((m) => [m.task.id, m])),
    [matters],
  );

  const resolveSource = useCallback(
    (item: InboxItem): InboxSourceMeta => resolveInboxItemSource(item, {
      channelsById,
      externalChannelLinksById,
      mattersById,
      agentsById,
    }),
    [agentsById, channelsById, externalChannelLinksById, mattersById],
  );

  useEffect(() => {
    if (filter !== "history") {
      setAllItems(pendingItems);
      return;
    }
    let active = true;
    void invoke<InboxItem[]>("agent_workspace_rpc", {
      method: "inbox_list",
      args: { includeResolved: true },
    })
      .then((list) => {
        if (active && Array.isArray(list)) setAllItems(list);
      })
      .catch(() => {
        if (active) setAllItems(pendingItems);
      });
    return () => { active = false; };
  }, [filter, pendingItems]);

  const tabItems = useMemo(() => {
    if (filter === "history") return allItems.filter((i) => i.status === "resolved");
    return allItems.filter((i) => i.status === "pending");
  }, [allItems, filter]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return tabItems;
    return tabItems.filter((item) => {
      const agentName = item.agentId ? (agentsById.get(item.agentId)?.name ?? "") : "";
      const source = resolveSource(item);
      return (
        item.title.toLowerCase().includes(q)
        || item.summary.toLowerCase().includes(q)
        || agentName.toLowerCase().includes(q)
        || source.fullLabel.toLowerCase().includes(q)
      );
    });
  }, [tabItems, searchQuery, agentsById, resolveSource]);

  const pendingGroups = useMemo<InboxPendingGroup[]>(() => {
    if (filter !== "pending") return [];
    return groupPendingInboxItems(filteredItems, {
      channelsById,
      externalChannelLinksById,
      mattersById,
      agentsById,
    });
  }, [filter, filteredItems, channelsById, externalChannelLinksById, mattersById, agentsById]);

  const selectedGroup = useMemo<InboxPendingGroup | null>(
    () => (filter === "pending"
      ? (pendingGroups.find((g) => g.id === selectedGroupId) ?? pendingGroups[0] ?? null)
      : null),
    [filter, pendingGroups, selectedGroupId],
  );

  const selected = useMemo<InboxItem | null>(() => {
    if (filter === "pending") {
      return selectedGroup?.items[0] ?? null;
    }
    return filteredItems.find((i) => i.id === selectedId) ?? filteredItems[0] ?? null;
  }, [filter, filteredItems, selectedGroup, selectedId]);

  const isMultiItemPendingGroup = Boolean(
    filter === "pending" && selectedGroup && selectedGroup.items.length > 1,
  );

  const selectedSource = useMemo(
    () => (filter === "pending"
      ? (selectedGroup?.source ?? null)
      : (selected ? resolveSource(selected) : null)),
    [filter, selected, selectedGroup, resolveSource],
  );

  const unreadDeliveries = useMemo(
    () => pendingItems.filter((item) => item.kind === "matter_completed" && item.status === "pending"),
    [pendingItems],
  );

  // If a completed matter has subtask artifacts not present directly on the root task result, load them via matter_xray.
  const activeDeliveryItem = useMemo(() => {
    if (isMultiItemPendingGroup && selectedGroup) {
      return selectedGroup.items.find((i) => i.kind === "matter_completed") ?? null;
    }
    return selected?.kind === "matter_completed" ? selected : null;
  }, [isMultiItemPendingGroup, selected, selectedGroup]);
  const selectedMatterId = activeDeliveryItem?.matter?.task.id;
  const selectedMatterArtifactCount = activeDeliveryItem?.matter?.artifactCount ?? 0;
  const selectedDirectArtifacts = activeDeliveryItem?.matter?.task.result?.artifacts ?? [];

  useEffect(() => {
    if (!selectedMatterId) return;
    if (selectedMatterArtifactCount <= selectedDirectArtifacts.length) return;
    if (extraArtifactsByMatter[selectedMatterId]) return;
    let active = true;
    void invoke<MatterXray>("agent_workspace_rpc", {
      method: "matter_xray",
      args: { taskId: selectedMatterId },
    })
      .then((xray) => {
        if (active && Array.isArray(xray?.artifacts)) {
          setExtraArtifactsByMatter((prev) => ({ ...prev, [selectedMatterId]: xray.artifacts }));
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [selectedMatterId, selectedMatterArtifactCount, selectedDirectArtifacts.length, extraArtifactsByMatter]);

  const selectedArtifacts = useMemo(() => {
    if (!selectedMatterId) return [];
    const merged = new Map<string, Artifact>();
    for (const art of selectedDirectArtifacts) merged.set(art.id, art);
    for (const art of extraArtifactsByMatter[selectedMatterId] ?? []) merged.set(art.id, art);
    return Array.from(merged.values());
  }, [selectedMatterId, selectedDirectArtifacts, extraArtifactsByMatter]);

  const handleCopyReport = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1500);
    } catch { /* ignore clipboard errors */ }
  };

  const handleDismiss = async (itemId: string) => {
    if (dismissing) return;
    setDismissing(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "inbox_dismiss",
        args: { itemId },
      });
      await onRefresh();
    } finally {
      setDismissing(false);
    }
  };

  const handleMarkAllDeliveriesRead = async () => {
    if (dismissing || unreadDeliveries.length === 0) return;
    setDismissing(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "inbox_dismiss",
        args: { itemIds: unreadDeliveries.map((i) => i.id) },
      });
      await onRefresh();
    } finally {
      setDismissing(false);
    }
  };

  const handleOpenCompletedMatter = (item: InboxItem, matterTaskId: string) => {
    if (item.status === "pending" && item.kind === "matter_completed") {
      void invoke("agent_workspace_rpc", {
        method: "inbox_dismiss",
        args: { itemId: item.id },
      }).then(() => onRefresh()).catch(() => {});
    }
    onOpenMatter(matterTaskId);
  };

  const handleJumpToSource = (item: InboxItem, source: InboxSourceMeta) => {
    if (!source.target) return;
    if (source.target.type === "task") {
      if (item.status === "pending" && item.kind === "matter_completed") {
        handleOpenCompletedMatter(item, source.target.rootTaskId);
      } else {
        onOpenMatter(source.target.rootTaskId, {
          approvalId: source.target.approvalId,
          documentId: source.target.documentId,
        });
      }
      return;
    }
    onOpenChannel(source.target);
  };

  const pendingBreakdown = useMemo(() => summarizePendingKinds(pendingItems), [pendingItems]);

  return (
    <div className="pp-view-shell">
      <DeskHeader
        leading={(
          <DeskListSidebarToggle
            open={listRail.open}
            onToggle={listRail.toggle}
            label="收件箱列表"
          />
        )}
        title="收件箱"
        actions={(
          <>
            {unreadDeliveries.length > 0 && (
              <Button
                variant="glass"
                disabled={dismissing}
                onClick={() => { void handleMarkAllDeliveriesRead(); }}
              >
                全部标为已读
              </Button>
            )}
            <Tooltip
              content="刷新"
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-topbar-icon-btn"
                  aria-label="刷新收件箱"
                  onClick={() => { void onRefresh(); }}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5L13.2 5.8" />
                    <path d="M13.2 2.8v3h-3" />
                  </svg>
                </button>
              )}
            />
          </>
        )}
      />

      <div ref={inboxLayoutRef} className="pp-inbox-layout">
        <DeskListSidebar
          open={listRail.open}
          width={inboxPaneLayout.leftWidth}
          minWidth={200}
          maxWidth={inboxPaneLayout.maxLeft}
          resizing={listRail.resizing}
          onResizeWidth={listRail.setWidth}
          onResetWidth={listRail.resetWidth}
          onResizingChange={listRail.setResizing}
          ariaLabel="收件箱列表"
          header={(
            <div className="pp-inbox-rail-controls">
              <div className="pp-inbox-segment" role="tablist" aria-label="筛选收件箱分类">
                {([
                  ["pending", "待处理", pendingItems.length],
                  ["history", "已处理", 0],
                ] as const).map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    className="pp-inbox-segment-btn"
                    aria-selected={filter === key}
                    onClick={() => setFilter(key)}
                  >
                    <span>{label}</span>
                    {count > 0 && <span className="pp-inbox-segment-count">{count}</span>}
                  </button>
                ))}
              </div>

              <label className="pp-chat-search">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                  <circle cx="7.2" cy="7.2" r="4.6" />
                  <path d="m10.7 10.7 2.8 2.8" />
                </svg>
                <input
                  type="text"
                  value={searchQuery}
                  aria-label="搜索收件箱"
                  placeholder="搜索事项或伙伴…"
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <Tooltip content="清空搜索" placement="down" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-chat-search-clear"
                      aria-label="清空搜索"
                      onClick={() => setSearchQuery("")}
                    >
                      ×
                    </button>
                  )} />
                )}
              </label>
            </div>
          )}
          footer={filter === "pending" && pendingBreakdown ? (
            <div className="pp-inbox-rail-summary">{pendingBreakdown}</div>
          ) : undefined}
        >
          {filter === "pending" ? (
            pendingGroups.length === 0 ? (
              <div className="pp-inbox-rail-empty">
                {searchQuery.trim() ? "未找到匹配的事项" : "暂无待处理事项"}
              </div>
            ) : (
              <div className="pp-inbox-rail-list">
                {pendingGroups.map((group) => {
                  const isSelected = selectedGroup?.id === group.id;
                  const meta = KIND_META[group.primaryKind];
                  const agent = group.agentId ? agentsById.get(group.agentId) : undefined;
                  const source = group.source;
                  const isMulti = group.items.length > 1;

                  if (!isMulti) {
                    const item = group.items[0]!;
                    const sourceShortLabel = source.kind === "partner_chat" && agent && source.name === agent.name
                      ? source.typeLabel
                      : source.fullLabel;
                    const cleanTitle = item.kind === "decision" && item.approval
                      ? formatApprovalDisplayTitle(item.approval, {
                          contextTitle: source.kind === "task" ? source.name : undefined,
                        })
                      : item.title.replace(/^(?:已交付|审阅计划)：\s*/, "");
                    const cleanSummary = extractReadableSummary(item.summary, 96);
                    return (
                      <button
                        key={group.id}
                        type="button"
                        className="pp-inbox-row"
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => setSelectedGroupId(group.id)}
                      >
                        <div className="pp-inbox-row-head">
                          <span className="pp-inbox-row-status" data-tone={meta.tone}>
                            <span className="pp-dot" data-state={meta.tone} />
                            <span>{meta.pendingLabel}</span>
                          </span>
                          <span className="pp-inbox-row-time">{formatRelativeDay(group.latestUpdatedAt)}</span>
                        </div>
                        <div className="pp-inbox-row-title">{cleanTitle}</div>
                        {cleanSummary && (
                          <div className="pp-inbox-row-excerpt">{cleanSummary}</div>
                        )}
                        <div className="pp-inbox-row-foot">
                          {agent && (
                            <span className="pp-inbox-row-agent">
                              <PartnerAvatar agent={agent} size="xs" fallbackLabel={agent.name.slice(0, 1)} />
                              <span>{agent.name}</span>
                            </span>
                          )}
                          <span
                            className="pp-inbox-row-source"
                            data-kind={source.kind}
                            title={`来源：${source.fullLabel}`}
                          >
                            <InboxSourceIcon kind={source.kind} />
                            <span>{sourceShortLabel}</span>
                          </span>
                        </div>
                      </button>
                    );
                  }

                  const groupBadgeText = group.decisionCount === group.items.length
                    ? "待拍板"
                    : group.planReviewCount === group.items.length
                      ? "待审方案"
                      : group.deliveryCount === group.items.length
                        ? "待验收"
                        : "待处理";
                  const rowTitle = source.name || agent?.name || source.fullLabel;
                  const sourceTypeTag = source.typeLabel;
                  const visiblePreviews = group.items.slice(0, 2);
                  const hiddenCount = group.items.length - visiblePreviews.length;

                  return (
                    <button
                      key={group.id}
                      type="button"
                      className="pp-inbox-row pp-inbox-row-group"
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => setSelectedGroupId(group.id)}
                    >
                      <div className="pp-inbox-row-head">
                        <span className="pp-inbox-row-status" data-tone={meta.tone}>
                          <span className="pp-dot" data-state={meta.tone} />
                          <span>{groupBadgeText}</span>
                          <span className="pp-inbox-row-count" data-tone={meta.tone}>
                            {group.items.length}
                          </span>
                        </span>
                        <span className="pp-inbox-row-time">{formatRelativeDay(group.latestUpdatedAt)}</span>
                      </div>
                      <div className="pp-inbox-row-title">{rowTitle}</div>
                      <div className="pp-inbox-group-previews">
                        {visiblePreviews.map((item, idx) => (
                          <div key={item.id} className="pp-inbox-group-preview-line">
                            <span className="pp-inbox-group-preview-idx">{idx + 1}.</span>
                            <span>{formatInboxItemCompactLabel(item, { contextTitle: source.kind === "task" ? source.name : undefined })}</span>
                          </div>
                        ))}
                        {hiddenCount > 0 && (
                          <div className="pp-inbox-group-preview-more">另有 {hiddenCount} 项待处理</div>
                        )}
                      </div>
                      <div className="pp-inbox-row-foot">
                        {agent && (
                          <span className="pp-inbox-row-agent">
                            <PartnerAvatar agent={agent} size="xs" fallbackLabel={agent.name.slice(0, 1)} />
                            <span>{agent.name}</span>
                          </span>
                        )}
                        <span
                          className="pp-inbox-row-source"
                          data-kind={source.kind}
                          title={`来源：${source.fullLabel}`}
                        >
                          <InboxSourceIcon kind={source.kind} />
                          <span>{sourceTypeTag}</span>
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )
          ) : filteredItems.length === 0 ? (
            <div className="pp-inbox-rail-empty">
              {searchQuery.trim()
                ? "未找到匹配的事项"
                : "暂无已处理记录"}
            </div>
          ) : (
            <div className="pp-inbox-rail-list">
              {filteredItems.map((item) => {
                const isSelected = selected?.id === item.id;
                const meta = KIND_META[item.kind];
                const agent = item.agentId ? agentsById.get(item.agentId) : undefined;
                const source = resolveSource(item);
                const sourceShortLabel = source.kind === "partner_chat" && agent && source.name === agent.name
                  ? source.typeLabel
                  : source.fullLabel;
                const isResolved = item.status === "resolved";
                const badgeLabel = isResolved ? meta.resolvedLabel : meta.pendingLabel;
                const cleanTitle = item.kind === "decision" && item.approval
                  ? formatApprovalDisplayTitle(item.approval, {
                      contextTitle: source.kind === "task" ? source.name : undefined,
                    })
                  : item.title.replace(/^(?:已交付|审阅计划)：\s*/, "");
                const cleanSummary = extractReadableSummary(item.summary, 96);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="pp-inbox-row"
                    aria-current={isSelected ? "true" : undefined}
                    data-resolved={isResolved || undefined}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <div className="pp-inbox-row-head">
                      <span className="pp-inbox-row-status" data-tone={isResolved ? "muted" : meta.tone}>
                        <span className="pp-dot" data-state={isResolved ? "offline" : meta.tone} />
                        <span>{badgeLabel}</span>
                      </span>
                      <span className="pp-inbox-row-time">{formatRelativeDay(item.updatedAt)}</span>
                    </div>
                    <div className="pp-inbox-row-title">{cleanTitle}</div>
                    {cleanSummary && (
                      <div className="pp-inbox-row-excerpt">{cleanSummary}</div>
                    )}
                    <div className="pp-inbox-row-foot">
                      {agent && (
                        <span className="pp-inbox-row-agent">
                          <PartnerAvatar agent={agent} size="xs" fallbackLabel={agent.name.slice(0, 1)} />
                          <span>{agent.name}</span>
                        </span>
                      )}
                      <span
                        className="pp-inbox-row-source"
                        data-kind={source.kind}
                        title={`来源：${source.fullLabel}`}
                      >
                        <InboxSourceIcon kind={source.kind} />
                        <span>{sourceShortLabel}</span>
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </DeskListSidebar>

        <section className="pp-inbox-stage" aria-label="收件箱详情">
          {!selected ? (
            <div className="pp-inbox-empty-stage">
              <div className="pp-inbox-empty-card">
                <div className="pp-inbox-empty-icon" aria-hidden="true">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4.5 12.5 6.8 5.8A2 2 0 0 1 8.7 4.5h6.6a2 2 0 0 1 1.9 1.3l2.3 6.7" />
                    <path d="M4.5 12.5h4.2l1.2 2.2h4.2l1.2-2.2h4.2v5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-5Z" />
                  </svg>
                </div>
                <div className="pp-inbox-empty-title">
                  {searchQuery.trim()
                    ? "没有匹配的记录"
                    : filter === "history"
                      ? "暂无已处理记录"
                      : "收件箱已清空"}
                </div>
                <p className="pp-inbox-empty-desc">
                  {searchQuery.trim()
                    ? "换个关键词试试，或清空搜索条件。"
                    : filter === "history"
                      ? "已拍板、已审阅或已验收的事项会归档在这里。"
                      : "伙伴完成交付或需要你确认时，会自动出现在这里。"}
                </p>
              </div>
            </div>
          ) : isMultiItemPendingGroup && selectedGroup ? (() => {
            const groupAgent = selectedGroup.agentId ? agentsById.get(selectedGroup.agentId) : undefined;
            const groupSource = selectedGroup.source;
            const leadItem = selectedGroup.items[0]!;
            const decisionItems = selectedGroup.items.filter((i) => i.kind === "decision" && i.approval);
            const planItems = selectedGroup.items.filter((i) => i.kind === "plan_review" && i.document);
            const deliveryItems = selectedGroup.items.filter((i) => i.kind === "matter_completed" && i.matter);

            return (
              <div className="pp-inbox-scroll">
                <div className="pp-inbox-article pp-inbox-group-article">
                  <header className="pp-inbox-doc-header">
                    <div className="pp-inbox-doc-eyebrow">
                      {selectedGroup.decisionCount > 0 && (
                        <span className="pp-inbox-kind-pill" data-tone="warn">
                          {selectedGroup.decisionCount} 项待拍板
                        </span>
                      )}
                      {selectedGroup.planReviewCount > 0 && (
                        <span className="pp-inbox-kind-pill" data-tone="busy">
                          {selectedGroup.planReviewCount} 份待审方案
                        </span>
                      )}
                      {selectedGroup.deliveryCount > 0 && (
                        <span className="pp-inbox-kind-pill" data-tone="ready">
                          {selectedGroup.deliveryCount} 项待验收
                        </span>
                      )}
                      <span className="pp-inbox-source-chip" data-kind={groupSource.kind} title={`来源：${groupSource.fullLabel}`}>
                        <InboxSourceIcon kind={groupSource.kind} />
                        <span>来源：{groupSource.fullLabel}</span>
                      </span>
                      {groupSource.target && (
                        <div className="pp-inbox-eyebrow-actions">
                          <Button
                            type="button"
                            variant="glass"
                            size="small"
                            onClick={() => handleJumpToSource(leadItem, groupSource)}
                          >
                            {groupSource.actionLabel} →
                          </Button>
                        </div>
                      )}
                    </div>

                    <div className="pp-inbox-group-title-row">
                      {groupAgent && (
                        <PartnerAvatar agent={groupAgent} size="sm" fallbackLabel={groupAgent.name.slice(0, 1)} />
                      )}
                      <div className="pp-inbox-group-title-copy">
                        <h2 className="pp-inbox-doc-title pp-inbox-group-title">{groupSource.name}</h2>
                        <div className="pp-inbox-group-sub">
                          同一会话共有 {selectedGroup.items.length} 项待处理，可在此逐条处理或前往原地查看上下文
                        </div>
                      </div>
                    </div>
                  </header>

                  {decisionItems.length > 0 && (
                    <div className="pp-inbox-group-stack" role="list" aria-label="同会话待拍板审批">
                      {decisionItems.map((item, idx) => {
                        const ap = item.approval!;
                        const apAgent = agentsById.get(ap.agentId);
                        const itemSource = resolveSource(item);
                        return (
                          <div key={item.id} className="pp-inbox-group-card-wrap" role="listitem">
                            <div className="pp-inbox-group-card-index-row">
                              <span className="pp-inbox-group-ordinal pp-mono">#{idx + 1}</span>
                              <span className="pp-inbox-group-card-stamp">{formatClockStamp(ap.createdAt)}</span>
                              {itemSource.target && (
                                <button
                                  type="button"
                                  className="pp-text-link pp-inbox-group-card-locate"
                                  onClick={() => handleJumpToSource(item, itemSource)}
                                >
                                  原地定位此条 →
                                </button>
                              )}
                            </div>
                            <DecisionCard
                              approval={ap}
                              agent={apAgent}
                              contextTitle={groupSource.kind === "task" ? groupSource.name : undefined}
                              onResolve={(id, status, chosenOptionId, note, extra) => onResolveApproval(id, status, chosenOptionId, note, extra)}
                              onOpenLink={onOpenLink}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {planItems.length > 0 && (
                    <div className="pp-inbox-group-stack" aria-label="同会话待审方案">
                      {planItems.map((item) => {
                        const doc = item.document!;
                        const itemSource = resolveSource(item);
                        return (
                          <div key={item.id} className="pp-inbox-group-plan-card">
                            <div className="pp-inbox-group-plan-head">
                              <span className="pp-inbox-kind-pill" data-tone="busy">待审方案</span>
                              <span className="pp-inbox-group-plan-title">{doc.title}</span>
                              {itemSource.target && (
                                <button
                                  type="button"
                                  className="pp-text-link pp-inbox-group-card-locate"
                                  onClick={() => handleJumpToSource(item, itemSource)}
                                >
                                  原地查看方案 →
                                </button>
                              )}
                            </div>
                            <DocumentSidebar
                              documents={[doc]}
                              activeDocId={doc.id}
                              agentsById={agentsById}
                              defaultChannelId={item.channelId}
                              defaultRootTaskId={item.rootTaskId}
                              embedded
                              onSelectDoc={() => {}}
                              onDocumentChanged={async (_doc: MatterDocument) => {
                                await onRefresh();
                              }}
                              onOpenLink={onOpenLink}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {deliveryItems.length > 0 && (
                    <div className="pp-inbox-group-stack" aria-label="同会话待验收交付">
                      {deliveryItems.map((item) => {
                        const matter = item.matter!;
                        const owner = agentsById.get(matter.ownerAgentId);
                        const ownerName = owner?.name ?? "伙伴";
                        const rawReport = matter.task.result?.text?.trim()
                          ? stripAgentDirectives(matter.task.result.text)
                          : "";
                        const reportMarkdown = rawReport || extractReadableSummary(matter.bossSummary, 400) || "伙伴已完成该任务。";
                        const deliveryArtifacts = matter.task.id === selectedMatterId
                          ? selectedArtifacts
                          : (matter.task.result?.artifacts ?? []);
                        return (
                          <article key={item.id} className="pp-inbox-group-delivery-card">
                            <div className="pp-inbox-group-plan-head">
                              <span className="pp-inbox-kind-pill" data-tone="ready">待验收</span>
                              <span className="pp-inbox-group-plan-title">{matter.task.title}</span>
                              <span className="pp-inbox-group-card-stamp">由 {ownerName} 交付</span>
                            </div>
                            <div className="pp-inbox-doc-body">
                              <AgentMarkdown text={reportMarkdown} incomplete={false} onOpenLink={onOpenLink} />
                            </div>
                            {deliveryArtifacts.length > 0 && (
                              <div className="agent-artifacts">
                                {deliveryArtifacts.map((art) => (
                                  <AgentArtifactCard
                                    key={art.id}
                                    artifact={art}
                                    inlineMedia
                                    onOpenPreview={setPreviewArtifact}
                                  />
                                ))}
                              </div>
                            )}
                            <StagedActionsPanel
                      matterId={matter.task.id}
                      signalOrigin={matter.signalOrigin}
                      compact
                      onOpenLink={onOpenLink}
                      onChanged={() => { void onRefresh(); }}
                    />
                    <WorkspaceDiffPanel taskId={matter.task.id} compact collapsible defaultCollapsed />
                            <div className="pp-inbox-action-btns" style={{ justifyContent: "flex-end" }}>
                              <Button
                                variant="glass"
                                size="small"
                                disabled={dismissing}
                                onClick={() => { void handleDismiss(item.id); }}
                              >
                                确认已阅
                              </Button>
                              <button
                                type="button"
                                className="pp-btn-primary"
                                onClick={() => handleOpenCompletedMatter(item, matter.task.id)}
                              >
                                进入任务继续沟通 →
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })() : selected.kind === "staged_action" && selected.stagedAction ? (() => {
            const act = selected.stagedAction;
            return (
              <div className="pp-inbox-scroll">
                <div className="pp-inbox-article">
                  <header className="pp-inbox-doc-header">
                    <div className="pp-inbox-doc-eyebrow">
                      <span className="pp-inbox-kind-pill" data-tone={selected.status === "pending" ? "warn" : "ready"}>
                        {selected.status === "pending" ? "待执行动作" : "已处理动作"}
                      </span>
                      {act.originUrl && (
                        <button
                          type="button"
                          onClick={() => onOpenLink ? onOpenLink(act.originUrl!) : window.open(act.originUrl, "_blank")}
                          style={{ background: "none", border: "none", color: "var(--accent)", cursor: "pointer", fontSize: 12 }}
                        >
                          查看原记录 ↗
                        </button>
                      )}
                    </div>
                    <h2 className="pp-inbox-doc-title">{act.title}</h2>
                  </header>
                  <StagedActionsPanel
                    standaloneAction={act}
                    onOpenLink={onOpenLink}
                    onChanged={() => { void onRefresh(); }}
                  />
                </div>
              </div>
            );
          })() : selected.kind === "plan_review" && selected.document ? (() => {
            const planAgent = selected.agentId ? agentsById.get(selected.agentId) : undefined;
            const isPendingPlan = selected.status === "pending";
            return (
              <div className="pp-inbox-doc-embed">
                {selectedSource && (
                  <div className="pp-inbox-source-bar">
                    <div className="pp-inbox-source-bar-left">
                      <span
                        className="pp-inbox-kind-pill"
                        data-tone={isPendingPlan ? "busy" : "muted"}
                      >
                        {isPendingPlan ? "待审方案" : "已审阅"}
                      </span>
                      {planAgent && (
                        <span className="pp-inbox-meta-actor">
                          <PartnerAvatar agent={planAgent} size="xs" fallbackLabel={planAgent.name.slice(0, 1)} />
                          <span>{planAgent.name}</span>
                        </span>
                      )}
                      <span className="pp-inbox-source-chip" data-kind={selectedSource.kind} title={`来源：${selectedSource.fullLabel}`}>
                        <InboxSourceIcon kind={selectedSource.kind} />
                        <span>来源：{selectedSource.fullLabel}</span>
                      </span>
                    </div>
                    {selectedSource.target && (
                      <Button
                        type="button"
                        variant="glass"
                        size="small"
                        onClick={() => handleJumpToSource(selected, selectedSource)}
                      >
                        {selectedSource.actionLabel} →
                      </Button>
                    )}
                  </div>
                )}
                <DocumentSidebar
                  documents={[selected.document]}
                  activeDocId={selected.document.id}
                  agentsById={agentsById}
                  defaultChannelId={selected.channelId}
                  defaultRootTaskId={selected.rootTaskId}
                  embedded
                  onSelectDoc={() => {}}
                  onDocumentChanged={async (_doc: MatterDocument) => {
                    await onRefresh();
                  }}
                  onOpenLink={onOpenLink}
                />
              </div>
            );
          })() : selected.kind === "decision" && selected.approval ? (() => {
            const approval = selected.approval;
            const agent = agentsById.get(approval.agentId);
            const isPending = approval.status === "pending";
            return (
              <>
                <div className="pp-inbox-scroll">
                  <div className="pp-inbox-article">
                    <header className="pp-inbox-doc-header">
                      <div className="pp-inbox-doc-eyebrow">
                        <span
                          className="pp-inbox-kind-pill"
                          data-tone={isPending ? "warn" : "muted"}
                        >
                          {isPending ? "待拍板" : approval.status === "approved" ? "已批准" : "已驳回"}
                        </span>
                        {selectedSource && (
                          <span className="pp-inbox-source-chip" data-kind={selectedSource.kind} title={`来源：${selectedSource.fullLabel}`}>
                            <InboxSourceIcon kind={selectedSource.kind} />
                            <span>来源：{selectedSource.fullLabel}</span>
                          </span>
                        )}
                        {!isPending && (
                          <span className="pp-inbox-doc-stamp">
                            {formatClockStamp(approval.resolvedAt ?? selected.updatedAt)}
                          </span>
                        )}
                        {selectedSource?.target && (
                          <div className="pp-inbox-eyebrow-actions">
                            {approval.actionKind === "browser_takeover" && isPending && (
                              <Button
                                type="button"
                                variant="glass"
                                size="small"
                                onClick={() => {
                                  const tabId = typeof approval.detail?.tabId === "string" ? approval.detail.tabId : undefined;
                                  window.dispatchEvent(new CustomEvent("keyline:open-browser-tab", {
                                    detail: {
                                      tabId,
                                      rootTaskId: approval.rootTaskId,
                                      taskId: approval.taskId,
                                      channelId: approval.channelId,
                                      agentId: approval.agentId,
                                    },
                                  }));
                                }}
                              >
                                前往内置浏览器
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="glass"
                              size="small"
                              onClick={() => handleJumpToSource(selected, selectedSource)}
                            >
                              {selectedSource.actionLabel} →
                            </Button>
                          </div>
                        )}
                      </div>
                      {!isPending && (
                        <>
                          <h2 className="pp-inbox-doc-title">
                            {formatApprovalDisplayTitle(approval, {
                              contextTitle: selectedSource?.kind === "task" ? selectedSource.name : undefined,
                            })}
                          </h2>
                          {agent && (
                            <div className="pp-inbox-doc-meta">
                              <span className="pp-inbox-meta-actor">
                                <PartnerAvatar agent={agent} size="xs" fallbackLabel={agent.name.slice(0, 1)} />
                                <span>{agent.name}</span>
                              </span>
                            </div>
                          )}
                        </>
                      )}
                    </header>

                    {isPending ? (
                      <DecisionCard
                        approval={approval}
                        agent={agent}
                        contextTitle={selectedSource?.kind === "task" ? selectedSource.name : undefined}
                        onResolve={(id, status, chosenOptionId, note, extra) => onResolveApproval(id, status, chosenOptionId, note, extra)}
                        onOpenLink={onOpenLink}
                      />
                    ) : (
                      <div className="pp-inbox-resolved-body" data-keyline-selectable="">
                        {approval.summary && (
                          <p className="pp-decision-summary">
                            <ApprovalRichText text={stripAgentDirectives(approval.summary)} onOpenLink={onOpenLink} />
                          </p>
                        )}
                        <ApprovalDetailBlock approval={approval} onOpenLink={onOpenLink} />
                        {approval.chosenOptionId && (() => {
                          const chosen = approval.options?.find((opt) => opt.id === approval.chosenOptionId);
                          const secretCopy = approval.actionKind === "secret_input"
                            ? getSecretInputCopy(
                                extractApprovalDetailSummary(approval).secretInput?.targetKind ?? "keychain_generic",
                                platformCaps.platform,
                              )
                            : undefined;
                          const fallbackLabel = approval.chosenOptionId === "secret_saved"
                            ? (secretCopy?.resolvedLabel ?? "已安全保存凭据")
                            : approval.chosenOptionId === "cancel" && approval.actionKind === "secret_input"
                              ? (secretCopy?.cancelLabel ?? "暂不配置")
                              : approval.chosenOptionId === "approve_and_auto_send"
                                ? "批准并以后自动发送"
                                : approval.chosenOptionId === "approve_send"
                                  ? "批准发送"
                                  : approval.chosenOptionId === "reject"
                                    ? "取消发送"
                                    : undefined;
                          const label = chosen?.label ?? fallbackLabel;
                          return label ? (
                            <div className="pp-inbox-resolution-note">
                              <span className="pp-inbox-section-kicker">已选方案</span>
                              <p>{label}</p>
                            </div>
                          ) : null;
                        })()}
                        {approval.decisionNote && (
                          <div className="pp-inbox-resolution-note">
                            <span className="pp-inbox-section-kicker">
                              {approval.actionKind === "external_send" && approval.status === "approved"
                                ? "实际发送正文"
                                : "补充说明"}
                            </span>
                            <p><ApprovalRichText text={approval.decisionNote} onOpenLink={onOpenLink} /></p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {!isPending && selectedSource?.target && (
                  <footer className="pp-inbox-action-bar">
                    <div className="pp-inbox-action-inner">
                      <span className="pp-inbox-action-meta">已完成决策 · 来源：{selectedSource.fullLabel}</span>
                      <div className="pp-inbox-action-btns">
                        <button
                          type="button"
                          className="pp-btn-primary"
                          onClick={() => handleJumpToSource(selected, selectedSource)}
                        >
                          {selectedSource.actionLabel} →
                        </button>
                      </div>
                    </div>
                  </footer>
                )}
              </>
            );
          })() : selected.kind === "matter_completed" && selected.matter ? (() => {
            const matter = selected.matter;
            const owner = agentsById.get(matter.ownerAgentId);
            const ownerName = owner?.name ?? "伙伴";
            const startedAt = matter.task.createdAt;
            const finishedAt = matter.task.finishedAt ?? matter.task.updatedAt;
            const durationMs = finishedAt > startedAt ? finishedAt - startedAt : 0;
            const rawReport = matter.task.result?.text?.trim()
              ? stripAgentDirectives(matter.task.result.text)
              : "";
            const reportMarkdown = rawReport || extractReadableSummary(matter.bossSummary, 400) || "伙伴已完成该任务。";
            const isPending = selected.status === "pending";

            return (
              <>
                <div className="pp-inbox-scroll">
                  <article className="pp-inbox-article" aria-label={matter.task.title}>
                    <header className="pp-inbox-doc-header">
                      <div className="pp-inbox-doc-eyebrow">
                        <span
                          className="pp-inbox-kind-pill"
                          data-tone={isPending ? "ready" : "muted"}
                        >
                          {isPending ? "待验收" : "已验收"}
                        </span>
                        {selectedSource && (
                          <span className="pp-inbox-source-chip" data-kind={selectedSource.kind} title={`来源：${selectedSource.fullLabel}`}>
                            <InboxSourceIcon kind={selectedSource.kind} />
                            <span>来源：{selectedSource.fullLabel}</span>
                          </span>
                        )}
                        <div className="pp-inbox-eyebrow-actions">
                          <Tooltip
                            content={copiedId === selected.id ? "已复制" : "复制汇报正文"}
                            placement="down"
                            renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-msg-action-btn pp-msg-icon-btn"
                                data-copied={copiedId === selected.id || undefined}
                                aria-label={copiedId === selected.id ? "已复制" : "复制汇报正文"}
                                onClick={() => { void handleCopyReport(selected.id, reportMarkdown); }}
                              >
                                <CopyActionIcon copied={copiedId === selected.id} />
                              </button>
                            )}
                          />
                          <Button
                            type="button"
                            variant="glass"
                            size="small"
                            onClick={() => handleOpenCompletedMatter(selected, matter.task.id)}
                          >
                            前往任务 →
                          </Button>
                        </div>
                      </div>

                      <h2 className="pp-inbox-doc-title">{matter.task.title}</h2>

                      <div className="pp-inbox-doc-meta">
                        <span className="pp-inbox-meta-actor">
                          <PartnerAvatar agent={owner} size="xs" fallbackLabel={ownerName.slice(0, 1)} />
                          <span>{ownerName}</span>
                        </span>
                        <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                        <span>完成于 {formatClockStamp(finishedAt)}</span>
                        {durationMs > 0 && (
                          <>
                            <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                            <span className="pp-mono">耗时 {formatDurationMs(durationMs)}</span>
                          </>
                        )}
                        {matter.progressTotal > 1 && (
                          <>
                            <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                            <span className="pp-mono">协作 {matter.progressDone}/{matter.progressTotal} 步</span>
                          </>
                        )}
                        {selectedArtifacts.length > 0 && (
                          <>
                            <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                            <span>{selectedArtifacts.length} 个交付文件</span>
                          </>
                        )}
                      </div>
                    </header>

                    <div className="pp-inbox-doc-body">
                      <AgentMarkdown text={reportMarkdown} incomplete={false} onOpenLink={onOpenLink} />
                    </div>

                    {selectedArtifacts.length > 0 && (
                      <section className="pp-inbox-artifacts-section" aria-label="交付文件">
                        <div className="pp-inbox-section-kicker">
                          交付文件（{selectedArtifacts.length}）
                        </div>
                        <div className="agent-artifacts">
                          {selectedArtifacts.map((art) => (
                            <AgentArtifactCard
                              key={art.id}
                              artifact={art}
                              inlineMedia
                              onOpenPreview={setPreviewArtifact}
                            />
                          ))}
                        </div>
                      </section>
                    )}

                    <StagedActionsPanel
                      matterId={matter.task.id}
                      signalOrigin={matter.signalOrigin}
                      compact
                      onOpenLink={onOpenLink}
                      onChanged={() => { void onRefresh(); }}
                    />
                    <WorkspaceDiffPanel taskId={matter.task.id} compact collapsible defaultCollapsed />
                  </article>
                </div>

                <footer className="pp-inbox-action-bar">
                  <div className="pp-inbox-action-inner">
                    <span className="pp-inbox-action-meta">
                      {isPending
                        ? (selectedArtifacts.length > 0 ? `含 ${selectedArtifacts.length} 个交付文件` : `由 ${ownerName} 交付`)
                        : "已标记已阅归档"}
                    </span>
                    <div className="pp-inbox-action-btns">
                      {isPending && (
                        <Button
                          variant="glass"
                          disabled={dismissing}
                          onClick={() => { void handleDismiss(selected.id); }}
                        >
                          确认已阅
                        </Button>
                      )}
                      <button
                        type="button"
                        className="pp-btn-primary"
                        onClick={() => handleOpenCompletedMatter(selected, matter.task.id)}
                      >
                        {isPending ? "进入任务继续沟通 →" : "查看任务详情 →"}
                      </button>
                    </div>
                  </div>
                </footer>
              </>
            );
          })() : (
            <>
              <div className="pp-inbox-scroll">
                <div className="pp-inbox-article">
                  <header className="pp-inbox-doc-header">
                    {selectedSource && (
                      <div className="pp-inbox-doc-eyebrow">
                        <span className="pp-inbox-source-chip" data-kind={selectedSource.kind} title={`来源：${selectedSource.fullLabel}`}>
                          <InboxSourceIcon kind={selectedSource.kind} />
                          <span>来源：{selectedSource.fullLabel}</span>
                        </span>
                        {selectedSource.target && (
                          <div className="pp-inbox-eyebrow-actions">
                            <Button
                              type="button"
                              variant="glass"
                              size="small"
                              onClick={() => handleJumpToSource(selected, selectedSource)}
                            >
                              {selectedSource.actionLabel} →
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                    <h2 className="pp-inbox-doc-title" data-keyline-selectable="">{selected.title}</h2>
                  </header>
                  <p className="pp-decision-summary" data-keyline-selectable="">
                    <ApprovalRichText text={stripAgentDirectives(selected.summary)} onOpenLink={onOpenLink} />
                  </p>
                </div>
              </div>
              {selectedSource?.target && (
                <footer className="pp-inbox-action-bar">
                  <div className="pp-inbox-action-inner">
                    <span className="pp-inbox-action-meta">来源：{selectedSource.fullLabel}</span>
                    <div className="pp-inbox-action-btns">
                      <button
                        type="button"
                        className="pp-btn-primary"
                        onClick={() => handleJumpToSource(selected, selectedSource)}
                      >
                        {selectedSource.actionLabel} →
                      </button>
                    </div>
                  </div>
                </footer>
              )}
            </>
          )}
        </section>
      </div>

      {previewArtifact && (
        <Modal
          open
          className="agent-artifact-modal agent-preview-modal"
          title={previewArtifact.name}
          onCancel={() => setPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            artifact={previewArtifact}
            onClose={() => setPreviewArtifact(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
    </div>
  );
}
