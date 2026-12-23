import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BrowserTabRevealPayload } from "../../packages/agent/browser/types.ts";
import { browserScopeId, canPresentBrowser } from "../shared/browser-collaboration";
import { Tooltip } from "../../packages/ui/index.js";
import type { BrowserTabSnapshot, BrowserWorkspaceSnapshot } from "../../packages/agent/protocol.ts";
import {
  browserTabMatchesScope,
  type BrowserConversationScope,
} from "../shared/browser-library";
import { useI18n } from "../shared/i18n";
import {
  SidebarOpenFullGlyph,
  SidebarSettingsGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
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

export interface UseConversationBrowserExtensionOptions {
  enabled: boolean;
  visible: boolean;
  onPresent: () => void;
  scope: BrowserConversationScope;
  snapshot?: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  preferredTabId?: string | null;
  occluded?: boolean;
  onOpenSettings?: () => void;
  onOpenFullBrowser?: () => void;
  standalone?: boolean;
  canQuote?: boolean;
}

export function useConversationBrowserExtension({
  enabled,
  visible,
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
}: UseConversationBrowserExtensionOptions): {
  extension: ConversationSidebarExtension;
  scopedTabCount: number;
  hasAwaitingTakeover: boolean;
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
  const [displayedBySidebarTab, setDisplayedBySidebarTab] = useState<Record<string, DisplayedTab>>({});
  const lastExternalPreferredRef = useRef<string | null | undefined>(preferredTabId);
  const [externalPreferredOverride, setExternalPreferredOverride] = useState<string | null>(null);

  useEffect(() => {
    if (preferredTabId && preferredTabId !== lastExternalPreferredRef.current) {
      setExternalPreferredOverride(preferredTabId);
    }
    lastExternalPreferredRef.current = preferredTabId;
  }, [preferredTabId]);

  const handleTabDisplayedChange = useCallback((sidebarTabKey: string, tab: DisplayedTab | null) => {
    setDisplayed(prev => {
      if (!tab) return null;
      if (prev?.scope === key && prev.tab.tabId === tab.tabId && prev.tab.url === tab.url) return prev;
      return { scope: key, tab: { tabId: tab.tabId, url: tab.url } };
    });
    if (!tab) return;
    setDisplayedBySidebarTab((all) => {
      const prev = all[sidebarTabKey];
      if (prev && prev.tabId === tab.tabId && prev.url === tab.url) return all;
      return { ...all, [sidebarTabKey]: { tabId: tab.tabId, url: tab.url } };
    });
    setExternalPreferredOverride((curr) => (curr === tab.tabId ? null : curr));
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
    onPresent();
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

  const scopedTabs = useMemo(() => {
    const tabs = snapshot?.tabs ?? [];
    return tabs.filter((tab) => browserTabMatchesScope(tab, normalizedScope));
  }, [snapshot?.tabs, normalizedScope]);

  const hasAwaitingTakeover = useMemo(
    () => scopedTabs.some((tab) => tab.controlState === "awaiting_human" || (tab.controlState === "human" && !!tab.owner.runId)),
    [scopedTabs],
  );

  const extension = useMemo<ConversationSidebarExtension>(() => ({
    id: "browser",
    label: tr("浏览器", "Browser"),
    icon: "browser",
    keepAlive: false,
    workbenchSource,
    resolveTabLabel: (tab) => {
      const remembered = displayedBySidebarTab[tab.id];
      if (!remembered) return tr("浏览器", "Browser");
      const liveTab = snapshot?.tabs.find((item) => item.tabId === remembered.tabId);
      const liveTitle = liveTab?.title?.trim();
      if (liveTitle && liveTitle !== "about:blank") return liveTitle;
      const src = browserWorkbenchSource(remembered);
      return src?.label || tr("浏览器", "Browser");
    },
    resolveTabWorkbenchSource: (tab) => {
      if (!enabled || !visible || occluded) return null;
      const remembered = displayedBySidebarTab[tab.id] ?? (displayed?.scope === key ? displayed.tab : null);
      return browserWorkbenchSource(remembered);
    },
    badge: scopedTabs.length,
    statusDot: hasAwaitingTakeover
      ? { tone: "warn", label: tr("有网页等待你处理", "Page needs your attention") }
      : undefined,
    renderHeaderActions: ({ usesExternalHeader }) => (
      <>
        {onOpenFullBrowser && (
          <Tooltip content={tr("在浏览器工作台打开", "Open in Browser workspace")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={tr("在浏览器工作台打开", "Open in Browser workspace")}
              onClick={onOpenFullBrowser}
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
      const sidebarTabKey = tab?.id ?? "default";
      const tabPreferredId = externalPreferredOverride ?? displayedBySidebarTab[sidebarTabKey]?.tabId ?? preferredTabId;
      return open ? (
        <div className="pp-ws-browser-wrap">
          <EmbeddedBrowserView
            snapshot={snapshot ?? null}
            onSnapshotChange={onSnapshotChange}
            onDisplayedTabChange={(nextTab) => handleTabDisplayedChange(sidebarTabKey, nextTab)}
            scope={normalizedScope}
            standalone={standalone}
            canQuote={canQuote}
            fullscreen={fullscreen}
            occluded={occluded}
            preferredTabId={tabPreferredId}
            onOpenSettings={onOpenSettings}
          />
        </div>
      ) : null;
    },
  }), [
    tr,
    enabled,
    visible,
    key,
    displayed,
    displayedBySidebarTab,
    externalPreferredOverride,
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
  ]);

  return {
    extension,
    scopedTabCount: scopedTabs.length,
    hasAwaitingTakeover,
  };
}
