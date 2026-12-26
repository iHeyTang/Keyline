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

      {partner.externalChannels.length > 0 && (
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
      )}
    </div>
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
