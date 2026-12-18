import { useMemo, useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import { buildMobilePartnerRows, formatMobileTime, resolveAgentAvatarEmoji } from "./mobile-helpers.ts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  MobileAvatar,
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
  onOpenOrgSwitcher,
}: {
  store: MobileWorkspaceStore;
  onOpenChat: (target: MobileChatTarget) => void;
  onOpenOrgSwitcher: () => void;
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
        left={
          store.activeOrg ? (
            <button
              type="button"
              className="m-org-pill-btn"
              onClick={onOpenOrgSwitcher}
              aria-label={tr("切换工作空间", "Switch workspace")}
            >
              <span className="m-org-dot" style={{ background: store.activeOrg.color || "var(--m-accent)" }} />
              <span>{store.activeOrg.name}</span>
              <ChevronDownIcon />
            </button>
          ) : null
        }
        title={tr("伙伴", "Partners")}
        subtitle={
          store.onlineWorkstations.length > 0
            ? tr("{n} 台电脑在线", "{n} desktop online", { n: store.onlineWorkstations.length })
            : tr("云端离线排队模式", "Cloud queue mode")
        }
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

      <div className="m-scroll">
        <div className="m-tab-scroll-pad">
          {store.loading ? (
            <div className="m-empty">
              <span className="m-spinner" />
              <p>{tr("正在同步伙伴列表…", "Loading Partners…")}</p>
            </div>
          ) : partners.length === 0 ? (
            <div className="m-empty">
              <div className="m-empty-icon">
                <PartnersTabIcon active />
              </div>
              <h3>{query ? tr("没有匹配的伙伴", "No matching Partners") : tr("还没有可用伙伴", "No Partners Yet")}</h3>
              <p>
                {tr(
                  "在桌面端 Keyline 登录同一账号后，你配置的全部数字伙伴与对话记录会同步到这里。",
                  "Sign in with the same account on Keyline Desktop to sync all your AI Partners and chats here.",
                )}
              </p>
            </div>
          ) : (
            <div className="m-list-group">
              {partners.map((row) => {
                const { agent, directChannel, liveStatus, lastActivityAt } = row;
                const channelId = directChannel?.id || `channel:${agent.id}`;
                const statusDot =
                  liveStatus.badgeKind === "approval"
                    ? "warn"
                    : liveStatus.isBusy
                      ? "busy"
                      : store.onlineWorkstations.length > 0
                        ? "online"
                        : null;

                return (
                  <button
                    key={agent.id}
                    type="button"
                    className="m-list-cell has-avatar"
                    onClick={() =>
                      onOpenChat({
                        channelId,
                        agentId: agent.id,
                        title: agent.name,
                        subtitle: agent.roleTitle || agent.description,
                      })
                    }
                  >
                    <MobileAvatar
                      name={agent.name}
                      emoji={resolveAgentAvatarEmoji(agent)}
                      color={agent.avatar?.color}
                      size="md"
                      statusDot={statusDot}
                    />
                    <div className="m-cell-body">
                      <div className="m-cell-top">
                        <span className="m-cell-title">{agent.name}</span>
                        <span className="m-cell-time">{formatMobileTime(lastActivityAt)}</span>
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
                                  ? "is-info"
                                  : "is-muted"
                            }`}
                          >
                            {liveStatus.badgeLabel}
                          </span>
                        )}
                      </div>
                    </div>
                    <ChevronRightIcon />
                  </button>
                );
              })}
            </div>
          )}

          {topicChannels.length > 0 && (
            <>
              <div className="m-section-head">
                <span>{tr("独立对话 ({n})", "Topics ({n})", { n: topicChannels.length })}</span>
              </div>
              <div className="m-list-group">
                {topicChannels.slice(0, 20).map((ch) => {
                  const ag = ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      className="m-list-cell"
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
                          <span className="m-cell-time">{formatMobileTime(ch.lastActivityAt)}</span>
                        </div>
                        {ag && <span className="m-cell-sub">@{ag.name}</span>}
                      </div>
                      <ChevronRightIcon />
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
