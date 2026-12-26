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
  type MobilePartnerRowViewModel,
} from "./mobile-helpers.ts";
import {
  ChevronRightIcon,
  MobileNavBar,
  PartnersTabIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export interface MobileChatTarget {
  channelId: string;
  agentId?: string;
  title: string;
  subtitle?: string;
}

function liveStatusToneClass(liveStatus: MobilePartnerRowViewModel["liveStatus"]): string {
  if (liveStatus.badgeKind === "approval") return "is-warn";
  if (liveStatus.badgeKind === "chat" || liveStatus.isBusy) return "is-busy";
  return "is-muted";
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
  const [legacyExpanded, setLegacyExpanded] = useState(false);
  const [migratingLegacy, setMigratingLegacy] = useState(false);

  const pendingByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(store.pendingApprovals ?? []),
    [store.pendingApprovals],
  );

  const {
    chiefPartner,
    specialists,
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

  const hasAnyContent =
    Boolean(chiefPartner)
    || specialists.length > 0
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
      subtitle: ag?.roleTitle || ag?.description,
    });
  };

  const handleMigrateLegacy = async () => {
    if (migratingLegacy || !store.workstationOnline || !store.migrateLegacyChats) return;
    setMigratingLegacy(true);
    try {
      await store.migrateLegacyChats();
      setLegacyExpanded(false);
    } catch (err) {
      store.showToast?.(
        err instanceof Error ? err.message : tr("归档历史私聊失败，请稍后重试", "Failed to archive legacy chats"),
        "error",
      );
    } finally {
      setMigratingLegacy(false);
    }
  };

  const legacyHasUnread = legacyLocalChannels.some((ch) => isMobileChannelUnread(ch));
  const showLegacyOpen = legacyExpanded || (Boolean(query.trim()) && partners.length === 0 && externalChannels.length === 0);

  return (
    <>
      <MobileNavBar
        left={leading}
        title={tr("伙伴", "Partners")}
        right={
          <>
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
              placeholder={tr("搜索伙伴、职责或外部消息", "Search partners, roles, or external chats")}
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
        <WorkspaceLoading label={tr("正在读取伙伴列表", "Loading partners")} />
      ) : !hasAnyContent ? (
        <div className="m-empty">
          <div className="m-empty-icon">
            <PartnersTabIcon active />
          </div>
          <h3>
            {query
              ? tr("没有匹配的伙伴或消息", "No matching Partners or Messages")
              : store.workstationOnline
                ? tr("还没有可用伙伴", "No Partners Yet")
                : tr("暂无可查看的伙伴记录", "No saved partners")}
          </h3>
          <p>
            {store.workstationOnline
              ? tr("打开所选电脑上的 Keyline，配置伙伴后即可在这里直接派发任务。", "Set up a partner on the selected computer to dispatch tasks here.")
              : tr("电脑上线后会重新读取伙伴列表。", "Partners will reload when the computer reconnects.")}
          </p>
        </div>
      ) : (
        <div className="m-tab-pad m-partners-roster">
          {chiefPartner && (
            <section
              className="m-card m-partner-hero"
              aria-label={tr("首席搭档", "Chief-of-Staff Partner")}
              data-busy={chiefPartner.liveStatus.isBusy || undefined}
            >
              <div className="m-partner-hero-top">
                <PartnerAvatar
                  agent={chiefPartner.agent}
                  size="lg"
                  animated
                  scene={chiefPartner.liveStatus.avatarScene}
                  dotState={chiefPartner.liveStatus.isBusy ? "busy" : undefined}
                />
                <div className="m-partner-hero-info">
                  <div className="m-partner-hero-title-row">
                    <h2 className="m-partner-hero-name">{chiefPartner.agent.name}</h2>
                    <span className="m-pill is-accent">{tr("首席搭档", "Chief of Staff")}</span>
                  </div>
                  <p className="m-partner-hero-desc">
                    {chiefPartner.agent.roleTitle
                      || chiefPartner.agent.description
                      || tr("统筹调度与任务拆解 · 随时为你跟进交付", "Coordinates plans, delegation, and delivery")}
                  </p>
                  <div className="m-partner-hero-meta">
                    <span className={`m-pill ${chiefPartner.liveStatus.badgeLabel ? liveStatusToneClass(chiefPartner.liveStatus) : "is-ready"}`}>
                      {chiefPartner.liveStatus.badgeLabel || tr("随时待命", "Ready")}
                    </span>
                    <span className="m-pill is-muted">{chiefPartner.engineSummary}</span>
                    {chiefPartner.activeTaskCount > 0 && (
                      <span className="m-pill is-info">
                        {tr("{n} 项推进中", "{n} active", { n: chiefPartner.activeTaskCount })}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <div className="m-partner-hero-actions">
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-block m-partner-hero-cta"
                  onClick={() => startTaskWithAgent(chiefPartner.agent.id)}
                >
                  <PlusIcon />
                  <span>{tr("发新任务", "New Task")}</span>
                </button>
              </div>
            </section>
          )}

          {specialists.length > 0 && (
            <section className="m-partners-section" aria-label={tr("专精小队", "Specialist Squad")}>
              <div className="m-section-head">
                <span>{tr("专精小队 ({n})", "Specialist Squad ({n})", { n: specialists.length })}</span>
              </div>
              <div className="m-specialist-grid">
                {specialists.map((row) => {
                  const { agent, liveStatus, activeTaskCount, engineSummary } = row;
                  const roleText = agent.roleTitle || agent.description || tr("专精数字伙伴", "Specialist Partner");
                  return (
                    <article
                      key={agent.id}
                      className="m-card m-specialist-card"
                      data-busy={liveStatus.isBusy || undefined}
                    >
                      <div className="m-specialist-head">
                        <PartnerAvatar
                          agent={agent}
                          size="md"
                          animated={liveStatus.isBusy}
                          scene={liveStatus.avatarScene}
                          dotState={liveStatus.isBusy ? "busy" : undefined}
                        />
                        <div className="m-specialist-body">
                          <div className="m-specialist-title-row">
                            <span className="m-specialist-name">{agent.name}</span>
                            {liveStatus.badgeLabel ? (
                              <span className={`m-pill ${liveStatusToneClass(liveStatus)}`}>
                                {liveStatus.badgeLabel}
                              </span>
                            ) : activeTaskCount > 0 ? (
                              <span className="m-pill is-info">
                                {tr("{n} 项进行中", "{n} active", { n: activeTaskCount })}
                              </span>
                            ) : null}
                          </div>
                          <p className="m-specialist-desc">{roleText}</p>
                          <div className="m-specialist-meta">
                            <span className="m-specialist-engine">{engineSummary}</span>
                            {activeTaskCount > 0 && liveStatus.badgeLabel && (
                              <span className="m-specialist-task-count">
                                · {tr("{n} 个活跃任务", "{n} active tasks", { n: activeTaskCount })}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="m-btn m-btn-secondary m-btn-sm m-specialist-cta"
                        onClick={() => startTaskWithAgent(agent.id)}
                      >
                        {tr("用 TA 发起任务", "Start Task with {name}", { name: agent.name })}
                      </button>
                    </article>
                  );
                })}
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
                        {ag ? (
                          <PartnerAvatar agent={ag} size="sm" />
                        ) : (
                          <span className="m-ext-platform-avatar" aria-hidden="true">
                            {badge.platformLabel.slice(0, 1)}
                          </span>
                        )}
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
                        <ChevronRightIcon />
                      </button>
                      {onPromoteExternalToTask && (
                        <button
                          type="button"
                          className="m-btn m-btn-secondary m-btn-sm m-ext-promote-btn"
                          onClick={() => onPromoteExternalToTask(ch, title)}
                        >
                          {tr("转为任务", "To Task")}
                        </button>
                      )}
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
                aria-expanded={showLegacyOpen}
                onClick={() => setLegacyExpanded((prev) => !prev)}
              >
                <span className="m-sys-notice-chev" data-open={showLegacyOpen || undefined} aria-hidden="true">›</span>
                <span className="m-legacy-disclosure-title">
                  {tr("历史私聊记录 ({n})", "Legacy Local Chats ({n})", { n: legacyLocalChannels.length })}
                </span>
                {legacyHasUnread && (
                  <span className="m-unread-dot" aria-label={tr("有未读历史私聊", "Unread legacy chat")} />
                )}
              </button>

              {showLegacyOpen && (
                <div className="m-legacy-disclosure-body">
                  <div className="m-legacy-migrate-bar">
                    <p className="m-legacy-migrate-note">
                      {tr(
                        "旧版伙伴私聊与独立话题可无损归档为历史任务，保留完整记录并保持伙伴列表清爽。",
                        "Legacy partner chats and topics can be losslessly archived into historical tasks.",
                      )}
                    </p>
                    <button
                      type="button"
                      className="m-btn m-btn-secondary m-btn-sm m-legacy-migrate-btn"
                      disabled={!store.workstationOnline || migratingLegacy || !store.migrateLegacyChats}
                      onClick={() => { void handleMigrateLegacy(); }}
                    >
                      {migratingLegacy && <span className="m-spinner is-sm" />}
                      <span>{tr("归档历史私聊至任务", "Archive Legacy Chats to Tasks")}</span>
                    </button>
                  </div>
                  <div className="m-list-group">
                    {legacyLocalChannels.slice(0, 15).map((ch) => {
                      const ag = ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined;
                      const unread = isMobileChannelUnread(ch);
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          className="m-list-cell"
                          data-unread={unread || undefined}
                          onClick={() =>
                            onOpenChat({
                              channelId: ch.id,
                              agentId: ch.primaryAgentId,
                              title: ch.title || ag?.name || tr("历史私聊", "Legacy Chat"),
                              subtitle: ag?.name,
                            })
                          }
                        >
                          <div className="m-cell-body">
                            <div className="m-cell-top">
                              <span className="m-cell-title">{ch.title || ag?.name || tr("历史私聊", "Legacy Chat")}</span>
                              <span className="m-cell-time-group">
                                {unread && (
                                  <span
                                    className="m-unread-dot"
                                    aria-label={tr("有未读回复", "Unread reply")}
                                  />
                                )}
                                <span className="m-cell-time">{formatMobileTime(ch.lastActivityAt)}</span>
                              </span>
                            </div>
                            {ag && <span className="m-cell-sub">@{ag.name}</span>}
                          </div>
                          <ChevronRightIcon />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </>
  );
}
