import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BrowserTabRevealPayload } from "../../packages/agent/browser/types.ts";
import {
  browserScopeId,
  canPresentBrowser,
  collectScopedAgentTabUrls,
  selectAutoOpenAgentBrowserTab,
} from "../shared/browser-collaboration";
import { Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, BrowserTabSnapshot, BrowserWorkspaceSnapshot } from "../../packages/agent/protocol.ts";
import {
  browserTabMatchesScope,
  type BrowserConversationScope,
} from "../shared/browser-library";
import { requestBrowserFavicons } from "../shared/browser-favicons";
import { useI18n } from "../shared/i18n";
import { BrowserFavicon } from "./BrowserFavicon";
import {
  SidebarExtensionGlyph,
  SidebarOpenFullGlyph,
  SidebarSettingsGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import type { SidebarTabInstance } from "./conversation-sidebar-tabs";
import { EmbeddedBrowserView } from "./EmbeddedBrowserView";

// Keep manual dismissals per conversation across workspace navigation, for this window only.
const dismissed = new Set<string>();

type DisplayedTab = Pick<BrowserTabSnapshot, "tabId" | "url">;

export function browserWorkbenchSource(tab: DisplayedTab | null) {
  if (!tab?.tabId || !/^https?:\/\//i.test(tab.url)) return null;
  let page: URL;
  try { page = new URL(tab.url); } catch { return null; }
  // Page titles can contain the full address, including private query parameters.
  // Keep the URL only for local identity and for validating the tab at send time.
  return {
    key: JSON.stringify(["browser", tab.tabId, tab.url]),
    label: page.hostname.slice(0, 80),
    kind: "browser" as const,
    browserTab: { tabId: tab.tabId, url: tab.url },
  };
}

/**
 * When a sidebar `browser` tab bound to a user-owned webpage is closed and no
 * other sidebar tab references that `browserTabId`, close the underlying native
 * browser tab to recycle resources. Agent-owned tabs remain alive in the
 * background (still reachable from the primary Browser workspace).
 */
export function maybeCloseRecycledBrowserTab(
  closedTab: SidebarTabInstance | null | undefined,
  remainingTabs: readonly SidebarTabInstance[],
  snapshot: BrowserWorkspaceSnapshot | null | undefined,
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void,
) {
  if (!closedTab || closedTab.extensionId !== "browser" || !closedTab.browserTabId) return;
  const browserTabId = closedTab.browserTabId;
  if (remainingTabs.some((t) => t.extensionId === "browser" && t.browserTabId === browserTabId)) return;
  const live = snapshot?.tabs.find((t) => t.tabId === browserTabId);
  if (!live || live.owner.kind !== "user") return;
  void invoke<BrowserWorkspaceSnapshot | { snapshot?: BrowserWorkspaceSnapshot }>("agent_workspace_rpc", {
    method: "browser_tab_close",
    args: { tabId: browserTabId },
  })
    .then((res) => {
      if (res && "tabs" in res) onSnapshotChange?.(res);
      else if (res && "snapshot" in res && res.snapshot) onSnapshotChange?.(res.snapshot);
    })
    .catch(() => {});
}

/**
 * Creates a new built-in browser tab for `url` and opens/binds it 1:1 into an
 * outer sidebar browser tab (falling back to external link handler on error).
 */
export function createAndOpenSidebarBrowserUrl(opts: {
  url: string;
  scopeArgs?: Record<string, string>;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  onOpenBrowserTab: (browserTabId: string | null) => void;
  onFallbackOpenLink?: (url: string) => void;
}) {
  const url = opts.url.trim();
  if (!url) return;
  void invoke<BrowserWorkspaceSnapshot | { tabId?: string; snapshot?: BrowserWorkspaceSnapshot }>("agent_workspace_rpc", {
    method: "browser_tab_create",
    args: {
      url,
      newTab: true,
      activate: true,
      ...(opts.scopeArgs ?? {}),
    },
  })
    .then((res) => {
      const snap = res && "tabs" in res ? res : res && "snapshot" in res ? res.snapshot : undefined;
      if (snap) opts.onSnapshotChange?.(snap);
      const createdId = (res && "tabId" in res && typeof res.tabId === "string" && res.tabId.trim())
        ? res.tabId.trim()
        : (snap?.activeTabId ?? null);
      opts.onOpenBrowserTab(createdId);
    })
    .catch(() => {
      opts.onFallbackOpenLink?.(url);
    });
}

export interface UseConversationBrowserExtensionOptions {
  enabled: boolean;
  visible: boolean;
  sidebarOpen?: boolean;
  sidebarActiveExtensionId?: string;
  onPresent: () => void;
  scope: BrowserConversationScope;
  snapshot?: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  preferredTabId?: string | null;
  occluded?: boolean;
  onOpenSettings?: () => void;
  onOpenFullBrowser?: (tabId?: string | null) => void;
  standalone?: boolean;
  canQuote?: boolean;
  primaryPartner?: AgentProfile | null;
  /** Binds a newly created or chosen `browserTabId` 1:1 to an outer sidebar `browser` tab. */
  onBindSidebarBrowserTab?: (sidebarTabId: string, browserTabId: string, title?: string) => void;
  /** Focuses an existing outer sidebar `browser` tab for `browserTabId`, or opens a new one. */
  onOpenBrowserTab?: (browserTabId: string) => void;
  /** Opens a new outer sidebar tab (blank if no url, or a browser tab loading url). */
  onRequestNewBrowserTab?: (url?: string) => void;
  /** Closes the given outer sidebar tab (⌘W in single-tab mode). */
  onRequestCloseSidebarTab?: (sidebarTabId: string) => void;
}

export function useConversationBrowserExtension({
  enabled,
  visible,
  sidebarOpen,
  sidebarActiveExtensionId,
  onPresent,
  scope,
  snapshot,
  onSnapshotChange,
  preferredTabId,
  occluded = false,
  onOpenSettings,
  onOpenFullBrowser,
  standalone = false,
  canQuote = true,
  primaryPartner = null,
  onBindSidebarBrowserTab,
  onOpenBrowserTab,
  onRequestNewBrowserTab,
  onRequestCloseSidebarTab,
}: UseConversationBrowserExtensionOptions): {
  extension: ConversationSidebarExtension;
  scopedTabCount: number;
  hasAwaitingTakeover: boolean;
  firstAwaitingTabId: string | null;
} {
  const { tr } = useI18n();
  const normalizedScope = useMemo<BrowserConversationScope>(() => ({
    kind: scope.kind,
    ...(scope.taskId ? { taskId: scope.taskId } : {}),
    ...(scope.channelId ? { channelId: scope.channelId } : {}),
    ...(scope.agentId ? { agentId: scope.agentId } : {}),
  }), [scope.kind, scope.taskId, scope.channelId, scope.agentId]);

  const key = browserScopeId(normalizedScope);
  const [displayed, setDisplayed] = useState<{ scope: string; tab: DisplayedTab } | null>(null);

  const handleTabDisplayedChange = useCallback((tab: DisplayedTab | null) => {
    setDisplayed(prev => {
      if (!tab) return null;
      if (prev?.scope === key && prev.tab.tabId === tab.tabId && prev.tab.url === tab.url) return prev;
      return { scope: key, tab: { tabId: tab.tabId, url: tab.url } };
    });
  }, [key]);

  const workbenchSource = useMemo(() => enabled && visible && !occluded && displayed?.scope === key
    ? browserWorkbenchSource(displayed.tab) : null, [enabled, visible, occluded, displayed, key]);
  const previous = useRef({ key, visible });
  useEffect(() => {
    if (enabled && visible) dismissed.delete(key);
    else if (enabled && previous.current.key === key && previous.current.visible) dismissed.add(key);
    previous.current = { key, visible };
  }, [key, enabled, visible]);

  const presentRef = useRef<(request: BrowserTabRevealPayload) => void>(() => {});
  presentRef.current = (request) => {
    const current = visible ? snapshot?.tabs.find((t) => t.tabId === snapshot.activeTabId) : undefined;
    if (!enabled || occluded || document.hidden || !canPresentBrowser(normalizedScope, request, dismissed.has(key), current)) return;
    if (onOpenBrowserTab) {
      onOpenBrowserTab(request.tabId);
    } else {
      onPresent();
    }
    void invoke<BrowserWorkspaceSnapshot>("agent_workspace_rpc", {
      method: "browser_tab_activate", args: { tabId: request.tabId },
    }).then((next) => onSnapshotChange?.(next)).catch(() => {});
  };
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const subscription = listen<BrowserTabRevealPayload>("browser-present-tab", ({ payload }) => {
      if (live && payload) presentRef.current(payload);
    }).catch(() => undefined);
    return () => { live = false; void subscription.then((stop) => stop?.()); };
  }, [enabled]);

  const seenAgentTabsRef = useRef<{ key: string; urls: Map<string, string> | null }>({
    key: "",
    urls: null,
  });
  const openTabForAgentRef = useRef<(tabId: string) => void>(() => {});
  openTabForAgentRef.current = (tabId) => {
    if (onOpenBrowserTab) {
      onOpenBrowserTab(tabId);
    } else {
      onPresent();
    }
  };
  useEffect(() => {
    if (!enabled) {
      seenAgentTabsRef.current = { key: "", urls: null };
      return;
    }
    if (seenAgentTabsRef.current.key !== key) {
      seenAgentTabsRef.current = { key, urls: null };
    }
    if (!snapshot || occluded || document.hidden) return;
    const currentTab = visible && displayed?.scope === key
      ? snapshot.tabs.find((t) => t.tabId === displayed.tab.tabId) ?? null
      : null;
    const sidebarShowingOtherPanel = Boolean(
      sidebarOpen
      && sidebarActiveExtensionId
      && sidebarActiveExtensionId !== "blank"
      && sidebarActiveExtensionId !== "browser",
    );
    const candidate = selectAutoOpenAgentBrowserTab(normalizedScope, snapshot.tabs, {
      dismissed: dismissed.has(key),
      currentTab,
      sidebarShowingOtherPanel,
      previousAgentTabUrls: seenAgentTabsRef.current.urls,
    });
    seenAgentTabsRef.current = {
      key,
      urls: collectScopedAgentTabUrls(normalizedScope, snapshot.tabs),
    };
    if (candidate) {
      openTabForAgentRef.current(candidate.tabId);
    }
  }, [enabled, key, snapshot, occluded, visible, displayed, sidebarOpen, sidebarActiveExtensionId, normalizedScope]);

  const scopedTabs = useMemo(() => {
    const tabs = snapshot?.tabs ?? [];
    return tabs.filter((tab) => browserTabMatchesScope(tab, normalizedScope));
  }, [snapshot?.tabs, normalizedScope]);

  // Keep favicons hydrated for background browser tabs even while the browser pane is unmounted.
  useEffect(() => {
    if (!enabled) return;
    const urls = (snapshot?.tabs ?? [])
      .map((t) => t.url)
      .filter((u) => /^https?:\/\//i.test(u));
    if (urls.length > 0) {
      requestBrowserFavicons(urls);
    }
  }, [enabled, snapshot?.tabs]);

  const firstAwaitingTab = useMemo(
    () => scopedTabs.find((tab) => tab.controlState === "awaiting_human" || (tab.controlState === "human" && !!tab.owner.runId)) ?? null,
    [scopedTabs],
  );
  const hasAwaitingTakeover = Boolean(firstAwaitingTab);

  const extension = useMemo<ConversationSidebarExtension>(() => ({
    id: "browser",
    label: tr("浏览器", "Browser"),
    icon: "browser",
    keepAlive: false,
    workbenchSource,
    resolveTabLabel: (tab) => {
      if (!tab.browserTabId) return tr("浏览器", "Browser");
      const liveTab = snapshot?.tabs.find((item) => item.tabId === tab.browserTabId);
      if (!liveTab) return tab.title || tr("浏览器", "Browser");
      const liveTitle = liveTab.title?.trim();
      if (liveTitle && liveTitle !== "about:blank") return liveTitle;
      const src = browserWorkbenchSource(liveTab);
      return src?.label || tab.title || tr("浏览器", "Browser");
    },
    renderTabIcon: (tab) => {
      if (!tab.browserTabId) return null;
      const liveTab = snapshot?.tabs.find((item) => item.tabId === tab.browserTabId);
      if (!liveTab || !/^https?:\/\//i.test(liveTab.url)) return null;
      return (
        <BrowserFavicon
          url={liveTab.url}
          size={14}
          className="pp-ws-tab-favicon"
          fallback={<SidebarExtensionGlyph kind="browser" size={13} />}
        />
      );
    },
    resolveTabWorkbenchSource: (tab) => {
      if (!enabled || !visible || occluded) return null;
      if (tab.browserTabId) {
        const liveTab = snapshot?.tabs.find((item) => item.tabId === tab.browserTabId) ?? null;
        return browserWorkbenchSource(liveTab);
      }
      return displayed?.scope === key ? browserWorkbenchSource(displayed.tab) : null;
    },
    badge: scopedTabs.length,
    statusDot: hasAwaitingTakeover
      ? { tone: "warn", label: tr("有网页等待你处理", "Page needs your attention") }
      : undefined,
    resolveTabStatusDot: (tab) => {
      if (!tab.browserTabId) return undefined;
      const live = snapshot?.tabs.find((item) => item.tabId === tab.browserTabId);
      if (live && (live.controlState === "awaiting_human" || (live.controlState === "human" && !!live.owner.runId))) {
        return { tone: "warn", label: tr("此网页等待你处理", "This page needs your attention") };
      }
      return undefined;
    },
    renderHeaderActions: ({ usesExternalHeader, tab }) => (
      <>
        {onOpenFullBrowser && (
          <Tooltip content={tr("在浏览器工作台打开", "Open in Browser workspace")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={tr("在浏览器工作台打开", "Open in Browser workspace")}
              onClick={() => onOpenFullBrowser(tab?.browserTabId ?? null)}
            >
              <SidebarOpenFullGlyph />
            </button>
          )} />
        )}
        {onOpenSettings && (
          <Tooltip content={tr("内置浏览器设置", "Built-in browser settings")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={tr("内置浏览器设置", "Built-in browser settings")}
              onClick={onOpenSettings}
            >
              <SidebarSettingsGlyph />
            </button>
          )} />
        )}
      </>
    ),
    renderContent: ({ open, fullscreen, tab }) => {
      if (!open) return null;
      const useSingleTab = Boolean(tab);
      const boundTabId = tab?.browserTabId ?? null;
      return (
        <div className="pp-ws-browser-wrap">
          <EmbeddedBrowserView
            snapshot={snapshot ?? null}
            onSnapshotChange={onSnapshotChange}
            onDisplayedTabChange={handleTabDisplayedChange}
            scope={normalizedScope}
            standalone={standalone}
            singleTab={useSingleTab}
            boundTabId={boundTabId}
            onBoundTabIdChange={(newTabId) => {
              if (tab && newTabId) {
                onBindSidebarBrowserTab?.(tab.id, newTabId);
              }
            }}
            onRequestOpenOuterTab={onOpenBrowserTab}
            onRequestNewOuterTab={onRequestNewBrowserTab}
            onRequestCloseOuterTab={tab && onRequestCloseSidebarTab ? () => onRequestCloseSidebarTab(tab.id) : undefined}
            canQuote={canQuote}
            primaryPartner={primaryPartner}
            fullscreen={fullscreen}
            occluded={occluded}
            preferredTabId={boundTabId ?? preferredTabId}
            onOpenSettings={onOpenSettings}
          />
        </div>
      );
    },
  }), [
    tr,
    enabled,
    visible,
    key,
    displayed,
    scopedTabs.length,
    hasAwaitingTakeover,
    onOpenFullBrowser,
    onOpenSettings,
    snapshot,
    onSnapshotChange,
    handleTabDisplayedChange,
    workbenchSource,
    normalizedScope,
    standalone,
    canQuote,
    occluded,
    preferredTabId,
    onBindSidebarBrowserTab,
    onOpenBrowserTab,
    onRequestNewBrowserTab,
    onRequestCloseSidebarTab,
  ]);

  return {
    extension,
    scopedTabCount: scopedTabs.length,
    hasAwaitingTakeover,
    firstAwaitingTabId: firstAwaitingTab?.tabId ?? null,
  };
}
