import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import { useI18n, tr } from "../shared/i18n";
import type {
  AgentProfile, Artifact, Channel, ExternalChannelLink, InboxItem, InboxItemKind, MatterDocument, MatterSummary, MatterXray,
} from "../../packages/agent/protocol.ts";
import { extractReadableSummary, stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";
import { formatDurationMs } from "../shared/matter-dag-layout";
import {
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  formatInboxItemCompactLabel,
  formatResolvedApprovalOptionLabel,
  groupPendingInboxItems,
  isCustomDecisionOptionId,
  resolveInboxItemSource,
  type ApprovalResolveExtra,
  type ApprovalResolveOutcome,
  type InboxPendingGroup,
  type InboxSourceKind,
  type InboxSourceMeta,
} from "../shared/approval-presentation";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { AgentArtifactList, AgentArtifactPreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import { browserLinkHref } from "./browser-links";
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
import { MatterTriggerSource } from "./MatterTriggerSource";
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

function getKindMeta(kind: InboxItemKind): {
  pendingLabel: string;
  resolvedLabel: string;
  tone: "warn" | "busy" | "ready";
} {
  switch (kind) {
    case "decision":
      return {
        pendingLabel: tr("待拍板", "Needs Decision"),
        resolvedLabel: tr("已拍板", "Decided"),
        tone: "warn",
      };
    case "staged_action":
      return {
        pendingLabel: tr("待执行动作", "Staged Action"),
        resolvedLabel: tr("已处理动作", "Action Handled"),
        tone: "warn",
      };
    case "plan_review":
      return {
        pendingLabel: tr("待审方案", "Plan Review"),
        resolvedLabel: tr("已审阅", "Reviewed"),
        tone: "busy",
      };
    case "matter_completed":
      return {
        pendingLabel: tr("待验收", "Pending Review"),
        resolvedLabel: tr("已验收", "Accepted"),
        tone: "ready",
      };
  }
}

function formatClockStamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return tr("今天 {time}", "Today {time}", { time: `${hh}:${mm}` });
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}/${day} ${hh}:${mm}`;
}

function summarizePendingKinds(items: InboxItem[]): string {
  let decisions = 0;
  let stagedActions = 0;
  let deliveries = 0;
  for (const item of items) {
    if (item.kind === "plan_review") continue;
    if (item.kind === "decision") decisions += 1;
    else if (item.kind === "staged_action") stagedActions += 1;
    else deliveries += 1;
  }
  const parts: string[] = [];
  if (decisions > 0) {
    parts.push(tr("{count} 项待拍板", decisions === 1 ? "1 needs decision" : "{count} need decision", { count: decisions }));
  }
  if (stagedActions > 0) {
    parts.push(tr("{count} 项待执行动作", stagedActions === 1 ? "1 staged action" : "{count} staged actions", { count: stagedActions }));
  }
  if (deliveries > 0) {
    parts.push(tr("{count} 项待验收", "{count} pending review", { count: deliveries }));
  }
  return parts.join(" · ");
}

export function InboxView({
  pendingItems,
  agents,
  channels = [],
  sideChatChannels = [],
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
  sideChatChannels?: Channel[];
  externalChannelLinks?: ExternalChannelLink[];
  matters?: MatterSummary[];
  onRefresh: () => Promise<void> | void;
  onResolveApproval: (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onOpenMatter: (rootTaskId: string, opts?: { approvalId?: string; documentId?: string; sideChatChannelId?: string }) => void;
  onOpenChannel: (target: { channelId?: string; agentId?: string; approvalId?: string; documentId?: string }) => void;
  onOpenLink: (url: string) => void;
}) {
  const { tr: t, locale } = useI18n();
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
  const channelsById = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const c of channels) map.set(c.id, c);
    for (const sc of sideChatChannels) map.set(sc.id, sc);
    return map;
  }, [channels, sideChatChannels]);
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
    [agentsById, channelsById, externalChannelLinksById, mattersById, locale],
  );

  const visiblePendingItems = useMemo(
    () => pendingItems.filter((i) => i.kind !== "plan_review"),
    [pendingItems],
  );

  useEffect(() => {
    if (filter !== "history") {
      setAllItems(visiblePendingItems);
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
        if (active) setAllItems(visiblePendingItems);
      });
    return () => { active = false; };
  }, [filter, visiblePendingItems]);

  const tabItems = useMemo(() => {
    const visible = allItems.filter((i) => i.kind !== "plan_review");
    if (filter === "history") return visible.filter((i) => i.status === "resolved");
    return visible.filter((i) => i.status === "pending");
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
  }, [filter, filteredItems, channelsById, externalChannelLinksById, mattersById, agentsById, locale]);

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
          ...(source.target.sideChatChannelId ? { sideChatChannelId: source.target.sideChatChannelId } : {}),
        });
      }
      return;
    }
    onOpenChannel(source.target);
  };

  const pendingBreakdown = useMemo(() => summarizePendingKinds(visiblePendingItems), [visiblePendingItems, locale]);

  return (
    <div className="pp-view-shell">
      <DeskHeader
        leading={(
          <DeskListSidebarToggle
            open={listRail.open}
            onToggle={listRail.toggle}
            label={t("收件箱列表", "Inbox list")}
          />
        )}
        title={t("收件箱", "Inbox")}
        actions={(
          <>
            {unreadDeliveries.length > 0 && (
              <Button
                variant="glass"
                disabled={dismissing}
                onClick={() => { void handleMarkAllDeliveriesRead(); }}
              >
                {t("全部标为已读", "Mark All Read")}
              </Button>
            )}
            <Tooltip
              content={t("刷新", "Refresh")}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-topbar-icon-btn"
                  aria-label={t("刷新收件箱", "Refresh inbox")}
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
          onRequestClose={() => listRail.setOpen(false)}
          ariaLabel={t("收件箱列表", "Inbox list")}
          header={(
            <div className="pp-inbox-rail-controls">
              <div className="pp-inbox-segment" role="tablist" aria-label={t("筛选收件箱分类", "Filter inbox category")}>
                {([
                  ["pending", t("待处理", "Pending"), visiblePendingItems.length],
                  ["history", t("已处理", "Handled"), 0],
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
                  aria-label={t("搜索收件箱", "Search inbox")}
                  placeholder={t("搜索事项或伙伴…", "Search Matters or Partners…")}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <Tooltip content={t("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-chat-search-clear"
                      aria-label={t("清空搜索", "Clear search")}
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
                {searchQuery.trim()
                  ? t("未找到匹配的事项", "No matching Matters found")
                  : t("暂无待处理事项", "No pending Matters")}
              </div>
            ) : (
              <div className="pp-inbox-rail-list">
                {pendingGroups.map((group) => {
                  const isSelected = selectedGroup?.id === group.id;
                  const meta = getKindMeta(group.primaryKind);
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
                            title={t("来源：{source}", "Source: {source}", { source: source.fullLabel })}
                          >
                            <InboxSourceIcon kind={source.kind} />
                            <span>{sourceShortLabel}</span>
                          </span>
                        </div>
                      </button>
                    );
                  }

                  const groupBadgeText = group.decisionCount === group.items.length
                    ? t("待拍板", "Needs Decision")
                    : group.planReviewCount === group.items.length
                      ? t("待审方案", "Plan Review")
                      : group.deliveryCount === group.items.length
                        ? t("待验收", "Pending Review")
                        : t("待处理", "Pending");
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
                          <div className="pp-inbox-group-preview-more">
                            {t("另有 {count} 项待处理", hiddenCount === 1 ? "+1 more pending" : "+{count} more pending", {
                              count: hiddenCount,
                            })}
                          </div>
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
                          title={t("来源：{source}", "Source: {source}", { source: source.fullLabel })}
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
                ? t("未找到匹配的事项", "No matching Matters found")
                : t("暂无已处理记录", "No handled items yet")}
            </div>
          ) : (
            <div className="pp-inbox-rail-list">
              {filteredItems.map((item) => {
                const isSelected = selected?.id === item.id;
                const meta = getKindMeta(item.kind);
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
                        title={t("来源：{source}", "Source: {source}", { source: source.fullLabel })}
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

        <section className="pp-inbox-stage" aria-label={t("收件箱详情", "Inbox details")}>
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
                    ? t("没有匹配的记录", "No matching items")
                    : filter === "history"
                      ? t("暂无已处理记录", "No handled items yet")
                      : t("收件箱已清空", "Inbox Zero")}
                </div>
                <p className="pp-inbox-empty-desc">
                  {searchQuery.trim()
                    ? t("换个关键词试试，或清空搜索条件。", "Try a different keyword or clear the search filter.")
                    : filter === "history"
                      ? t("已拍板或已验收的事项会归档在这里。", "Decided and accepted Matters are archived here.")
                      : t("伙伴完成交付或需要你确认时，会自动出现在这里。", "When Partners finish deliverables or need your confirmation, they will appear here automatically.")}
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
                          {t("{count} 项待拍板", selectedGroup.decisionCount === 1 ? "1 Needs Decision" : "{count} Need Decision", {
                            count: selectedGroup.decisionCount,
                          })}
                        </span>
                      )}
                      {selectedGroup.planReviewCount > 0 && (
                        <span className="pp-inbox-kind-pill" data-tone="busy">
                          {t("{count} 份待审方案", selectedGroup.planReviewCount === 1 ? "1 Plan Review" : "{count} Plan Reviews", {
                            count: selectedGroup.planReviewCount,
                          })}
                        </span>
                      )}
                      {selectedGroup.deliveryCount > 0 && (
                        <span className="pp-inbox-kind-pill" data-tone="ready">
                          {t("{count} 项待验收", "{count} Pending Review", {
                            count: selectedGroup.deliveryCount,
                          })}
                        </span>
                      )}
                      <span
                        className="pp-inbox-source-chip"
                        data-kind={groupSource.kind}
                        title={t("来源：{source}", "Source: {source}", { source: groupSource.fullLabel })}
                      >
                        <InboxSourceIcon kind={groupSource.kind} />
                        <span>{t("来源：{source}", "Source: {source}", { source: groupSource.fullLabel })}</span>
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
                          {t(
                            "同一会话共有 {count} 项待处理，可在此逐条处理或前往原地查看上下文",
                            "{count} pending items in this conversation. Handle them here or jump to the original context.",
                            { count: selectedGroup.items.length },
                          )}
                        </div>
                      </div>
                    </div>
                  </header>

                  {decisionItems.length > 0 && (
                    <div className="pp-inbox-group-stack" role="list" aria-label={t("同会话待拍板审批", "Pending decisions in this conversation")}>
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
                                  {t("原地定位此条 →", "Jump to item →")}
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
                    <div className="pp-inbox-group-stack" aria-label={t("同会话待审方案", "Plans pending review in this conversation")}>
                      {planItems.map((item) => {
                        const doc = item.document!;
                        const itemSource = resolveSource(item);
                        return (
                          <div key={item.id} className="pp-inbox-group-plan-card">
                            <div className="pp-inbox-group-plan-head">
                              <span className="pp-inbox-kind-pill" data-tone="busy">{t("待审方案", "Plan Review")}</span>
                              <span className="pp-inbox-group-plan-title">{doc.title}</span>
                              {itemSource.target && (
                                <button
                                  type="button"
                                  className="pp-text-link pp-inbox-group-card-locate"
                                  onClick={() => handleJumpToSource(item, itemSource)}
                                >
                                  {t("原地查看方案 →", "View plan in context →")}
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
                    <div className="pp-inbox-group-stack" aria-label={t("同会话待验收交付", "Deliverables pending review in this conversation")}>
                      {deliveryItems.map((item) => {
                        const matter = item.matter!;
                        const owner = agentsById.get(matter.ownerAgentId);
                        const ownerName = owner?.name ?? t("伙伴", "Partner");
                        const rawReport = matter.task.result?.text?.trim()
                          ? stripAgentDirectives(matter.task.result.text)
                          : "";
                        const reportMarkdown =
                          rawReport
                          || extractReadableSummary(matter.bossSummary, 400)
                          || t("伙伴已完成该任务。", "The Partner has completed this task.");
                        const deliveryArtifacts = matter.task.id === selectedMatterId
                          ? selectedArtifacts
                          : (matter.task.result?.artifacts ?? []);
                        return (
                          <article key={item.id} className="pp-inbox-group-delivery-card">
                            <div className="pp-inbox-group-plan-head">
                              <span className="pp-inbox-kind-pill" data-tone="ready">{t("待验收", "Pending Review")}</span>
                              <span className="pp-inbox-group-plan-title">{matter.task.title}</span>
                              <span className="pp-inbox-group-card-stamp">
                                {t("由 {name} 交付", "Delivered by {name}", { name: ownerName })}
                              </span>
                            </div>
                            <div className="pp-inbox-doc-body">
                              <AgentMarkdown text={reportMarkdown} incomplete={false} onOpenLink={onOpenLink} />
                            </div>
                            {deliveryArtifacts.length > 0 && (
                              <AgentArtifactList
                                artifacts={deliveryArtifacts}
                                inlineMedia
                                onOpenPreview={setPreviewArtifact}
                              />
                            )}
                            {(matter.signalOrigin || matter.automationOrigin) && (
                              <MatterTriggerSource
                                key={matter.task.id}
                                origin={matter.signalOrigin}
                                automation={matter.automationOrigin}
                                fallbackTitle={matter.task.title}
                                onOpenLink={onOpenLink}
                                onChanged={() => { void onRefresh(); }}
                              />
                            )}
                            <StagedActionsPanel
                              matterId={matter.task.id}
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
                                {t("确认已阅", "Mark as Read")}
                              </Button>
                              <button
                                type="button"
                                className="pp-btn-primary"
                                onClick={() => handleOpenCompletedMatter(item, matter.task.id)}
                              >
                                {t("进入任务继续沟通 →", "Open Task to Continue →")}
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
                        {selected.status === "pending"
                          ? t("待执行动作", "Staged Action")
                          : t("已处理动作", "Action Handled")}
                      </span>
                      {act.originUrl && (
                        <button
                          type="button"
                          className="pp-auto-inline-link"
                          data-browser-link-href={browserLinkHref(act.originUrl)}
                          onClick={() => onOpenLink ? onOpenLink(act.originUrl!) : window.open(act.originUrl, "_blank")}
                        >
                          {t("查看原记录 ↗", "View Source Record ↗")}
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
                        {isPendingPlan ? t("待审方案", "Plan Review") : t("已审阅", "Reviewed")}
                      </span>
                      {planAgent && (
                        <span className="pp-inbox-meta-actor">
                          <PartnerAvatar agent={planAgent} size="xs" fallbackLabel={planAgent.name.slice(0, 1)} />
                          <span>{planAgent.name}</span>
                        </span>
                      )}
                      <span
                        className="pp-inbox-source-chip"
                        data-kind={selectedSource.kind}
                        title={t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}
                      >
                        <InboxSourceIcon kind={selectedSource.kind} />
                        <span>{t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}</span>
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
                          {isPending
                            ? t("待拍板", "Needs Decision")
                            : approval.status === "approved"
                              ? t("已批准", "Approved")
                              : t("已驳回", "Rejected")}
                        </span>
                        {selectedSource && (
                          <span
                            className="pp-inbox-source-chip"
                            data-kind={selectedSource.kind}
                            title={t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}
                          >
                            <InboxSourceIcon kind={selectedSource.kind} />
                            <span>{t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}</span>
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
                                {t("前往内置浏览器", "Open Built-in Browser")}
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
                        {(() => {
                          const resolvedMeta = extractApprovalDetailSummary(approval);
                          const hasStructuredUploadManifest = Boolean(resolvedMeta.browserFileUpload?.files.length);
                          return (
                            <>
                              {resolvedMeta.recommendation && (
                                <div className="pp-decision-recommendation">
                                  <span className="pp-decision-rec-kicker">{t("推荐建议", "Recommendation")}</span>
                                  <span className="pp-decision-rec-text">
                                    <ApprovalRichText text={resolvedMeta.recommendation} onOpenLink={onOpenLink} />
                                  </span>
                                </div>
                              )}
                              {approval.summary && !hasStructuredUploadManifest && (
                                <p className="pp-decision-summary">
                                  <ApprovalRichText text={stripAgentDirectives(approval.summary)} onOpenLink={onOpenLink} />
                                </p>
                              )}
                              <ApprovalDetailBlock approval={approval} meta={resolvedMeta} onOpenLink={onOpenLink} />
                            </>
                          );
                        })()}
                        {approval.chosenOptionId && (() => {
                          const label = formatResolvedApprovalOptionLabel(approval, platformCaps.platform);
                          return label ? (
                            <div className="pp-inbox-resolution-note">
                              <span className="pp-inbox-section-kicker">{t("已选方案", "Selected Option")}</span>
                              <p>{label}</p>
                            </div>
                          ) : null;
                        })()}
                        {approval.decisionNote && (
                          <div className="pp-inbox-resolution-note">
                            <span className="pp-inbox-section-kicker">
                              {isCustomDecisionOptionId(approval.chosenOptionId)
                                ? t("自定义指示内容", "Custom Instruction")
                                : approval.actionKind === "external_send" && approval.status === "approved"
                                  ? t("实际发送正文", "Sent Message Body")
                                  : t("补充说明", "Additional Note")}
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
                      <span className="pp-inbox-action-meta">
                        {t("已完成决策 · 来源：{source}", "Decision completed · Source: {source}", {
                          source: selectedSource.fullLabel,
                        })}
                      </span>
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
            const ownerName = owner?.name ?? t("伙伴", "Partner");
            const startedAt = matter.task.createdAt;
            const finishedAt = matter.task.finishedAt ?? matter.task.updatedAt;
            const durationMs = finishedAt > startedAt ? finishedAt - startedAt : 0;
            const rawReport = matter.task.result?.text?.trim()
              ? stripAgentDirectives(matter.task.result.text)
              : "";
            const reportMarkdown =
              rawReport
              || extractReadableSummary(matter.bossSummary, 400)
              || t("伙伴已完成该任务。", "The Partner has completed this task.");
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
                          {isPending ? t("待验收", "Pending Review") : t("已验收", "Accepted")}
                        </span>
                        {selectedSource && (
                          <span
                            className="pp-inbox-source-chip"
                            data-kind={selectedSource.kind}
                            title={t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}
                          >
                            <InboxSourceIcon kind={selectedSource.kind} />
                            <span>{t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}</span>
                          </span>
                        )}
                        <div className="pp-inbox-eyebrow-actions">
                          <Tooltip
                            content={copiedId === selected.id ? t("已复制", "Copied") : t("复制汇报正文", "Copy report body")}
                            placement="down"
                            renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-msg-action-btn pp-msg-icon-btn"
                                data-copied={copiedId === selected.id || undefined}
                                aria-label={copiedId === selected.id ? t("已复制", "Copied") : t("复制汇报正文", "Copy report body")}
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
                            {t("前往任务 →", "Open Task →")}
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
                        <span>{t("完成于 {time}", "Completed {time}", { time: formatClockStamp(finishedAt) })}</span>
                        {durationMs > 0 && (
                          <>
                            <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                            <span className="pp-mono">
                              {t("耗时 {duration}", "Duration {duration}", { duration: formatDurationMs(durationMs) })}
                            </span>
                          </>
                        )}
                        {matter.progressTotal > 1 && (
                          <>
                            <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                            <span className="pp-mono">
                              {t("协作 {done}/{total} 步", "Collaborated {done}/{total} steps", {
                                done: matter.progressDone,
                                total: matter.progressTotal,
                              })}
                            </span>
                          </>
                        )}
                        {selectedArtifacts.length > 0 && (
                          <>
                            <span className="pp-inbox-meta-sep" aria-hidden="true">·</span>
                            <span>
                              {t(
                                "{count} 个交付文件",
                                selectedArtifacts.length === 1 ? "1 deliverable file" : "{count} deliverable files",
                                { count: selectedArtifacts.length },
                              )}
                            </span>
                          </>
                        )}
                      </div>
                    </header>

                    <div className="pp-inbox-doc-body">
                      <AgentMarkdown text={reportMarkdown} incomplete={false} onOpenLink={onOpenLink} />
                    </div>

                    {selectedArtifacts.length > 0 && (
                      <section className="pp-inbox-artifacts-section" aria-label={t("交付文件", "Deliverable files")}>
                        <div className="pp-inbox-section-kicker">
                          {t("交付文件（{count}）", "Deliverable Files ({count})", { count: selectedArtifacts.length })}
                        </div>
                        <AgentArtifactList
                          artifacts={selectedArtifacts}
                          inlineMedia
                          onOpenPreview={setPreviewArtifact}
                        />
                      </section>
                    )}

                    {(matter.signalOrigin || matter.automationOrigin) && (
                      <MatterTriggerSource
                        key={matter.task.id}
                        origin={matter.signalOrigin}
                        automation={matter.automationOrigin}
                        fallbackTitle={matter.task.title}
                        onOpenLink={onOpenLink}
                        onChanged={() => { void onRefresh(); }}
                      />
                    )}
                    <StagedActionsPanel
                      matterId={matter.task.id}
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
                        ? (selectedArtifacts.length > 0
                          ? t(
                              "含 {count} 个交付文件",
                              selectedArtifacts.length === 1 ? "Includes 1 deliverable file" : "Includes {count} deliverable files",
                              { count: selectedArtifacts.length },
                            )
                          : t("由 {name} 交付", "Delivered by {name}", { name: ownerName }))
                        : t("已标记已阅归档", "Marked as read & archived")}
                    </span>
                    <div className="pp-inbox-action-btns">
                      {isPending && (
                        <Button
                          variant="glass"
                          disabled={dismissing}
                          onClick={() => { void handleDismiss(selected.id); }}
                        >
                          {t("确认已阅", "Mark as Read")}
                        </Button>
                      )}
                      <button
                        type="button"
                        className="pp-btn-primary"
                        onClick={() => handleOpenCompletedMatter(selected, matter.task.id)}
                      >
                        {isPending ? t("进入任务继续沟通 →", "Open Task to Continue →") : t("查看任务详情 →", "View Task Details →")}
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
                        <span
                          className="pp-inbox-source-chip"
                          data-kind={selectedSource.kind}
                          title={t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}
                        >
                          <InboxSourceIcon kind={selectedSource.kind} />
                          <span>{t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}</span>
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
                    <span className="pp-inbox-action-meta">
                      {t("来源：{source}", "Source: {source}", { source: selectedSource.fullLabel })}
                    </span>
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
