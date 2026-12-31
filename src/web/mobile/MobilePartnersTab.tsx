import { useMemo, useState, type ReactNode } from "react";
import type { Channel, ExternalChannelLink } from "../../../packages/agent/protocol.ts";
import { findCanonicalDirectChannel } from "../../panels/chat-channel-model.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { countPendingChatApprovalsByChannel } from "../../shared/approval-presentation.ts";
import { formatExternalChannelBadge } from "../../shared/external-message-origin.ts";
import { useI18n } from "../../shared/i18n.ts";
import { WorkspaceLoading } from "../../shared/WorkspaceLoading.tsx";
import {
  buildMobilePartnerRows,
  formatMobileTime,
  isMobileChannelUnread,
} from "./mobile-helpers.ts";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  ExternalPlatformIcon,
  MobileActionGroup,
  MobileActionRow,
  MobileBottomSheet,
  MobileNavBar,
  MoreIcon,
  PartnersTabIcon,
  PlusIcon,
  PromoteTaskIcon,
  RefreshIcon,
  SearchIcon,
} from "./MobilePrimitives.tsx";
import {
  liveStatusToneClass,
  MobileLegacyChatsSheet,
  MobilePartnerProfileSheet,
  safetyBoundaryLabel,
} from "./MobilePartnerProfileSheet.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export interface MobileChatTarget {
  channelId: string;
  agentId?: string;
  title: string;
  subtitle?: string;
}

export function MobilePartnersTab({
  store,
  onOpenChat,
  onStartTask,
  onPromoteExternalToTask,
  leading,
}: {
  store: MobileWorkspaceStore;
  onOpenChat: (target: MobileChatTarget) => void;
  onStartTask?: (agentId: string) => void;
  onPromoteExternalToTask?: (channel: Channel, cleanTitle: string) => void;
  leading: ReactNode;
}) {
  const { tr } = useI18n();
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedPartnerId, setSelectedPartnerId] = useState<string | null>(null);
  const [actionChannel, setActionChannel] = useState<{
    channel: Channel;
    title: string;
    subtitle: string;
  } | null>(null);
  const [legacySheetOpen, setLegacySheetOpen] = useState(false);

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

  const selectedPartner = useMemo(() => {
    if (!selectedPartnerId) return null;
    if (primaryPartner?.agent.id === selectedPartnerId) return primaryPartner;
    return partners.find((row) => row.agent.id === selectedPartnerId) ?? null;
  }, [selectedPartnerId, primaryPartner, partners]);

  const hasAnyContent =
    Boolean(primaryPartner)
    || externalChannels.length > 0
    || legacyLocalChannels.length > 0;

  const startTaskWithAgent = (agentId: string) => {
    if (onStartTask) {
      onStartTask(agentId);
      return;
    }
    const ag = store.agentsById.get(agentId);
    const directCh = findCanonicalDirectChannel(store.channels ?? [], agentId);
    const fallbackChannelId = directCh?.id
      ?? (agentId.startsWith("agent:") ? `channel:${agentId.slice("agent:".length)}` : `channel:${agentId}`);
    onOpenChat({
      channelId: fallbackChannelId,
      agentId,
      title: ag?.name || tr("伙伴", "Partner"),
      subtitle: ag?.description,
    });
  };

  const legacyHasUnread = legacyLocalChannels.some((ch) => isMobileChannelUnread(ch));

  return (
    <>
      <MobileNavBar
        left={leading}
        title={tr("伙伴", "Partner")}
        right={
          <>
            <button
              type="button"
              className="m-nav-icon-btn"
              aria-label={tr("搜索伙伴或外部消息", "Search partner or external messages")}
              onClick={() => {
                setShowSearch((prev) => {
                  if (prev) setQuery("");
                  return !prev;
                });
              }}
            >
              <SearchIcon />
            </button>
            <button
              type="button"
              className="m-nav-icon-btn"
              aria-label={tr("刷新", "Refresh")}
              onClick={() => { void store.refreshWorkspace?.({ silent: false }); }}
            >
              <RefreshIcon spinning={store.refreshing} />
            </button>
          </>
        }
      />

      {showSearch && (
        <div className="m-search-wrap">
          <div className="m-search-box">
            <SearchIcon />
            <input
              type="search"
              placeholder={tr("搜索伙伴或外部消息", "Search partner or external chats")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            {query && (
              <button
                type="button"
                className="m-search-clear"
                aria-label={tr("清空", "Clear")}
                onClick={() => setQuery("")}
              >
                ×
              </button>
            )}
          </div>
        </div>
      )}

      {store.loading ? (
        <WorkspaceLoading label={tr("正在读取伙伴信息", "Loading partner")} />
      ) : !hasAnyContent ? (
        <div className="m-empty">
          <div className="m-empty-icon">
            <PartnersTabIcon active />
          </div>
          <h3>
            {query
              ? tr("没有匹配的伙伴或消息", "No matching Partner or Messages")
              : store.workstationOnline
                ? tr("还没有可用伙伴", "No Partner Yet")
                : tr("暂无可查看的伙伴记录", "No saved partner")}
          </h3>
          <p>
            {store.workstationOnline
              ? tr("打开所选电脑上的 Keyline，配置伙伴后即可在这里直接派发任务。", "Set up a partner on the selected computer to dispatch tasks here.")
              : tr("电脑上线后会重新读取伙伴信息。", "Partner info will reload when the computer reconnects.")}
          </p>
        </div>
      ) : (
        <div className="m-tab-pad m-partners-roster">
          {primaryPartner && (
            <section
              className="m-card m-partner-hero"
              aria-label={tr("工作区伙伴", "Workspace Partner")}
              data-busy={primaryPartner.liveStatus.isBusy || undefined}
            >
              <button
                type="button"
                className="m-partner-hero-top m-partner-hero-top-btn"
                aria-haspopup="dialog"
                aria-expanded={selectedPartnerId === primaryPartner.agent.id}
                onClick={() => setSelectedPartnerId(primaryPartner.agent.id)}
              >
                <PartnerAvatar
                  agent={primaryPartner.agent}
                  size="lg"
                  animated
                  scene={primaryPartner.liveStatus.avatarScene}
                  dotState={primaryPartner.liveStatus.isBusy ? "busy" : undefined}
                />
                <div className="m-partner-hero-info">
                  <div className="m-partner-hero-title-row">
                    <h2 className="m-partner-hero-name">{primaryPartner.agent.name}</h2>
                    <span className="m-pill is-accent">{tr("工作区伙伴", "Workspace Partner")}</span>
                  </div>
                  <p className="m-partner-hero-desc">
                    {primaryPartner.agent.description
                      || tr("你的工作区数字伙伴 · 随时为你推进任务与交付", "Your workspace partner · ready to execute and deliver")}
                  </p>
                  <div className="m-partner-hero-meta">
                    <span className={`m-pill ${primaryPartner.liveStatus.badgeLabel ? liveStatusToneClass(primaryPartner.liveStatus) : "is-ready"}`}>
                      {primaryPartner.liveStatus.badgeLabel || tr("随时待命", "Ready")}
                    </span>
                    <span className="m-pill is-muted">{primaryPartner.engineSummary}</span>
                    <span className="m-pill is-muted">
                      {safetyBoundaryLabel(primaryPartner.agent.executionSafetyMode, tr)}
                    </span>
                    {primaryPartner.activeTaskCount > 0 && (
                      <span className="m-pill is-info">
                        {tr("{n} 项推进中", "{n} active", { n: primaryPartner.activeTaskCount })}
                      </span>
                    )}
                  </div>
                </div>
                <ChevronRightIcon />
              </button>
              <div className="m-partner-hero-actions">
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-block m-partner-hero-cta"
                  onClick={() => startTaskWithAgent(primaryPartner.agent.id)}
                >
                  <PlusIcon />
                  <span>{tr("发新任务", "New Task")}</span>
                </button>
              </div>
            </section>
          )}

          {externalChannels.length > 0 && (
            <section className="m-partners-section" aria-label={tr("外部消息", "External Messages")}>
              <div className="m-section-head">
                <span>{tr("外部消息 ({n})", "External Messages ({n})", { n: externalChannels.length })}</span>
              </div>
              <div className="m-list-group">
                {externalChannels.map((ch) => {
                  const ag = ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined;
                  const extLink = (ch as Channel & { externalLink?: ExternalChannelLink }).externalLink;
                  const badge = formatExternalChannelBadge(ch, extLink);
                  const unread = isMobileChannelUnread(ch);
                  const pendingCount = pendingByChannel.get(ch.id) ?? 0;
                  const title = badge.cleanTitle || ch.title || tr("外部会话", "External Chat");
                  const subtitle = [badge.channelScopeLabel, ag?.name].filter(Boolean).join(" · ");
                  return (
                    <div key={ch.id} className="m-ext-channel-item">
                      <button
                        type="button"
                        className="m-list-cell m-ext-channel-row"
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
                          <div className="m-ext-channel-sub">
                            <span className="m-pill is-accent m-ext-platform-pill">{badge.channelScopeLabel}</span>
                            {ag && <span className="m-cell-sub">@{ag.name}</span>}
                            {pendingCount > 0 && (
                              <span className="m-pill is-warn">
                                {tr("{n} 待审批", "{n} pending", { n: pendingCount })}
                              </span>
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
                  {tr("历史私聊记录 ({n})", "Legacy Local Chats ({n})", { n: legacyLocalChannels.length })}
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

      {/* Partner Profile Bottom Sheet */}
      <MobilePartnerProfileSheet
        partner={selectedPartner}
        store={store}
        onClose={() => setSelectedPartnerId(null)}
        onStartTask={startTaskWithAgent}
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
    </>
  );
}
