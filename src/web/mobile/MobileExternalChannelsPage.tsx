import { useEffect, useMemo, useRef, useState } from "react";
import type { Channel, ExternalChannelLink } from "../../../packages/agent/protocol.ts";
import { selectExternalChannels } from "../../panels/chat-channel-model.ts";
import { countPendingChatApprovalsByChannel } from "../../shared/approval-presentation.ts";
import { formatExternalChannelBadge } from "../../shared/external-message-origin.ts";
import { useI18n } from "../../shared/i18n.ts";
import { WorkspaceLoading } from "../../shared/WorkspaceLoading.tsx";
import {
  formatMobileTime,
  isMobileChannelUnread,
} from "./mobile-helpers.ts";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  BackChevronIcon,
  ChevronRightIcon,
  ExternalMessagesIcon,
  ExternalPlatformIcon,
  MobileBottomSheet,
  MobileNavBar,
  MoreIcon,
  RefreshIcon,
  SearchIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileExternalChannelsPage({
  store,
  active = true,
  backLabel,
  onBack,
  onOpenChat,
  onPromoteExternalToTask,
}: {
  store: MobileWorkspaceStore;
  active?: boolean;
  backLabel?: string;
  onBack: () => void;
  onOpenChat: (target: MobileChatTarget) => void;
  onPromoteExternalToTask?: (channel: Channel, cleanTitle: string) => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [actionChannel, setActionChannel] = useState<{
    channel: Channel;
    title: string;
    subtitle: string;
  } | null>(null);

  const prevActiveRef = useRef(active);
  useEffect(() => {
    if (active && !prevActiveRef.current) {
      void store.refreshWorkspace?.({ silent: true });
    }
    prevActiveRef.current = active;
  }, [active, store]);

  const pendingByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(store.pendingApprovals ?? []),
    [store.pendingApprovals],
  );

  const allExternalChannels = useMemo(
    () => selectExternalChannels(store.channels ?? [], store.agentsById, ""),
    [store.channels, store.agentsById],
  );

  const showSearch = allExternalChannels.length > 5;

  const externalChannels = useMemo(
    () => (showSearch && query.trim()
      ? selectExternalChannels(store.channels ?? [], store.agentsById, query)
      : allExternalChannels),
    [showSearch, query, store.channels, store.agentsById, allExternalChannels],
  );

  const anySheetOpen = Boolean(actionChannel);

  return (
    <section className="m-pushed-page" aria-label={tr("外部消息", "External Messages")}>
      <MobileNavBar
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{backLabel || tr("任务", "Tasks")}</span>
          </button>
        }
        title={tr("外部消息", "External Messages")}
        subtitle={allExternalChannels.length > 0
          ? tr("{n} 个已连接外部会话", "{n} connected channels", { n: allExternalChannels.length })
          : undefined}
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            aria-label={tr("刷新外部消息", "Refresh external messages")}
            onClick={() => { void store.refreshWorkspace?.({ silent: false }); }}
          >
            <RefreshIcon spinning={store.refreshing} />
          </button>
        }
      />

      {showSearch && (
        <div className="m-search-wrap" inert={anySheetOpen}>
          <div className="m-search-box">
            <SearchIcon />
            <input
              ref={searchRef}
              type="search"
              aria-label={tr("搜索外部消息", "Search external messages")}
              placeholder={tr("搜索群聊、平台或绑定伙伴", "Search chats, platforms, or partners")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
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

      <div className="m-scroll" inert={anySheetOpen}>
        {store.loading && allExternalChannels.length === 0 ? (
          <WorkspaceLoading label={tr("正在读取外部消息", "Loading external messages")} />
        ) : externalChannels.length === 0 ? (
          <div className="m-empty">
            <div className="m-empty-icon">
              <ExternalMessagesIcon />
            </div>
            <h3>
              {query.trim()
                ? tr("没有匹配的外部消息", "No matching external chats")
                : tr("暂无外部消息", "No External Messages")}
            </h3>
            <p>
              {query.trim()
                ? tr("换个关键词试试。", "Try another search term.")
                : tr(
                    "在电脑端为伙伴接入飞书、微信、企微或钉钉后，外部会话会汇总在这里。",
                    "Connect Feishu, WeChat, WeCom, or DingTalk on desktop to see external chats here.",
                  )}
            </p>
          </div>
        ) : (
          <div className="m-scroll-pad">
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
          </div>
        )}
      </div>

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
    </section>
  );
}
