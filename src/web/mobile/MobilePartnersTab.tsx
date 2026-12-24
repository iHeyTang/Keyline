import { useMemo, useState, type ReactNode } from "react";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { useI18n } from "../../shared/i18n.ts";
import { WorkspaceLoading } from "../../shared/WorkspaceLoading.tsx";
import { buildMobilePartnerRows, formatMobileTime, isMobileChannelUnread } from "./mobile-helpers.ts";
import {
  MobileNavBar,
  PartnersTabIcon,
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

export function MobilePartnersTab({
  store,
  onOpenChat,
  leading,
}: {
  store: MobileWorkspaceStore;
  onOpenChat: (target: MobileChatTarget) => void;
  leading: ReactNode;
}) {
  const { tr } = useI18n();
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");

  const { partners, topicChannels } = useMemo(
    () =>
      buildMobilePartnerRows({
        agents: store.agents,
        channels: store.channels,
        approvals: store.pendingApprovals,
        liveRuns: store.liveRuns,
        activeAsyncCommands: store.activeAsyncCommands,
        activeRunCountsByAgent: store.activeRunCountsByAgent,
        query,
      }),
    [
      store.agents,
      store.channels,
      store.pendingApprovals,
      store.liveRuns,
      store.activeAsyncCommands,
      store.activeRunCountsByAgent,
      query,
    ],
  );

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
              aria-label={tr("搜索伙伴", "Search partners")}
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
              onClick={() => { void store.refreshWorkspace({ silent: false }); }}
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
              placeholder={tr("搜索伙伴名称或职责", "Search partners or roles")}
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
      ) : partners.length === 0 ? (
        <div className="m-empty">
          <div className="m-empty-icon">
            <PartnersTabIcon active />
          </div>
          <h3>{query ? tr("没有匹配的伙伴", "No matching Partners") : store.workstationOnline
            ? tr("还没有可用伙伴", "No Partners Yet")
            : tr("暂无可查看的伙伴记录", "No saved partners")}</h3>
          <p>
            {store.workstationOnline
              ? tr("打开所选电脑上的 Keyline，配置伙伴后即可在这里对话。", "Set up a partner on the selected computer to chat here.")
              : tr("电脑上线后会重新读取伙伴列表。", "Partners will reload when the computer reconnects.")}
          </p>
        </div>
      ) : (
        <div className="m-flat-list">
          {partners.map((row) => {
            const { agent, directChannel, liveStatus, lastActivityAt, hasUnread } = row;
            const channelId = directChannel?.id || `channel:${agent.id}`;
            const dotState = liveStatus.isBusy ? "busy" : undefined;

            return (
              <button
                key={agent.id}
                type="button"
                className="m-flat-row has-avatar"
                data-unread={hasUnread || undefined}
                onClick={() =>
                  onOpenChat({
                    channelId,
                    agentId: agent.id,
                    title: agent.name,
                    subtitle: agent.roleTitle || agent.description,
                  })
                }
              >
                <PartnerAvatar
                  agent={agent}
                  size="md"
                  scene={liveStatus.avatarScene}
                  dotState={dotState}
                />
                <div className="m-cell-body">
                  <div className="m-cell-top">
                    <span className="m-cell-title">{agent.name}</span>
                    <span className="m-cell-time-group">
                      {hasUnread && (
                        <span
                          className="m-unread-dot"
                          aria-label={tr("有未读回复", "Unread reply")}
                        />
                      )}
                      <span className="m-cell-time">{formatMobileTime(lastActivityAt)}</span>
                    </span>
                  </div>
                  <div className="m-cell-top" style={{ gap: 6 }}>
                    <span className="m-cell-sub">
                      {agent.roleTitle || agent.description || tr("AI 数字伙伴 · 点击直接对话", "AI Partner · Tap to chat")}
                    </span>
                    {liveStatus.badgeLabel && (
                      <span
                        className={`m-pill ${
                          liveStatus.badgeKind === "approval"
                            ? "is-warn"
                            : liveStatus.badgeKind === "chat"
                              ? "is-busy"
                              : "is-muted"
                        }`}
                      >
                        {liveStatus.badgeLabel}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {topicChannels.length > 0 && (
        <div className="m-tab-pad" style={{ paddingTop: 14 }}>
          <div className="m-section-head">
            <span>{tr("独立对话 ({n})", "Topics ({n})", { n: topicChannels.length })}</span>
          </div>
          <div className="m-list-group">
            {topicChannels.slice(0, 20).map((ch) => {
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
                      title: ch.title || ag?.name || tr("独立对话", "Topic"),
                      subtitle: ag?.name,
                    })
                  }
                >
                  <div className="m-cell-body">
                    <div className="m-cell-top">
                      <span className="m-cell-title">{ch.title || tr("未命名对话", "Untitled Topic")}</span>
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
                </button>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
