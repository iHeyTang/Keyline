import { useProviderUis } from "../plugins/provider-ui";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeylinePluginRecord } from "../../packages/agent/protocol.ts";
import { getPlatformLabels } from "../plugins/connector-catalog";
import { describeSidebarAccountDock } from "../panels/sidebar-account-presentation";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { UserMofliAvatar } from "../shared/UserMofliAvatar";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { trFor, useI18n } from "../shared/i18n";
import {
  getSettingsGroups,
  isAdvancedSettingsPage,
  isPureSubtabTarget,
  resolveSettingsLocation,
  searchSettings,
  type CanonicalSettingsPageId,
  type SettingsEntry,
  type SettingsLocation,
  type SettingsPageId,
} from "./settings-navigation";

function catalogTargets(plugins: KeylinePluginRecord[]) {
  const zh = getPlatformLabels((cn, en) => trFor("zh-CN", cn, en));
  const en = getPlatformLabels((cn, en) => trFor("en-US", cn, en));
  const extensions: SettingsEntry[] = [];
  const coveredPlatforms = new Set<string>();
  for (const { slug, manifest, connectorPlatforms } of plugins) {
    const aliasTerms = [slug, ...(connectorPlatforms ?? [])];
    for (const platform of connectorPlatforms ?? []) {
      coveredPlatforms.add(platform);
      if (zh[platform]) aliasTerms.push(zh[platform]);
      if (en[platform]) aliasTerms.push(en[platform]);
    }
    extensions.push(["plugin:" + slug, manifest.name, manifest.name, aliasTerms.join(" ")]);
  }
  for (const id of Object.keys(zh)) {
    if (coveredPlatforms.has(id)) continue;
    extensions.push(["platform:" + id, zh[id], en[id], id]);
  }
  return { extensions };
}

export function SettingsRail({ page, cloudStatus, onSignIn, onNavigate }: {
  page: SettingsPageId;
  cloudStatus?: CloudStatusSnapshotView | null;
  onSignIn?: () => void;
  onNavigate: (page: SettingsPageId, target?: string) => void;
}) {
  const { locale, tr } = useI18n();
  const activePage = resolveSettingsLocation({ page }).page;
  const accountView = useMemo(() => describeSidebarAccountDock(cloudStatus), [cloudStatus, locale]);
  const groups = useMemo(() => getSettingsGroups(locale), [locale]);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(() => isAdvancedSettingsPage(activePage));
  const [avatarFailed, setAvatarFailed] = useState(false);
  const avatarUrl = accountView?.signedIn ? accountView.avatarUrl : undefined;
  useEffect(() => {
    setAvatarFailed(false);
  }, [avatarUrl]);
  const showAvatarImage = Boolean(accountView?.signedIn && avatarUrl && !avatarFailed);
  const searching = !!query.trim();
  const list = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const advancedListId = useId();
  const providerEntries = useProviderUis();
  const targets = useMemo(() => catalogTargets(plugins), [plugins, providerEntries]);
  const results = searching ? searchSettings(query, locale, targets) : [];
  const selected = Math.min(index, results.length - 1);

  useEffect(() => {
    if (isAdvancedSettingsPage(activePage)) {
      setAdvancedOpen(true);
    }
  }, [activePage]);

  useEffect(() => {
    if (!searching || !isTauri()) return;
    let cancelled = false;
    void invoke<KeylinePluginRecord[]>("agent_workspace_rpc", { method: "plugins_list", args: {} })
      .then(records => { if (!cancelled && Array.isArray(records)) setPlugins(records); })
      .catch(() => {}); // Built-in settings are searchable even when the agent is offline.
    return () => { cancelled = true; };
  }, [searching]);

  useLayoutEffect(() => {
    list.current?.querySelector(searching ? '[aria-selected="true"]' : '[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [activePage, searching, selected, query, advancedOpen]);

  function navigate(next: SettingsPageId, target?: string) {
    setQuery("");
    setIndex(0);
    onNavigate(next, target);
  }

  function triggerAccountSignIn() {
    if (onSignIn) {
      onSignIn();
      return;
    }
    const expiredReason = accountView && !accountView.signedIn ? accountView.sessionEndedReason : "";
    openKeylineAccountAuthModal({
      contextHint: expiredReason
        ? tr(
            "上次登录已失效（{reason}），重新登录后恢复远程访问与异机审批。",
            "Previous sign-in ended ({reason}). Sign in again to restore remote access and approvals.",
            { reason: expiredReason },
          )
        : tr(
            "登录后可从手机或其他电脑远程访问本机、处理异机审批，并体验内置 AI。",
            "Sign in to access this computer remotely from mobile or another device, handle approvals, and use built-in AI.",
          ),
    });
  }

  const accountState = !accountView
    ? "loading"
    : accountView.signedIn
      ? "signed-in"
      : accountView.expired
        ? "expired"
        : "guest";

  return (
    <aside className="pp-settings-rail" aria-label={tr("系统设置分类", "Settings categories")}>
      <div className="pp-settings-search">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="6.8" cy="6.8" r="4.7" /><path d="m10.4 10.4 3.5 3.5" strokeLinecap="round" />
        </svg>
        <input ref={input} role="combobox" aria-expanded={searching} aria-controls={searching ? listId : undefined}
          aria-activedescendant={selected >= 0 ? listId + selected : undefined}
          placeholder={tr("搜索设置", "Search settings")} aria-label={tr("搜索设置", "Search settings")}
          value={query} onChange={event => { setQuery(event.target.value); setIndex(0); }}
          onKeyDown={event => {
            if (!query || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") setQuery("");
            else if (!results.length) return;
            else if (event.key === "ArrowDown") setIndex((selected + 1) % results.length);
            else if (event.key === "ArrowUp") setIndex((selected + results.length - 1) % results.length);
            else if (event.key === "Enter") navigate(results[selected].page, results[selected].target);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }} />
        {query && <button type="button" aria-label={tr("清空搜索", "Clear search")}
          onClick={() => { setQuery(""); input.current?.focus(); }}>×</button>}
      </div>
      <nav className="pp-settings-rail-scroll" ref={list}>
        {searching ? (
          <div className="pp-settings-nav-group" id={listId} role="listbox" aria-label={tr("搜索结果", "Search results")}>
            {!results.length && <span className="pp-settings-nav-title" role="status">{tr("未找到相关设置", "No matching settings")}</span>}
            {results.map(({ page: hitPage, target, label, section }, i) => (
              <button key={hitPage + ":" + (target ?? "")} type="button" role="option" id={listId + i}
                aria-selected={selected === i} className="pp-settings-nav-item pp-settings-result"
                onClick={() => navigate(hitPage, target)}>
                <SettingsNavIcon kind={hitPage} />
                <span>{label}<small>{section}</small></span>
              </button>
            ))}
          </div>
        ) : (
          <>
            <div
              className="pp-settings-account-card"
              data-state={accountState}
              data-active={activePage === "account" || undefined}
            >
              <button
                type="button"
                className="pp-settings-account-main"
                aria-current={activePage === "account" ? "page" : undefined}
                onClick={() => navigate("account")}
              >
                <span
                  className={`pp-settings-account-avatar is-${accountState}${
                    accountView?.signedIn ? (showAvatarImage ? " is-custom-img" : " is-mofli") : ""
                  }`}
                  aria-hidden="true"
                >
                  {accountView?.signedIn ? (
                    <>
                      {showAvatarImage ? (
                        <img
                          className="pp-settings-account-avatar-img"
                          src={avatarUrl}
                          alt=""
                          onError={() => setAvatarFailed(true)}
                        />
                      ) : (
                        <UserMofliAvatar
                          userId={cloudStatus?.user?.id}
                          displayName={accountView.displayName}
                          email={accountView.email}
                          size="sm"
                          className="pp-settings-account-avatar-mofli"
                        />
                      )}
                      <span className={`pp-settings-account-dot is-${accountView.presenceTone}`} />
                    </>
                  ) : (
                    <>
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="8" cy="5.4" r="2.6" />
                        <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
                      </svg>
                      {accountState === "expired" && (
                        <span className="pp-settings-account-dot is-connecting" />
                      )}
                    </>
                  )}
                </span>
                <span className="pp-settings-account-copy">
                  <span className="pp-settings-account-title">
                    {accountView?.signedIn
                      ? accountView.displayName
                      : accountState === "expired"
                        ? tr("登录已失效", "Sign-in expired")
                        : accountState === "guest"
                          ? tr("登录 Keyline", "Sign in to Keyline")
                          : tr("账号与余额", "Account & Balance")}
                  </span>
                  <span
                    className={`pp-settings-account-sub${
                      accountState === "expired" || (accountView?.signedIn && accountView.pendingApprovalCount > 0)
                        ? " is-warn"
                        : ""
                    }`}
                  >
                    {accountView?.signedIn
                      ? (accountView.pendingApprovalCount > 0
                        ? accountView.subtitle
                        : (accountView.email || accountView.presenceLabel))
                      : accountState === "expired"
                        ? tr("重新登录以恢复远程访问", "Sign in again for remote access")
                        : accountState === "guest"
                          ? tr("远程访问与异机审批", "Remote access & approvals")
                          : tr("管理登录、设备与余额", "Account, devices & balance")}
                  </span>
                </span>
                {accountView?.signedIn && accountView.pendingApprovalCount > 0 && (
                  <span className="pp-tab-badge" data-tone="warn" aria-hidden="true">
                    {accountView.pendingApprovalCount}
                  </span>
                )}
              </button>

              {accountView && !accountView.signedIn && (onSignIn || isTauri()) && (
                <button
                  type="button"
                  className={`pp-settings-account-cta${accountView.expired ? " is-expired" : ""}`}
                  onClick={triggerAccountSignIn}
                >
                  {accountView.expired
                    ? tr("重新登录", "Sign In Again")
                    : tr("登录 / 注册", "Sign In / Sign Up")}
                </button>
              )}
            </div>

            <div className="pp-settings-rail-divider pp-settings-account-divider" aria-hidden="true" />

            {groups.map(group => {
              if (!group.collapsible) {
                return (
                  <div key={group.id} className="pp-settings-nav-group">
                    {group.items
                      .filter(item => item.id !== "account")
                      .map(item => (
                        <button key={item.id} type="button" className="pp-settings-nav-item"
                          aria-current={activePage === item.id ? "page" : undefined}
                          onClick={() => navigate(item.id)}>
                          <SettingsNavIcon kind={item.id} />
                          <span>{item.label}</span>
                        </button>
                      ))}
                  </div>
                );
              }

              return (
                <div key={group.id} className="pp-settings-nav-group pp-settings-advanced-group">
                  <div className="pp-settings-rail-divider" aria-hidden="true" />
                  <button
                    type="button"
                    className="pp-settings-advanced-toggle"
                    aria-expanded={advancedOpen}
                    aria-controls={advancedListId}
                    onClick={() => setAdvancedOpen((open) => !open)}
                  >
                    <svg
                      className={`pp-settings-advanced-chevron${advancedOpen ? " is-open" : ""}`}
                      width="11"
                      height="11"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="m4.2 2.6 3.6 3.4-3.6 3.4" />
                    </svg>
                    <span className="pp-settings-advanced-label">{group.title}</span>
                    {!advancedOpen && (
                      <span className="pp-settings-advanced-count" aria-hidden="true">
                        {group.items.length}
                      </span>
                    )}
                  </button>
                  {advancedOpen && (
                    <div id={advancedListId} className="pp-settings-advanced-list">
                      {group.items.map(item => (
                        <button key={item.id} type="button" className="pp-settings-nav-item"
                          aria-current={activePage === item.id ? "page" : undefined}
                          onClick={() => navigate(item.id)}>
                          <SettingsNavIcon kind={item.id} />
                          <span>{item.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </nav>
    </aside>
  );
}

// Suspense and IPC-backed lists can mount the destination after the page itself.
export function useSettingsJump(location: SettingsLocation) {
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!root) return;
    root.scrollTop = 0;
    const resolved = resolveSettingsLocation(location);
    const { target } = resolved;
    if (!target || isPureSubtabTarget(resolved.page, target)) return;
    let highlighted: HTMLElement | null = null;
    let timer: number;
    const escaped = CSS.escape(target);
    const selector = '[data-settings-target="' + escaped + '"], [data-settings-targets~="' + escaped + '"]';
    const reveal = () => {
      const element = root.querySelector<HTMLElement>(selector);
      if (!element) return;
      observer.disconnect();
      window.clearTimeout(timer);
      highlighted = element;
      element.classList.add("pp-settings-highlight");
      element.scrollIntoView({ block: element.offsetHeight > root.clientHeight ? "start" : "center" });
      timer = window.setTimeout(() => element.classList.remove("pp-settings-highlight"), 1800);
    };
    const observer = new MutationObserver(reveal);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-settings-target", "data-settings-targets"] });
    timer = window.setTimeout(() => observer.disconnect(), 8000);
    reveal();
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      highlighted?.classList.remove("pp-settings-highlight");
    };
  }, [location]);
  return scroll;
}

function SettingsNavIcon({ kind }: { kind: CanonicalSettingsPageId }) {
  switch (kind) {
    case "partner":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 9.4 5.8 13 7.2 9.4 8.6 8 12.2 6.6 8.6 3 7.2 6.6 5.8 8 2.2Z" />
          <path d="M12.4 10.8v2.4M11.2 12h2.4" />
        </svg>
      );
    case "runtimes":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.2" />
          <path d="m5.2 6.4 1.8 1.6-1.8 1.6M8.3 9.6h2.4" />
        </svg>
      );
    case "general":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 4h3m3 0h6M2 12h6m3 0h3" />
          <circle cx="6.5" cy="4" r="1.5" /><circle cx="9.5" cy="12" r="1.5" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6h1.1a1.5 1.5 0 0 0 1.2-2.4 1.2 1.2 0 0 1 1-1.9h.7A1.8 1.8 0 0 0 13.8 7.7 5.8 5.8 0 0 0 8 2.2Z" />
          <circle cx="5.4" cy="7.2" r=".6" fill="currentColor" stroke="none" />
          <circle cx="7.4" cy="5.2" r=".6" fill="currentColor" stroke="none" />
          <circle cx="10.2" cy="5.8" r=".6" fill="currentColor" stroke="none" />
        </svg>
      );
    case "account":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="5.4" r="2.6" />
          <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
        </svg>
      );
    case "desktop":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="2.8" width="12" height="8.2" rx="1.8" />
          <path d="M5.6 13.4h4.8M8 11v2.4" />
        </svg>
      );
    case "extensions":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 2.6v2.2M9.8 2.6v2.2M4 4.8h8v3.1a4 4 0 0 1-8 0V4.8ZM8 11.9v1.9" />
        </svg>
      );
    case "security":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 12.8 4v3.8c0 2.9-2 5.1-4.8 5.9-2.8-.8-4.8-3-4.8-5.9V4L8 2.2Z" />
          <path d="M6.2 8.2 7.5 9.5l2.5-2.7" />
        </svg>
      );
    case "data":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="3" width="11" height="3.2" rx="1" />
          <path d="M3.5 6.2v6.1a1.2 1.2 0 0 0 1.2 1.2h6.6a1.2 1.2 0 0 0 1.2-1.2V6.2" />
          <path d="M6.6 9.4h2.8" />
        </svg>
      );
  }
}
