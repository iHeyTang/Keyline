import { chooseConversationDevice, isRoutableConversation, type DeviceScopedChannel } from "./mobile-device-routing.ts";
import { resolveDevicePrimaryAgent } from "./partner-convergence.ts";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type { Channel, ExternalChannelLink } from "../../../packages/agent/protocol.ts";
import { findCanonicalDirectChannel } from "../../panels/chat-channel-model.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { countPendingChatApprovalsByChannel } from "../../shared/approval-presentation.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { formatExternalChannelBadge } from "../../shared/external-message-origin.ts";
import { useI18n } from "../../shared/i18n.ts";
import { WorkspaceLoading } from "../../shared/WorkspaceLoading.tsx";
import {
  buildMobilePartnerRows,
  formatMobileTime,
  isMobileChannelUnread,
  type MobilePartnerRowViewModel,
} from "./mobile-helpers.ts";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ComputerIcon,
  ChevronRightIcon,
  ExternalPlatformIcon,
  MobileActionGroup,
  MobileActionRow,
  MobileBottomSheet,
  MobileNavBar,
  MoreIcon,
  PartnersTabIcon,
  PromoteTaskIcon,
  SearchIcon,
} from "./MobilePrimitives.tsx";
import {
  MobileLegacyChatsSheet,
  MobilePartnerProfileSheet,
} from "./MobilePartnerProfileSheet.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export interface MobileChatTarget {
  channelId: string;
  deviceId?: string;
  agentId?: string;
  title: string;
  subtitle?: string;
}

function PartnerInfoIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="7.2" />
      <path d="M10 9.2v4.2" />
      <circle cx="10" cy="6.6" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function MobilePartnersTab({
  store,
  titleSlot,
  onOpenChat,
  onPromoteExternalToTask,
  onSelectComputer,
  leading,
}: {
  store: MobileWorkspaceStore;
  titleSlot?: ReactNode;
  onOpenChat: (target: MobileChatTarget) => void;
  onPromoteExternalToTask?: (channel: Channel, cleanTitle: string) => void;
  onSelectComputer?: (deviceId: string) => void;
  leading: ReactNode;
}) {
  const { tr } = useI18n();
  const [showSearch, setShowSearch] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [selectedPartnerId, setSelectedPartnerId] = useState<string | null>(null);
  const [actionChannel, setActionChannel] = useState<{
    channel: Channel;
    title: string;
    subtitle: string;
  } | null>(null);
  const [legacySheetOpen, setLegacySheetOpen] = useState(false);
  const [convergeSheetOpen, setConvergeSheetOpen] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatDeviceId, setNewChatDeviceId] = useState<string>();
  const [creatingChat, setCreatingChat] = useState(false);
  const [selectedSourceDeviceId, setSelectedSourceDeviceId] = useState<string | null>(null);

  const pendingByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(store.pendingApprovals ?? []),
    [store.pendingApprovals],
  );

  const {
    chiefPartner,
    partners,
    externalChannels,
    legacyLocalChannels,
  } = useMemo(
    () =>
      buildMobilePartnerRows({
        agents: store.agents ?? [],
        channels: store.channels ?? [],
        approvals: store.pendingApprovals ?? [],
        liveRuns: store.liveRuns ?? [],
        activeAsyncCommands: store.activeAsyncCommands ?? [],
        activeRunCountsByAgent: store.activeRunCountsByAgent,
        matters: store.matters ?? [],
        secretaryAgentId: store.secretaryAgentId,
        providers: store.providers,
        legacyMigratableChannelIds: store.legacyMigratableChannelIds,
        query,
      }),
    [
      store.agents,
      store.channels,
      store.pendingApprovals,
      store.liveRuns,
      store.activeAsyncCommands,
      store.activeRunCountsByAgent,
      store.matters,
      store.secretaryAgentId,
      store.providers,
      store.legacyMigratableChannelIds,
      query,
    ],
  );

  const primaryPartner = chiefPartner ?? partners[0] ?? null;
  const otherPartners = useMemo(
    () => (primaryPartner ? partners.filter((row) => row.agent.id !== primaryPartner.agent.id) : []),
    [partners, primaryPartner],
  );
  const hasMultiplePartners = otherPartners.length > 0;
  const showSearchTrigger = partners.length > 1 || externalChannels.length > 0 || legacyLocalChannels.length > 0 || Boolean(query.trim());

  const selectedPartner = useMemo(() => {
    if (!selectedPartnerId) return null;
    if (primaryPartner?.agent.id === selectedPartnerId) return primaryPartner;
    return otherPartners.find((row) => row.agent.id === selectedPartnerId) ?? null;
  }, [selectedPartnerId, primaryPartner, otherPartners]);

  const conversations = useMemo(() => {
    const channels = store.isAllDevicesMode
      ? Object.values(store.deviceSummaries ?? {}).flatMap(summary => summary.channels ?? [])
      : store.channels ?? [];
    const search = query.trim().toLowerCase();
    return channels.filter(channel => isRoutableConversation(channel)
      && (!search || `${channel.title} ${channel.description ?? ""}`.toLowerCase().includes(search)))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }, [store.isAllDevicesMode, store.deviceSummaries, store.channels, query]);

  const chatDevices = (store.workstations ?? []).flatMap(device => {
    const summary = store.deviceSummaries?.[device.deviceId];
    const agent = summary && resolveDevicePrimaryAgent(summary.agents, summary.secretaryAgentId);
    return agent && summary ? [{ ...device, agent, orgId: summary.orgId }] : [];
  });
  const defaultChatDevice = chooseConversationDevice(chatDevices,
    store.bridge?.workstation?.deviceId ?? store.bridge?.preferredDispatchDeviceId);
  const selectedChatDevice = newChatDeviceId
    ? chatDevices.find(device => device.deviceId === newChatDeviceId)
    : defaultChatDevice;
  const createChat = async () => {
    if (!selectedChatDevice?.online || creatingChat) return;
    setCreatingChat(true);
    try {
      const time = new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      const title = tr("新对话 · {time}", "New conversation · {time}", { time });
      const channel = await store.createConversation(selectedChatDevice.deviceId, selectedChatDevice.agent.id,
        title, selectedChatDevice.orgId);
      store.setPreferredDispatchDevice(selectedChatDevice.deviceId);
      setNewChatOpen(false);
      onOpenChat({
        channelId: channel.id,
        deviceId: selectedChatDevice.deviceId,
        agentId: channel.primaryAgentId,
        title: channel.title,
      });
    } catch (error) {
      store.showToast(error instanceof Error ? error.message : tr("创建对话失败", "Could not start conversation"), "error");
    } finally {
      setCreatingChat(false);
    }
  };

  const hasAnyContent =
    Boolean(primaryPartner)
    || otherPartners.length > 0
    || externalChannels.length > 0
    || legacyLocalChannels.length > 0
    || conversations.length > 0;

  const openPartnerChat = (row: MobilePartnerRowViewModel) => {
    const deviceId = row.isChief ? store.primaryPartnerDeviceId : undefined;
    const channels = (deviceId && store.deviceSummaries?.[deviceId]?.channels) || store.channels || [];
    const directCh: DeviceScopedChannel | undefined = findCanonicalDirectChannel(channels, row.agent.id);
    const channelId = directCh?.id
      ?? (row.agent.id.startsWith("agent:") ? `channel:${row.agent.id.slice("agent:".length)}` : `channel:${row.agent.id}`);
    onOpenChat({
      channelId,
      deviceId: deviceId ?? directCh?.sourceDeviceId,
      agentId: row.agent.id,
      title: row.agent.name || tr("伙伴", "Partner"),
      subtitle: row.agent.description,
    });
  };

  const partnerSubline = (row: MobilePartnerRowViewModel, isPrimary: boolean) => {
    if (row.liveStatus.isBusy && row.liveStatus.badgeLabel) {
      return row.activeTaskCount > 0
        ? tr("{status} · {n} 项任务推进中", "{status} · {n} active tasks", {
            status: row.liveStatus.badgeLabel,
            n: row.activeTaskCount,
          })
        : row.liveStatus.badgeLabel;
    }
    if (row.activeTaskCount > 0) {
      return tr("{n} 项任务推进中", "{n} active tasks", { n: row.activeTaskCount });
    }
    return row.agent.description
      || (isPrimary
        ? tr("随时为你推进任务与日常沟通", "Ready for everyday chat and tasks")
        : tr("点击进入对话", "Tap to start chatting"));
  };

  const legacyHasUnread = legacyLocalChannels.some((ch) => isMobileChannelUnread(ch));
  const anySheetOpen = Boolean(selectedPartner) || Boolean(actionChannel) || legacySheetOpen || convergeSheetOpen || newChatOpen;
  const divergence = store.partnerDivergence;
  const firstOnlineCandidate = divergence?.candidates.find((c) => !c.offline) ?? null;
  const effectiveSourceDeviceId = selectedSourceDeviceId
    && divergence?.candidates.some((c) => c.deviceId === selectedSourceDeviceId && !c.offline)
    ? selectedSourceDeviceId
    : firstOnlineCandidate?.deviceId ?? null;

  const renderPartnerRow = (row: MobilePartnerRowViewModel, isPrimary: boolean) => {
    const subline = partnerSubline(row, isPrimary);
    const isBusy = row.liveStatus.isBusy;
    return (
      <div
        key={row.agent.id}
        className={`m-partner-row-item${isPrimary ? " is-primary" : ""}`}
        data-busy={isBusy || undefined}
      >
        <button
          type="button"
          className={`m-flat-row has-avatar ${isPrimary ? "is-partner-primary" : "is-partner"}`}
          data-unread={row.hasUnread || undefined}
          onClick={() => openPartnerChat(row)}
        >
          <PartnerAvatar
            agent={row.agent}
            size={isPrimary ? "lg" : "sm"}
            animated={isPrimary}
            scene={row.liveStatus.avatarScene}
            dotState={isBusy ? "busy" : undefined}
          />
          <div className="m-cell-body">
            <div className="m-cell-top">
              <span className={isPrimary ? "m-partner-primary-name" : "m-cell-title"}>
                {row.agent.name}
              </span>
              <span className="m-cell-time-group">
                {row.hasUnread && (
                  <span
                    className="m-unread-dot"
                    aria-label={tr("有未读消息", "Unread messages")}
                  />
                )}
              </span>
            </div>
            <p className={`m-partner-row-sub${isBusy ? " is-busy" : ""}`}>{subline}</p>
          </div>
        </button>
        <button
          type="button"
          className="m-partner-info-btn"
          aria-label={tr("查看「{name}」资料", "View profile for {name}", { name: row.agent.name })}
          aria-haspopup="dialog"
          aria-expanded={selectedPartnerId === row.agent.id}
          onClick={() => setSelectedPartnerId(row.agent.id)}
        >
          <PartnerInfoIcon />
        </button>
      </div>
    );
  };

  return (
    <>
      <MobileNavBar
        left={leading}
        title={titleSlot ?? tr("伙伴", "Partners")}
        right={
          <div className="m-partners-nav-actions">
            {chatDevices.length > 0 && <button type="button" className="m-nav-text-btn"
              onClick={() => { setNewChatDeviceId(undefined); setNewChatOpen(true); }}>
              {tr("新对话", "New chat")}
            </button>}
            {showSearchTrigger ? (
            <button
              type="button"
              className="m-nav-icon-btn"
              aria-label={tr("搜索伙伴或外部消息", "Search partners or external messages")}
              onClick={() => {
                setShowSearch((prev) => {
                  if (prev) setQuery("");
                  return !prev;
                });
              }}
            >
              <SearchIcon />
            </button>
          ) : null}
          </div>
        }
      />

      <div className="m-partners-content" inert={anySheetOpen}>
        {showSearch && (
          <div className="m-search-wrap">
            <div className="m-search-box">
              <SearchIcon />
              <input
                ref={searchRef}
                type="search"
                aria-label={tr("搜索伙伴或外部消息", "Search partners or external messages")}
                placeholder={tr("搜索伙伴或外部消息", "Search partners or external chats")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoFocus
              />
              {query && (
                <button
                  type="button"
                  className="m-search-clear"
                  aria-label={tr("清空搜索", "Clear search")}
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  ×
                </button>
              )}
            </div>
          </div>
        )}

        {store.loading && !hasAnyContent ? (
          <WorkspaceLoading label={tr("正在读取伙伴信息", "Loading partners")} />
        ) : !hasAnyContent ? (
          <div className="m-empty">
            <div className="m-empty-icon">
              <PartnersTabIcon active />
            </div>
            <h3>
              {query.trim()
                ? tr("没有匹配的伙伴或消息", "No matching partners or messages")
                : store.isAllDevicesMode && store.workstations.length > 0
                  ? tr("选择伙伴所在的电脑", "Choose your partner’s computer")
                  : store.workstationOnline
                    ? tr("还没有可用伙伴", "No Partner Yet")
                    : tr("暂无可查看的伙伴记录", "No saved partner")}
            </h3>
            <p>
              {query.trim()
                ? tr("换个关键词试试。", "Try another search term.")
                : store.isAllDevicesMode && store.workstations.length > 0
                  ? tr("选择一台电脑以查看其伙伴与外部消息。", "Select a computer to view its partners and external chats.")
                  : store.workstationOnline
                    ? tr("在电脑端 Keyline 配置伙伴后，即可在这里直接沟通。", "Set up a partner on Keyline Desktop to chat here.")
                    : tr("电脑上线后会自动同步伙伴信息。", "Partner info will sync automatically when the computer reconnects.")}
            </p>
            {!query.trim() && store.isAllDevicesMode && onSelectComputer && store.workstations.length > 0 && (
              <div className="m-partner-computers">
                {store.workstations.map((device) => (
                  <button
                    key={device.deviceId}
                    type="button"
                    className="m-btn m-btn-secondary"
                    onClick={() => onSelectComputer(device.deviceId)}
                  >
                    {deviceDisplayName(device)}
                    <span>{device.online ? tr("在线", "Online") : tr("离线", "Offline")}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="m-partners-hub">
            {primaryPartner && (
              <section className="m-partners-group m-partners-primary-group" aria-label={tr("主伙伴", "Primary Partner")}>
                <div className="m-flat-list">
                  {renderPartnerRow(primaryPartner, true)}
                </div>
                {divergence && (
                  <div className="m-partner-converge-bar" role="region" aria-label={tr("统一多设备伙伴", "Unify multi-device partner")}>
                    <span className="m-partner-converge-copy">
                      {divergence.otherPartnerNames.length > 0
                        ? tr("其他设备存在不同伙伴（{names}）", "Another device has a different partner ({names})", {
                            names: divergence.otherPartnerNames.slice(0, 2).join("、"),
                          })
                        : tr("检测到多台设备的伙伴身份尚未统一", "Partner identity differs across devices")}
                    </span>
                    <button
                      type="button"
                      className="m-partner-converge-btn"
                      onClick={() => {
                        setSelectedSourceDeviceId(firstOnlineCandidate?.deviceId ?? null);
                        setConvergeSheetOpen(true);
                      }}
                    >
                      {tr("去统一", "Unify")}
                    </button>
                  </div>
                )}
              </section>
            )}

            {hasMultiplePartners && (
              <section className="m-partners-group" aria-label={tr("协作伙伴", "Collaborators")}>
                <div className="m-partners-group-head">
                  <span>{tr("协作伙伴", "Collaborators")}</span>
                  <span className="m-partners-group-count">{otherPartners.length}</span>
                </div>
                <div className="m-flat-list">
                  {otherPartners.map((row) => renderPartnerRow(row, false))}
                </div>
              </section>
            )}

            {conversations.length > 0 && (
              <section className="m-partners-group" aria-label={tr("对话", "Conversations")}>
                <div className="m-partners-group-head">{tr("对话", "Conversations")}</div>
                <div className="m-flat-list">
                  {conversations.map(channel => {
                    const device = store.workstations?.find(item => item.deviceId === channel.sourceDeviceId);
                    return (
                      <button key={JSON.stringify([channel.sourceDeviceId, channel.id])} type="button"
                        className="m-flat-row" data-unread={isMobileChannelUnread(channel) || undefined}
                        onClick={() => onOpenChat({
                          channelId: channel.id, deviceId: channel.sourceDeviceId,
                          agentId: channel.primaryAgentId, title: channel.title,
                        })}>
                        <span className="m-cell-body">
                          <span className="m-cell-title">{channel.title}</span>
                          {device && <span className="m-cell-sub">
                            {deviceDisplayName(device)}{!device.online && ` · ${tr("离线", "Offline")}`}
                          </span>}
                        </span>
                        <ChevronRightIcon />
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {externalChannels.length > 0 && (
              <section className="m-partners-group" aria-label={tr("外部消息", "External Messages")}>
                <div className="m-partners-group-head">
                  <span>{tr("外部消息", "External Messages")}</span>
                  <span className="m-partners-group-count">{externalChannels.length}</span>
                </div>
                <div className="m-flat-list">
                  {externalChannels.map((ch) => {
                    const ag = (ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined)
                      ?? primaryPartner?.agent;
                    const extLink = (ch as Channel & { externalLink?: ExternalChannelLink }).externalLink;
                    const badge = formatExternalChannelBadge(ch, extLink);
                    const unread = isMobileChannelUnread(ch);
                    const pendingCount = pendingByChannel.get(ch.id) ?? 0;
                    const title = badge.cleanTitle || ch.title || tr("外部会话", "External Chat");
                    const scopeAndAgent = [badge.channelScopeLabel, hasMultiplePartners && ag ? `@${ag.name}` : ""].filter(Boolean).join(" · ");
                    const subtitle = [badge.channelScopeLabel, ag?.name].filter(Boolean).join(" · ");
                    return (
                      <div key={ch.id} className="m-ext-channel-item">
                        <button
                          type="button"
                          className="m-flat-row has-avatar is-external m-ext-channel-row"
                          data-unread={unread || undefined}
                          onClick={() =>
                            onOpenChat({
                              channelId: ch.id,
                              agentId: ch.primaryAgentId,
                              title,
                              subtitle,
                            })
                          }
                        >
                          <ExternalPlatformIcon
                            platformKey={badge.platformKey}
                            scopeKind={badge.scopeKind}
                            platformLabel={badge.platformLabel}
                            size={32}
                          />
                          <div className="m-cell-body">
                            <div className="m-cell-top">
                              <span className="m-cell-title">{title}</span>
                              <span className="m-cell-time-group">
                                {unread && (
                                  <span
                                    className="m-unread-dot"
                                    aria-label={tr("有未读消息", "Unread messages")}
                                  />
                                )}
                                <span className="m-cell-time">{formatMobileTime(ch.lastActivityAt)}</span>
                              </span>
                            </div>
                            <div className="m-ext-channel-meta">
                              <span className="m-ext-channel-origin">{scopeAndAgent}</span>
                              {pendingCount > 0 && (
                                <>
                                  <span className="m-task-meta-sep" aria-hidden="true">·</span>
                                  <span className="m-task-status-note is-warn">
                                    {tr("{n} 项待审批", "{n} pending", { n: pendingCount })}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          className="m-ext-more-btn"
                          aria-label={tr("更多操作：{title}", "More actions for {title}", { title })}
                          aria-haspopup="dialog"
                          aria-expanded={actionChannel?.channel.id === ch.id}
                          onClick={() => setActionChannel({ channel: ch, title, subtitle })}
                        >
                          <MoreIcon />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {legacyLocalChannels.length > 0 && (
              <section className="m-legacy-disclosure" aria-label={tr("历史私聊记录", "Legacy Local Chats")}>
                <button
                  type="button"
                  className="m-legacy-disclosure-trigger"
                  aria-haspopup="dialog"
                  aria-expanded={legacySheetOpen}
                  onClick={() => setLegacySheetOpen(true)}
                >
                  <span className="m-legacy-disclosure-title">
                    {tr("历史私聊记录 · {n}", "Legacy Local Chats · {n}", { n: legacyLocalChannels.length })}
                  </span>
                  {legacyHasUnread && (
                    <span className="m-unread-dot" aria-label={tr("有未读历史私聊", "Unread legacy chat")} />
                  )}
                  <ChevronRightIcon />
                </button>
              </section>
            )}
          </div>
        )}
      </div>

      <MobileBottomSheet open={newChatOpen} title={tr("新对话", "New chat")}
        subtitle={tr("选择执行设备", "Choose a computer")}
        onClose={() => { if (!creatingChat) setNewChatOpen(false); }}
        footer={<button type="button" className="m-btn m-btn-primary m-btn-block"
          disabled={!selectedChatDevice?.online || creatingChat} onClick={() => { void createChat(); }}>
          {creatingChat ? tr("正在创建…", "Creating…") : tr("开始对话", "Start conversation")}
        </button>}>
        <div className="m-computers">
          {chatDevices.map(device => (
            <button type="button" key={device.deviceId} className="m-computer-row"
              aria-pressed={device.deviceId === selectedChatDevice?.deviceId}
              disabled={!device.online || creatingChat} onClick={() => setNewChatDeviceId(device.deviceId)}>
              <ComputerIcon />
              <span className="m-computer-copy">
                <strong>{deviceDisplayName(device)}</strong>
                <span>{device.online ? tr("在线", "Online") : tr("离线", "Offline")}</span>
              </span>
              {device.deviceId === selectedChatDevice?.deviceId && <CheckIcon />}
            </button>
          ))}
        </div>
      </MobileBottomSheet>

      {/* Partner Profile Bottom Sheet */}
      <MobilePartnerProfileSheet
        partner={selectedPartner}
        store={store}
        onClose={() => setSelectedPartnerId(null)}
        onOpenChat={onOpenChat}
      />

      {/* External Channel Quick Action Sheet */}
      <MobileBottomSheet
        open={Boolean(actionChannel)}
        title={actionChannel?.title}
        subtitle={actionChannel?.subtitle}
        surface="grouped"
        onClose={() => setActionChannel(null)}
      >
        {actionChannel && (
          <MobileActionGroup>
            <MobileActionRow
              icon={<ArrowUpRightIcon />}
              label={tr("打开外部对话", "Open External Chat")}
              disclosure
              onClick={() => {
                const target = actionChannel;
                setActionChannel(null);
                onOpenChat({
                  channelId: target.channel.id,
                  agentId: target.channel.primaryAgentId,
                  title: target.title,
                  subtitle: target.subtitle,
                });
              }}
            />
            {onPromoteExternalToTask && (
              <MobileActionRow
                icon={<PromoteTaskIcon />}
                label={tr("转为任务", "Promote to Task")}
                disclosure
                onClick={() => {
                  const target = actionChannel;
                  setActionChannel(null);
                  onPromoteExternalToTask(target.channel, target.title);
                }}
              />
            )}
          </MobileActionGroup>
        )}
      </MobileBottomSheet>

      {/* Legacy Direct Chats Bottom Sheet */}
      <MobileLegacyChatsSheet
        open={legacySheetOpen}
        channels={legacyLocalChannels}
        store={store}
        onClose={() => setLegacySheetOpen(false)}
        onOpenChat={onOpenChat}
      />

      <MobileBottomSheet
        open={convergeSheetOpen && Boolean(divergence)}
        onClose={() => {
          if (!store.convergingPartner) setConvergeSheetOpen(false);
        }}
        title={tr("统一多设备伙伴", "Unify Partner Across Devices")}
      >
        {divergence && (
          <div className="m-partner-converge-sheet">
            <p className="m-partner-converge-hint">
              {tr(
                "选择保留哪台设备的伙伴名称、形象与人设。各设备的历史任务、对话和引擎配置都会完整保留。",
                "Choose which device’s partner name, avatar, and persona to keep. All tasks, chats, and local engine settings stay intact.",
              )}
            </p>
            <div className="m-partner-converge-list" role="radiogroup" aria-label={tr("选择保留的伙伴身份", "Choose partner identity to keep")}>
              {divergence.candidates.map((candidate) => {
                const selected = effectiveSourceDeviceId === candidate.deviceId;
                return (
                  <button
                    key={candidate.deviceId}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={candidate.offline || store.convergingPartner}
                    className={`m-partner-converge-option${selected ? " is-selected" : ""}${candidate.offline ? " is-offline" : ""}`}
                    onClick={() => setSelectedSourceDeviceId(candidate.deviceId)}
                  >
                    <PartnerAvatar agent={candidate.agent} size="sm" />
                    <div className="m-partner-converge-option-body">
                      <div className="m-partner-converge-option-top">
                        <span className="m-partner-converge-option-name">{candidate.agent.name}</span>
                        <span className="m-partner-converge-option-device">{candidate.deviceName}</span>
                      </div>
                      <p className="m-partner-converge-option-meta">
                        {candidate.offline
                          ? tr("当前离线 · 暂不可作为同步源", "Offline · cannot be used as source now")
                          : candidate.matterCount > 0
                            ? tr("在线 · {n} 项任务", "Online · {n} tasks", { n: candidate.matterCount })
                            : tr("在线", "Online")}
                      </p>
                    </div>
                    <span className={`m-partner-converge-radio${selected ? " is-selected" : ""}`} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
            <div className="m-partner-converge-actions">
              <button
                type="button"
                className="m-btn m-btn-primary m-btn-block"
                disabled={!effectiveSourceDeviceId || !divergence.canConvergeNow || store.convergingPartner}
                onClick={() => {
                  if (!effectiveSourceDeviceId) return;
                  void store.convergePrimaryPartner(effectiveSourceDeviceId).then((ok) => {
                    if (ok) setConvergeSheetOpen(false);
                  });
                }}
              >
                {store.convergingPartner
                  ? tr("正在同步各在线设备…", "Unifying online devices…")
                  : divergence.canConvergeNow
                    ? tr("统一为该伙伴", "Unify to This Partner")
                    : tr("需至少两台设备同时在线", "Requires at least 2 online devices")}
              </button>
            </div>
          </div>
        )}
      </MobileBottomSheet>
    </>
  );
}
