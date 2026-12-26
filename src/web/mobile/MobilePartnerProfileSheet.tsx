import { useMemo, useState } from "react";
import type { AgentProfile, Channel, ExternalChannelLink } from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { countPendingChatApprovalsByChannel } from "../../shared/approval-presentation.ts";
import { formatExternalChannelBadge } from "../../shared/external-message-origin.ts";
import { useI18n } from "../../shared/i18n.ts";
import {
  formatMobileTime,
  isMobileChannelUnread,
  type MobilePartnerRowViewModel,
} from "./mobile-helpers.ts";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  ChevronRightIcon,
  ExternalPlatformIcon,
  MobileBottomSheet,
  PlusIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function liveStatusToneClass(liveStatus: MobilePartnerRowViewModel["liveStatus"]): string {
  if (liveStatus.badgeKind === "approval") return "is-warn";
  if (liveStatus.badgeKind === "chat" || liveStatus.isBusy) return "is-busy";
  return "is-muted";
}

export function safetyBoundaryLabel(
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

function BoundExternalChannelsSection({
  partner,
  pendingByChannel,
  onOpenExternalChannel,
}: {
  partner: MobilePartnerRowViewModel;
  pendingByChannel?: ReadonlyMap<string, number>;
  onOpenExternalChannel?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();
  if (partner.externalChannels.length === 0) return null;

  return (
    <div className="m-partner-bound-channels" aria-label={tr("已绑定外部消息", "Bound External Channels")}>
      <div className="m-partner-bound-title">
        {tr("已绑定外部消息 ({n})", "Bound External Channels ({n})", { n: partner.externalChannels.length })}
      </div>
      <div className="m-list-group">
        {partner.externalChannels.map((ch) => {
          const extLink = (ch as Channel & { externalLink?: ExternalChannelLink }).externalLink;
          const badge = formatExternalChannelBadge(ch, extLink);
          const title = badge.cleanTitle || ch.title || tr("外部会话", "External Chat");
          const subtitle = [badge.channelScopeLabel, partner.agent.name].filter(Boolean).join(" · ");
          const unread = isMobileChannelUnread(ch);
          const pendingCount = pendingByChannel?.get(ch.id) ?? 0;

          return (
            <button
              key={ch.id}
              type="button"
              className="m-list-cell m-partner-bound-row"
              data-unread={unread || undefined}
              onClick={() => onOpenExternalChannel?.({
                channelId: ch.id,
                agentId: ch.primaryAgentId || partner.agent.id,
                title,
                subtitle,
              })}
            >
              <ExternalPlatformIcon
                platformKey={badge.platformKey}
                scopeKind={badge.scopeKind}
                platformLabel={badge.platformLabel}
                size={26}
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
                  {pendingCount > 0 && (
                    <span className="m-pill is-warn">
                      {tr("{n} 待审批", "{n} pending", { n: pendingCount })}
                    </span>
                  )}
                </div>
              </div>
              <ChevronRightIcon />
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function MobilePartnerProfileContent({
  partner,
  pendingByChannel,
  onOpenExternalChannel,
}: {
  partner: MobilePartnerRowViewModel;
  pendingByChannel?: ReadonlyMap<string, number>;
  onOpenExternalChannel?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();

  return (
    <div className="m-partner-profile-sheet">
      <div className="m-partner-profile-hero">
        <PartnerAvatar
          agent={partner.agent}
          size="lg"
          animated={partner.liveStatus.isBusy}
          scene={partner.liveStatus.avatarScene}
          dotState={partner.liveStatus.isBusy ? "busy" : undefined}
        />
        <div className="m-partner-profile-head-copy">
          <div className="m-partner-hero-title-row">
            <strong className="m-partner-profile-name">{partner.agent.name}</strong>
            {partner.isChief && (
              <span className="m-pill is-accent">{tr("首席搭档", "Chief of Staff")}</span>
            )}
            <span className={`m-pill ${partner.liveStatus.badgeLabel ? liveStatusToneClass(partner.liveStatus) : "is-ready"}`}>
              {partner.liveStatus.badgeLabel || tr("随时待命", "Ready")}
            </span>
          </div>
          {partner.agent.roleTitle && (
            <p className="m-partner-profile-role">{partner.agent.roleTitle}</p>
          )}
        </div>
      </div>

      {partner.agent.description && (
        <p className="m-partner-profile-bio">{partner.agent.description}</p>
      )}

      <div className="m-list-group">
        <div className="m-list-cell is-static">
          <span className="m-cell-body">
            <span className="m-cell-title">{tr("引擎与模型", "Engine & Model")}</span>
          </span>
          <span className="m-cell-value">{partner.engineSummary}</span>
        </div>
        <div className="m-list-cell is-static">
          <span className="m-cell-body">
            <span className="m-cell-title">{tr("安全边界", "Safety Boundary")}</span>
          </span>
          <span className="m-cell-value">
            {safetyBoundaryLabel(partner.agent.executionSafetyMode, tr)}
          </span>
        </div>
        <div className="m-list-cell is-static">
          <span className="m-cell-body">
            <span className="m-cell-title">{tr("活跃任务", "Active Tasks")}</span>
          </span>
          <span className="m-cell-value">
            {partner.activeTaskCount > 0
              ? tr("{n} 项推进中", "{n} active", { n: partner.activeTaskCount })
              : tr("当前空闲", "Idle")}
          </span>
        </div>
      </div>

      <BoundExternalChannelsSection
        partner={partner}
        pendingByChannel={pendingByChannel}
        onOpenExternalChannel={onOpenExternalChannel}
      />
    </div>
  );
}

export function MobileChiefCommandContent({
  chief,
  specialists,
  legacyLocalChannels,
  workstationOnline = true,
  pendingByChannel,
  onStartTask,
  onSelectSpecialist,
  onOpenLegacyChats,
  onOpenExternalChannel,
}: {
  chief: MobilePartnerRowViewModel;
  specialists: readonly MobilePartnerRowViewModel[];
  legacyLocalChannels: readonly Channel[];
  workstationOnline?: boolean;
  pendingByChannel?: ReadonlyMap<string, number>;
  onStartTask?: (agentId: string) => void;
  onSelectSpecialist?: (agentId: string) => void;
  onOpenLegacyChats?: () => void;
  onOpenExternalChannel?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();
  const legacyHasUnread = useMemo(
    () => legacyLocalChannels.some((ch) => isMobileChannelUnread(ch)),
    [legacyLocalChannels],
  );

  return (
    <div className="m-chief-cmd-sheet">
      <section className="m-chief-cmd-hero-section" aria-label={tr("首席搭档", "Chief of Staff")}>
        <div className="m-partner-profile-hero">
          <PartnerAvatar
            agent={chief.agent}
            size="lg"
            animated
            scene={chief.liveStatus.avatarScene}
            dotState={chief.liveStatus.isBusy ? "busy" : undefined}
          />
          <div className="m-partner-profile-head-copy">
            <div className="m-partner-hero-title-row">
              <strong className="m-partner-profile-name">{chief.agent.name}</strong>
              <span className="m-pill is-accent">{tr("首席搭档", "Chief of Staff")}</span>
              <span className={`m-pill ${chief.liveStatus.badgeLabel ? liveStatusToneClass(chief.liveStatus) : "is-ready"}`}>
                {chief.liveStatus.badgeLabel || tr("随时待命", "Ready")}
              </span>
            </div>
            {chief.agent.roleTitle && (
              <p className="m-partner-profile-role">{chief.agent.roleTitle}</p>
            )}
          </div>
        </div>

        {chief.agent.description && (
          <p className="m-partner-profile-bio">{chief.agent.description}</p>
        )}

        <div className="m-list-group">
          <div className="m-list-cell is-static">
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("引擎与模型", "Engine & Model")}</span>
            </span>
            <span className="m-cell-value">{chief.engineSummary}</span>
          </div>
          <div className="m-list-cell is-static">
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("安全边界", "Safety Boundary")}</span>
            </span>
            <span className="m-cell-value">
              {safetyBoundaryLabel(chief.agent.executionSafetyMode, tr)}
            </span>
          </div>
          <div className="m-list-cell is-static">
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("活跃任务", "Active Tasks")}</span>
            </span>
            <span className="m-cell-value">
              {chief.activeTaskCount > 0
                ? tr("{n} 项推进中", "{n} active", { n: chief.activeTaskCount })
                : tr("当前空闲", "Idle")}
            </span>
          </div>
        </div>

        <BoundExternalChannelsSection
          partner={chief}
          pendingByChannel={pendingByChannel}
          onOpenExternalChannel={onOpenExternalChannel}
        />

        <button
          type="button"
          className="m-btn m-btn-primary m-btn-block m-chief-cmd-cta"
          onClick={() => onStartTask?.(chief.agent.id)}
        >
          <PlusIcon />
          <span>{tr("向首席发起任务", "New Task with Chief")}</span>
        </button>
      </section>

      <section className="m-chief-cmd-section" aria-label={tr("专精帮手", "Specialists")}>
        <div className="m-chief-cmd-section-head">
          <span>
            {specialists.length > 0
              ? tr("专精帮手 ({n})", "Specialists ({n})", { n: specialists.length })
              : tr("专精帮手", "Specialists")}
          </span>
        </div>

        {specialists.length > 0 ? (
          <div className="m-list-group m-chief-cmd-specialists">
            {specialists.map((row) => {
              const { agent, liveStatus, engineSummary, activeTaskCount } = row;
              const dotClass = liveStatus.badgeKind === "approval"
                ? "m-live-dot is-warn"
                : liveStatus.isBusy
                  ? "m-live-dot is-busy"
                  : workstationOnline
                    ? "m-live-dot"
                    : "m-live-dot is-off";
              const statusLabel = liveStatus.badgeLabel
                || (workstationOnline ? tr("随时待命", "Ready") : tr("离线", "Offline"));

              return (
                <div key={agent.id} className="m-chief-cmd-specialist-item">
                  <button
                    type="button"
                    className="m-list-cell m-chief-cmd-specialist-row"
                    data-busy={liveStatus.isBusy || undefined}
                    aria-haspopup="dialog"
                    aria-label={tr("查看 {name} 详情", "View {name} details", { name: agent.name })}
                    onClick={() => onSelectSpecialist?.(agent.id)}
                  >
                    <PartnerAvatar
                      agent={agent}
                      size="sm"
                      animated={liveStatus.isBusy}
                      scene={liveStatus.avatarScene}
                      dotState={liveStatus.isBusy ? "busy" : undefined}
                    />
                    <div className="m-cell-body">
                      <div className="m-chief-cmd-specialist-top">
                        <span className="m-chief-cmd-specialist-name">{agent.name}</span>
                        <span className={dotClass} title={statusLabel} aria-label={statusLabel} />
                        {liveStatus.badgeLabel && (
                          <span className={`m-pill ${liveStatusToneClass(liveStatus)}`}>
                            {liveStatus.badgeLabel}
                          </span>
                        )}
                      </div>
                      <div className="m-chief-cmd-specialist-meta">
                        <span>{engineSummary}</span>
                        {activeTaskCount > 0 && !liveStatus.badgeLabel && (
                          <span>· {tr("{n} 项推进中", "{n} active", { n: activeTaskCount })}</span>
                        )}
                      </div>
                    </div>
                    {!onStartTask && <ChevronRightIcon />}
                  </button>
                  {onStartTask && (
                    <button
                      type="button"
                      className="m-chief-cmd-dispatch-btn"
                      aria-label={tr("给 {name} 派活", "Assign task to {name}", { name: agent.name })}
                      onClick={() => onStartTask(agent.id)}
                    >
                      <span className="m-chief-cmd-dispatch-pill">{tr("派活", "Assign")}</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="m-chief-cmd-empty-note">
            {tr(
              "当前由首席搭档统一处理全部任务，可在电脑端随时添专精帮手。",
              "Your Chief of Staff handles all tasks. Add specialists anytime on desktop.",
            )}
          </p>
        )}
      </section>

      {legacyLocalChannels.length > 0 && (
        <div className="m-list-group m-chief-cmd-legacy-group">
          <button
            type="button"
            className="m-list-cell m-chief-cmd-legacy-row"
            aria-haspopup="dialog"
            onClick={() => onOpenLegacyChats?.()}
          >
            <span className="m-cell-body">
              <span className="m-chief-cmd-legacy-title">
                {tr("历史私聊记录 ({n})", "Legacy Direct Chats ({n})", { n: legacyLocalChannels.length })}
              </span>
            </span>
            {legacyHasUnread && (
              <span className="m-unread-dot" aria-label={tr("有未读历史私聊", "Unread legacy chat")} />
            )}
            <ChevronRightIcon />
          </button>
        </div>
      )}
    </div>
  );
}

export function MobileChiefCommandSheet({
  open,
  chief,
  specialists,
  legacyLocalChannels,
  store,
  onClose,
  onStartTask,
  onSelectSpecialist,
  onOpenLegacyChats,
  onOpenChat,
}: {
  open: boolean;
  chief: MobilePartnerRowViewModel | null;
  specialists: readonly MobilePartnerRowViewModel[];
  legacyLocalChannels: readonly Channel[];
  store: MobileWorkspaceStore;
  onClose: () => void;
  onStartTask: (agentId: string) => void;
  onSelectSpecialist: (agentId: string) => void;
  onOpenLegacyChats: () => void;
  onOpenChat?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();
  const pendingByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(store.pendingApprovals ?? []),
    [store.pendingApprovals],
  );

  return (
    <MobileBottomSheet
      open={open && Boolean(chief)}
      tall
      title={tr("首席搭档", "Chief of Staff")}
      subtitle={chief
        ? (specialists.length > 0
          ? tr("{name} · 统筹 {n} 位专精帮手", "{name} · {n} specialists", { name: chief.agent.name, n: specialists.length })
          : chief.agent.name)
        : undefined}
      onClose={onClose}
    >
      {chief && (
        <MobileChiefCommandContent
          chief={chief}
          specialists={specialists}
          legacyLocalChannels={legacyLocalChannels}
          workstationOnline={store.workstationOnline}
          pendingByChannel={pendingByChannel}
          onStartTask={(agentId) => {
            onClose();
            onStartTask(agentId);
          }}
          onSelectSpecialist={(agentId) => {
            onClose();
            onSelectSpecialist(agentId);
          }}
          onOpenLegacyChats={() => {
            onClose();
            onOpenLegacyChats();
          }}
          onOpenExternalChannel={onOpenChat ? (target) => {
            onClose();
            onOpenChat(target);
          } : undefined}
        />
      )}
    </MobileBottomSheet>
  );
}

export function MobilePartnerProfileSheet({
  partner,
  store,
  onClose,
  onStartTask,
  onOpenChat,
}: {
  partner: MobilePartnerRowViewModel | null;
  store: MobileWorkspaceStore;
  onClose: () => void;
  onStartTask: (agentId: string) => void;
  onOpenChat?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();
  const [settingChief, setSettingChief] = useState(false);

  const pendingByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(store.pendingApprovals ?? []),
    [store.pendingApprovals],
  );

  const handleSetChief = async (agentId: string) => {
    if (settingChief || !store.workstationOnline || !store.setChiefPartner) return;
    setSettingChief(true);
    try {
      await store.setChiefPartner(agentId);
      onClose();
    } catch (err) {
      store.showToast?.(
        err instanceof Error ? err.message : tr("设置首席搭档失败，请稍后重试", "Failed to set Chief of Staff"),
        "error",
      );
    } finally {
      setSettingChief(false);
    }
  };

  return (
    <MobileBottomSheet
      open={Boolean(partner)}
      title={partner?.agent.name}
      subtitle={partner?.isChief ? tr("首席搭档", "Chief of Staff") : tr("专精数字伙伴", "Specialist Partner")}
      onClose={onClose}
      footer={partner ? (
        <div className="m-partner-profile-footer">
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-block"
            onClick={() => {
              const targetId = partner.agent.id;
              onClose();
              onStartTask(targetId);
            }}
          >
            {tr("用 TA 发起任务", "Start Task with {name}", { name: partner.agent.name })}
          </button>
          {!partner.isChief && typeof store.setChiefPartner === "function" && (
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-block"
              disabled={!store.workstationOnline || settingChief}
              onClick={() => { void handleSetChief(partner.agent.id); }}
            >
              {settingChief && <span className="m-spinner is-sm" />}
              <span>{tr("设为首席搭档", "Set as Chief of Staff")}</span>
            </button>
          )}
        </div>
      ) : undefined}
    >
      {partner && (
        <MobilePartnerProfileContent
          partner={partner}
          pendingByChannel={pendingByChannel}
          onOpenExternalChannel={onOpenChat ? (target) => {
            onClose();
            onOpenChat(target);
          } : undefined}
        />
      )}
    </MobileBottomSheet>
  );
}

export function MobileLegacyChatsSheet({
  open,
  channels,
  store,
  onClose,
  onOpenChat,
}: {
  open: boolean;
  channels: readonly Channel[];
  store: MobileWorkspaceStore;
  onClose: () => void;
  onOpenChat?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();
  const [migratingLegacy, setMigratingLegacy] = useState(false);

  const handleMigrateLegacy = async () => {
    if (migratingLegacy || !store.workstationOnline || !store.migrateLegacyChats) return;
    setMigratingLegacy(true);
    try {
      await store.migrateLegacyChats();
      onClose();
    } catch (err) {
      store.showToast?.(
        err instanceof Error ? err.message : tr("归档历史私聊失败，请稍后重试", "Failed to archive legacy chats"),
        "error",
      );
    } finally {
      setMigratingLegacy(false);
    }
  };

  return (
    <MobileBottomSheet
      open={open && channels.length > 0}
      tall
      title={tr("历史私聊记录", "Legacy Direct Chats")}
      subtitle={tr("共 {n} 条旧版私聊与独立话题", "{n} legacy direct chats & topics", { n: channels.length })}
      onClose={onClose}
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
          "旧版伙伴私聊与独立话题可无损归档为历史任务，保留完整记录并保持工作区清爽。",
          "Legacy partner chats and topics can be losslessly archived into historical tasks.",
        )}
      </p>
      <div className="m-list-group">
        {channels.map((ch) => {
          const ag = ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined;
          const unread = isMobileChannelUnread(ch);
          return (
            <button
              key={ch.id}
              type="button"
              className="m-list-cell"
              data-unread={unread || undefined}
              onClick={() => {
                onClose();
                onOpenChat?.({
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
  );
}
