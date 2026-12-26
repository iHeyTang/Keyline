import { useMemo, useState, type ReactNode } from "react";
import type { AgentProfile, Channel, ExternalChannelLink } from "../../../packages/agent/protocol.ts";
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
  MobileBottomSheet,
  MobileNavBar,
  MoreIcon,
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

function safetyBoundaryLabel(
  mode: AgentProfile["executionSafetyMode"],
  tr: (zh: string, en: string) => string,
): string {
  switch (mode) {
    case "readonly": return tr("只读顾问", "Read-only");
    case "workspace_write": return tr("工作区可写", "Workspace write");
    case "approve_high_risk": return tr("高风险确认", "Approve high-risk");
    case "full_auto": return tr("全权工程", "Full auto");
    default: return tr("日常主力", "Auto-approve");
  }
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
  const [settingChief, setSettingChief] = useState(false);
  const [actionChannel, setActionChannel] = useState<{
    channel: Channel;
    title: string;
    subtitle: string;
  } | null>(null);
  const [legacySheetOpen, setLegacySheetOpen] = useState(false);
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

  const selectedPartner = useMemo(() => {
    if (!selectedPartnerId) return null;
    if (chiefPartner?.agent.id === selectedPartnerId) return chiefPartner;
    return specialists.find((row) => row.agent.id === selectedPartnerId)
      ?? partners.find((row) => row.agent.id === selectedPartnerId)
      ?? null;
  }, [selectedPartnerId, chiefPartner, specialists, partners]);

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

  const handleSetChief = async (agentId: string) => {
    if (settingChief || !store.workstationOnline || !store.setChiefPartner) return;
    setSettingChief(true);
    try {
      await store.setChiefPartner(agentId);
      setSelectedPartnerId(null);
    } catch (err) {
      store.showToast?.(
        err instanceof Error ? err.message : tr("设置首席搭档失败，请稍后重试", "Failed to set Chief of Staff"),
        "error",
      );
    } finally {
      setSettingChief(false);
    }
  };

  const handleMigrateLegacy = async () => {
    if (migratingLegacy || !store.workstationOnline || !store.migrateLegacyChats) return;
    setMigratingLegacy(true);
    try {
      await store.migrateLegacyChats();
      setLegacySheetOpen(false);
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
              <button
                type="button"
                className="m-partner-hero-top m-partner-hero-top-btn"
                aria-haspopup="dialog"
                aria-expanded={selectedPartnerId === chiefPartner.agent.id}
                onClick={() => setSelectedPartnerId(chiefPartner.agent.id)}
              >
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
                <ChevronRightIcon />
              </button>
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
                    <button
                      key={agent.id}
                      type="button"
                      className="m-card m-specialist-card"
                      data-busy={liveStatus.isBusy || undefined}
                      aria-haspopup="dialog"
                      aria-expanded={selectedPartnerId === agent.id}
                      onClick={() => setSelectedPartnerId(agent.id)}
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
                        <ChevronRightIcon />
                      </div>
                    </button>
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
      <MobileBottomSheet
        open={Boolean(selectedPartner)}
        title={selectedPartner?.agent.name}
        subtitle={selectedPartner?.isChief ? tr("首席搭档", "Chief of Staff") : tr("专精数字伙伴", "Specialist Partner")}
        onClose={() => setSelectedPartnerId(null)}
        footer={selectedPartner ? (
          <div className="m-partner-profile-footer">
            <button
              type="button"
              className="m-btn m-btn-primary m-btn-block"
              onClick={() => {
                const targetId = selectedPartner.agent.id;
                setSelectedPartnerId(null);
                startTaskWithAgent(targetId);
              }}
            >
              {tr("用 TA 发起任务", "Start Task with {name}", { name: selectedPartner.agent.name })}
            </button>
            {!selectedPartner.isChief && typeof store.setChiefPartner === "function" && (
              <button
                type="button"
                className="m-btn m-btn-secondary m-btn-block"
                disabled={!store.workstationOnline || settingChief}
                onClick={() => { void handleSetChief(selectedPartner.agent.id); }}
              >
                {settingChief && <span className="m-spinner is-sm" />}
                <span>{tr("设为首席搭档", "Set as Chief of Staff")}</span>
              </button>
            )}
          </div>
        ) : undefined}
      >
        {selectedPartner && (
          <div className="m-partner-profile-sheet">
            <div className="m-partner-profile-hero">
              <PartnerAvatar
                agent={selectedPartner.agent}
                size="lg"
                animated={selectedPartner.liveStatus.isBusy}
                scene={selectedPartner.liveStatus.avatarScene}
                dotState={selectedPartner.liveStatus.isBusy ? "busy" : undefined}
              />
              <div className="m-partner-profile-head-copy">
                <div className="m-partner-hero-title-row">
                  <strong className="m-partner-profile-name">{selectedPartner.agent.name}</strong>
                  {selectedPartner.isChief && (
                    <span className="m-pill is-accent">{tr("首席搭档", "Chief of Staff")}</span>
                  )}
                  <span className={`m-pill ${selectedPartner.liveStatus.badgeLabel ? liveStatusToneClass(selectedPartner.liveStatus) : "is-ready"}`}>
                    {selectedPartner.liveStatus.badgeLabel || tr("随时待命", "Ready")}
                  </span>
                </div>
                {selectedPartner.agent.roleTitle && (
                  <p className="m-partner-profile-role">{selectedPartner.agent.roleTitle}</p>
                )}
              </div>
            </div>

            {selectedPartner.agent.description && (
              <p className="m-partner-profile-bio">{selectedPartner.agent.description}</p>
            )}

            <div className="m-list-group">
              <div className="m-list-cell is-static">
                <span className="m-cell-body">
                  <span className="m-cell-title">{tr("引擎与模型", "Engine & Model")}</span>
                </span>
                <span className="m-cell-value">{selectedPartner.engineSummary}</span>
              </div>
              <div className="m-list-cell is-static">
                <span className="m-cell-body">
                  <span className="m-cell-title">{tr("安全边界", "Safety Boundary")}</span>
                </span>
                <span className="m-cell-value">
                  {safetyBoundaryLabel(selectedPartner.agent.executionSafetyMode, tr)}
                </span>
              </div>
              <div className="m-list-cell is-static">
                <span className="m-cell-body">
                  <span className="m-cell-title">{tr("活跃任务", "Active Tasks")}</span>
                </span>
                <span className="m-cell-value">
                  {selectedPartner.activeTaskCount > 0
                    ? tr("{n} 项推进中", "{n} active", { n: selectedPartner.activeTaskCount })
                    : tr("当前空闲", "Idle")}
                </span>
              </div>
            </div>
          </div>
        )}
      </MobileBottomSheet>

      {/* External Channel Quick Action Sheet */}
      <MobileBottomSheet
        open={Boolean(actionChannel)}
        title={actionChannel?.title}
        subtitle={actionChannel?.subtitle}
        onClose={() => setActionChannel(null)}
      >
        {actionChannel && (
          <>
            <button
              type="button"
              className="m-action-item"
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
            >
              <span>{tr("打开外部对话", "Open External Chat")}</span>
              <ChevronRightIcon />
            </button>
            {onPromoteExternalToTask && (
              <button
                type="button"
                className="m-action-item"
                onClick={() => {
                  const target = actionChannel;
                  setActionChannel(null);
                  onPromoteExternalToTask(target.channel, target.title);
                }}
              >
                <span>{tr("转为任务", "Promote to Task")}</span>
                <ChevronRightIcon />
              </button>
            )}
          </>
        )}
      </MobileBottomSheet>

      {/* Legacy Direct Chats Bottom Sheet */}
      <MobileBottomSheet
        open={legacySheetOpen && legacyLocalChannels.length > 0}
        tall
        title={tr("历史私聊记录", "Legacy Direct Chats")}
        subtitle={tr("共 {n} 条旧版私聊与独立话题", "{n} legacy direct chats & topics", { n: legacyLocalChannels.length })}
        onClose={() => setLegacySheetOpen(false)}
        footer={(
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-block m-legacy-migrate-btn"
            disabled={!store.workstationOnline || migratingLegacy || !store.migrateLegacyChats}
            onClick={() => { void handleMigrateLegacy(); }}
          >
            {migratingLegacy && <span className="m-spinner is-sm" />}
            <span>{tr("归档历史私聊至任务", "Archive Legacy Chats to Tasks")}</span>
          </button>
        )}
      >
        <p className="m-legacy-migrate-note">
          {tr(
            "旧版伙伴私聊与独立话题可无损归档为历史任务，保留完整记录并保持伙伴列表清爽。",
            "Legacy partner chats and topics can be losslessly archived into historical tasks.",
          )}
        </p>
        <div className="m-list-group">
          {legacyLocalChannels.map((ch) => {
            const ag = ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined;
            const unread = isMobileChannelUnread(ch);
            return (
              <button
                key={ch.id}
                type="button"
                className="m-list-cell"
                data-unread={unread || undefined}
                onClick={() => {
                  setLegacySheetOpen(false);
                  onOpenChat({
                    channelId: ch.id,
                    agentId: ch.primaryAgentId,
                    title: ch.title || ag?.name || tr("历史私聊", "Legacy Chat"),
                    subtitle: ag?.name,
                  });
                }}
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
      </MobileBottomSheet>
    </>
  );
}
