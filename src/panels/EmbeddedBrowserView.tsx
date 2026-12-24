import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type {
  BrowserTabSnapshot,
  BrowserTakeoverReason,
  BrowserWorkspaceSnapshot,
} from "../../packages/agent/protocol.ts";
import type { BrowserElementPickerPollResult } from "../../packages/agent/browser/types.ts";
import { dispatchImageArea, matchesDispatch, type BrowserDispatchEvent } from "../shared/browser-dispatch";
import { getLinkPreferences, linkHostname, setSiteDispatchEnabled, subscribeLinkPreferences } from "../shared/browser-link-preferences";
import { BrowserCapture, type BrowserCaptureSource } from "./BrowserCapture";
import { browserScopeId, isConversationTab, quoteBrowserView } from "../shared/browser-collaboration";
import { createBrowserReference } from "../shared/browser-reference";
import {
  canOpenPasskeyUrlExternally,
  parseBrowserPasskeyEvent,
  reconcilePasskeyNotice,
  type BrowserPasskeyNotice,
  type NativePasskeyUnsupportedEvent,
} from "../shared/browser-passkey";
import {
  addTabToManualGroup,
  BROWSER_TAB_GROUP_COLORS,
  buildBrowserTabStripItems,
  createManualTabGroup,
  getBrowserTabGroupsSnapshot,
  pruneClosedTabsFromGroups,
  removeTabFromManualGroup,
  renameBrowserTabGroup,
  resolveDisplayedBrowserTab,
  setBrowserTabGroupCollapsed,
  setBrowserTabGroupColor,
  subscribeBrowserTabGroups,
  toggleBrowserTabGroupCollapsed,
  ungroupManualTabGroup,
  type BrowserTabGroupsState,
  type ResolvedBrowserTabGroup,
} from "../shared/browser-tab-groups";
import "./review-queue.css";
import {
  addQuickSiteItem,
  browserTabMatchesScope,
  buildBookmarkBarEntries,
  buildBookmarkTree,
  clearBrowserHistory,
  displayBrowserHost,
  getBrowserLibrarySnapshot,
  hashBrowserColorIndex,
  isBlankBrowserUrl,
  isUrlBookmarked,
  queryOmniboxSuggestions,
  recordBrowserVisit,
  removeBookmarkById,
  removeHistoryEntryByUrl,
  resolveBrowserAddressInput,
  subscribeBrowserLibrary,
  toggleCurrentPageBookmark,
  type BookmarkTreeNode,
  type BrowserConversationScope,
  type BrowserLibraryState,
  type BrowserOmniboxSuggestion,
} from "../shared/browser-library";
import { requestBrowserFavicons } from "../shared/browser-favicons";
import {
  BROWSER_OVERLAY_WATCH_SELECTOR,
  hasOverlappingBrowserOverlay,
} from "../shared/browser-overlay";
import {
  claimBrowserViewport,
  ownsBrowserViewport,
  releaseBrowserViewport,
  syncBrowserViewport,
} from "../shared/browser-viewport";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { tr, useI18n } from "../shared/i18n";
import { BrowserFavicon, useBrowserFavicon } from "./BrowserFavicon";
import { EmbeddedBrowserStartPage } from "./EmbeddedBrowserStartPage";
import "./embedded-browser.css";

function getTakeoverReasonText(
  reason: BrowserTakeoverReason,
  trFn: typeof tr = tr,
): string {
  switch (reason) {
    case "login":
      return trFn("登录", "Sign-in");
    case "captcha":
      return trFn("验证码", "CAPTCHA");
    case "payment":
      return trFn("支付确认", "Payment Confirmation");
    case "confirm_submit":
      return trFn("提交确认", "Submit Confirmation");
    case "manual_step":
      return trFn("手动操作", "Manual Action");
  }
}

type BrowserDrawerTab = "groups" | "bookmarks" | "history" | "actions";

export interface EmbeddedBrowserViewProps {
  snapshot: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  /** The visible page can differ from the workspace's globally active tab. */
  onDisplayedTabChange?: (tab: Pick<BrowserTabSnapshot, "tabId" | "url"> | null) => void;
  /** Conversation stream scope (task or partner) that hosts the built-in browser. */
  scope: BrowserConversationScope;
  /** True when the hosting conversation sidebar is expanded fullscreen. */
  fullscreen?: boolean;
  /** True when an overlapping modal or popover should temporarily hide the native WKWebView surface. */
  occluded?: boolean;
  /** Preferred tab ID to select when switching into this view. */
  preferredTabId?: string | null;
  /** True when hosted as the standalone Browser main module (shows all tabs by default). */
  standalone?: boolean;
  /**
   * Optional portal target inside DeskHeader's top titlebar row. When supplied
   * (and not in `singleTab` mode), browser tabs and `+` render directly in the
   * top header row, removing the redundant second-row `.eb-split-tabbar`.
   */
  headerSlot?: HTMLElement | null;
  /**
   * True when hosted inside a conversation sidebar tab (1 outer sidebar tab = 1 webpage):
   * hides the redundant inner browser tab bar and binds strictly to `boundTabId`.
   */
  singleTab?: boolean;
  /** Exact underlying browser tabId bound to this view in `singleTab` mode (null = Start Page). */
  boundTabId?: string | null;
  /** Notifies the outer sidebar when this single-tab view binds to a newly created or chosen browser tabId. */
  onBoundTabIdChange?: (tabId: string | null) => void;
  /** Asks the outer sidebar to focus or open a sidebar browser tab bound to `tabId` (e.g. target="_blank" or Start Page pick). */
  onRequestOpenOuterTab?: (tabId: string) => void;
  /** Asks the outer sidebar to open a new outer tab (blank when url omitted, or browser tab for url). */
  onRequestNewOuterTab?: (url?: string) => void;
  /** Asks the outer sidebar to close this outer browser tab (⌘W in single-tab mode). */
  onRequestCloseOuterTab?: () => void;
  /** True when an active conversation composer is available to receive browser quotes. */
  canQuote?: boolean;
  /** Opens Keyline Settings -> 浏览器. */
  onOpenSettings?: () => void;
}

interface NativeTabMetaEvent {
  type?: string;
  tabId?: string;
  url?: string;
  title?: string;
  isLoading?: boolean;
  progress?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
}

interface NativeShortcutEvent {
  type?: string;
  key?: string;
  tabId?: string;
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return tr("操作失败，请重试。", "Action failed. Please try again.");
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatHistoryTime(ts: number, trFn: typeof tr = tr): string {
  if (!ts || ts <= 0) return "";
  const now = Date.now();
  const diff = now - ts;
  if (diff < 60_000) return trFn("刚刚", "Just now");
  if (diff < 3_600_000) return trFn("{n} 分钟前", "{n}m ago", { n: Math.floor(diff / 60_000) });
  const d = new Date(ts);
  const today = new Date(now);
  const isSameDay =
    d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (isSameDay) return `${hh}:${mm}`;
  const mon = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${mon}-${day}`;
}

function displayTabTitle(tab: BrowserTabSnapshot, trFn: typeof tr = tr): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (isBlankBrowserUrl(tab.url)) return trFn("新标签页", "New Tab");
  return displayBrowserHost(tab.url) || tab.url;
}

function tabOwnerTooltip(tab: BrowserTabSnapshot, trFn: typeof tr = tr): string {
  const title = displayTabTitle(tab, trFn);
  const host = displayBrowserHost(tab.url);
  const hostPart = host ? ` (${host})` : "";
  if (tab.owner.kind === "user") {
    const scopePart = tab.owner.taskTitle || tab.owner.agentName;
    if (scopePart) {
      return trFn("{title}{hostPart}\n归属：{scope}", "{title}{hostPart}\nOwner: {scope}", {
        title,
        hostPart,
        scope: scopePart,
      });
    }
    return host ? `${title}\n${host}` : title;
  }
  const stateLabel = tab.controlState === "awaiting_human"
    ? trFn("等待接管", "Awaiting takeover")
    : tab.controlState === "human"
      ? trFn("手动接管中", "Manual takeover")
      : tab.controlState === "agent"
        ? trFn("伙伴操作中", "Partner active")
        : trFn("已完成 / 空闲", "Done / Idle");
  const scopePart = tab.owner.taskTitle || trFn("对话", "Conversation");
  const agentPart = tab.owner.agentName || trFn("伙伴", "Partner");
  return trFn(
    "{title}{hostPart}\n归属：{scope} · {agent} · {state}",
    "{title}{hostPart}\nOwner: {scope} · {agent} · {state}",
    { title, hostPart, scope: scopePart, agent: agentPart, state: stateLabel },
  );
}

function OmniboxSuggestionLeadingIcon({ item }: { item: BrowserOmniboxSuggestion }) {
  const favicon = useBrowserFavicon(item.url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasFavicon = Boolean(favicon && failedSrc !== favicon);

  return (
    <span
      className="eb-suggest-kind-icon"
      data-kind={item.kind}
      data-has-favicon={hasFavicon ? "true" : undefined}
      aria-hidden="true"
    >
      {hasFavicon ? (
        <img
          src={favicon!}
          width={14}
          height={14}
          alt=""
          draggable={false}
          className="eb-suggest-favicon"
          onError={() => setFailedSrc(favicon)}
        />
      ) : item.kind === "bookmark" ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8 2.2 9.8 5.9l4.1.6-3 2.9.7 4.1L8 11.5l-3.6 2 .7-4.1-3-2.9 4.1-.6L8 2.2Z" />
        </svg>
      ) : item.kind === "tab" ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <rect x="2.5" y="3" width="11" height="10" rx="2" />
          <path d="M2.5 6.5h11" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3l2 1.2" />
        </svg>
      )}
    </span>
  );
}

export function resolveBrowserStageLayout({
  stageWidth,
  fullscreen,
  standalone,
}: {
  stageWidth: number | null;
  fullscreen: boolean;
  standalone: boolean;
}): {
  isWideStage: boolean;
  drawerUsesOverlay: boolean;
} {
  if (fullscreen) {
    return { isWideStage: true, drawerUsesOverlay: false };
  }
  const hasMeasuredWidth = typeof stageWidth === "number" && stageWidth > 0;
  const isWideStage = hasMeasuredWidth ? stageWidth >= 600 : standalone;
  return {
    isWideStage,
    drawerUsesOverlay: !isWideStage,
  };
}

export function EmbeddedBrowserView({
  snapshot: externalSnapshot,
  onSnapshotChange,
  onDisplayedTabChange,
  scope,
  fullscreen = false,
  occluded = false,
  preferredTabId,
  standalone = false,
  headerSlot,
  singleTab = false,
  boundTabId,
  onBoundTabIdChange,
  onRequestOpenOuterTab,
  onRequestNewOuterTab,
  onRequestCloseOuterTab,
  canQuote = true,
  onOpenSettings,
}: EmbeddedBrowserViewProps) {
  const { tr, locale } = useI18n();
  const omniboxIme = useImeCompositionGuard();
  const mac = navigator.platform.startsWith("Mac");
  const shortcut = mac ? "⌘" : "Ctrl+";
  const ownerTokenRef = useRef<symbol>(Symbol("embedded-browser-viewport"));
  const shellRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const activeTabElRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const usesHeaderSlot = headerSlot !== undefined && !singleTab;
  const addressFocusedRef = useRef(false);
  const lastRecordedTabRef = useRef<Map<string, string>>(new Map());

  const [localSnapshot, setLocalSnapshot] = useState<BrowserWorkspaceSnapshot | null>(externalSnapshot);
  const [library, setLibrary] = useState<BrowserLibraryState>(() => getBrowserLibrarySnapshot());
  const [tabGroupsState, setTabGroupsState] = useState<BrowserTabGroupsState>(() => getBrowserTabGroupsSnapshot());
  const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
  const [groupBar, setGroupBar] = useState<
    | { kind: "tab"; tabId: string }
    | { kind: "group"; groupId: string }
    | null
  >(null);
  const [groupTitleDraft, setGroupTitleDraft] = useState("");
  const groupTitleInputRef = useRef<HTMLInputElement | null>(null);
  const groupTitleIme = useImeCompositionGuard();
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const lastHandledPreferredRef = useRef<string | null>(null);
  const defaultScopeIsolated = !standalone && library.prefs.isolateTabsByConversation !== false;
  const [splitFilterActive, setSplitFilterActive] = useState<boolean>(defaultScopeIsolated);
  const [stageWidth, setStageWidth] = useState<number | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [omniboxFocused, setOmniboxFocused] = useState(false);
  const [omniboxEdited, setOmniboxEdited] = useState(false);
  const [omniboxSelectedIdx, setOmniboxSelectedIdx] = useState(-1);
  const [drawerTab, setDrawerTab] = useState<BrowserDrawerTab | null>(null);
  const [renderedDrawerTab, setRenderedDrawerTab] = useState<BrowserDrawerTab>("bookmarks");
  const [lastLibraryTab, setLastLibraryTab] = useState<"bookmarks" | "history" | "actions">("bookmarks");
  const [bookmarkQuery, setBookmarkQuery] = useState("");
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [activeBarFolderId, setActiveBarFolderId] = useState<string | null>(null);
  const [pendingFolder, setPendingFolder] = useState<string | null>(null);
  const folderButtonRef = useRef<HTMLButtonElement | null>(null);
  const [historyQuery, setHistoryQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [passkeyNotice, setPasskeyNotice] = useState<BrowserPasskeyNotice | null>(null);
  const [domModalOpen, setDomModalOpen] = useState(false);
  const [occludedPoster, setOccludedPoster] = useState<{ tabId: string; src: string } | null>(null);
  const posterSeqRef = useRef(0);
  const liveSurfaceActiveRef = useRef<{ tabId: string; url: string } | null>(null);
  const [designModeTabId, setDesignModeTabId] = useState<string | null>(null);
  const [capture, setCapture] = useState<BrowserCaptureSource | null>(null);
  const [capturing, setCapturing] = useState(false);
  const onPickedElement = useEffectEvent((tabId: string, picked: NonNullable<BrowserElementPickerPollResult["picked"]>) => {
    if (!activeTab || activeTab.tabId !== tabId || activeTab.url !== picked.url) return;
    quoteReference({ element: picked });
  });

  useEffect(() => {
    if (!designModeTabId) return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const res = await invoke<BrowserElementPickerPollResult>("agent_workspace_rpc", {
          method: "browser_element_picker_poll",
          args: { tabId: designModeTabId },
        });
        if (!active) return;
        if (res?.picked) {
          setDesignModeTabId(null);
          onPickedElement(designModeTabId, res.picked);
          return;
        }
        if (res?.cancelled || !res?.active) {
          setDesignModeTabId(null);
        }
      } catch {
        if (active) setDesignModeTabId(null);
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 320);
    return () => {
      active = false;
      window.clearInterval(timer);
      void invoke("agent_workspace_rpc", {
        method: "browser_element_picker_stop",
        args: { tabId: designModeTabId },
      }).catch(() => {});
    };
  }, [designModeTabId]);

  // Track stage width before paint so wide/narrow layout and drawer mode never flash on mount
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let rafId = 0;
    let pendingWidth = Math.round(el.getBoundingClientRect().width);
    if (pendingWidth > 0) {
      setStageWidth((curr) => (curr === pendingWidth ? curr : pendingWidth));
    }
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const next = rect ? Math.round(rect.width) : Math.round(el.getBoundingClientRect().width);
      if (next <= 0 || next === pendingWidth) return;
      pendingWidth = next;
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        setStageWidth((curr) => (curr === pendingWidth ? curr : pendingWidth));
      });
    });
    ro.observe(el);
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const { isWideStage, drawerUsesOverlay } = resolveBrowserStageLayout({
    stageWidth,
    fullscreen,
    standalone,
  });

  // Keep default tab isolation preference in sync with Settings -> 浏览器 and conversation switches
  const scopeIdentity = `${scope.kind}:${scope.taskId ?? ""}:${scope.channelId ?? ""}:${scope.agentId ?? ""}`;
  useEffect(() => {
    setSplitFilterActive(defaultScopeIsolated);
  }, [defaultScopeIsolated, scopeIdentity]);

  // Subscribe to reactive local browser library (bookmarks, quick sites, history, prefs)
  useEffect(() => subscribeBrowserLibrary(setLibrary), []);
  useEffect(() => subscribeBrowserTabGroups(setTabGroupsState), []);

  // Proactively hydrate favicons for bookmarks (including nested folder items for NSMenu),
  // quick sites, active tabs, and recent history so icons are ready before folders are opened.
  useEffect(() => {
    const urls: string[] = [];
    for (const bm of library.bookmarks) {
      urls.push(bm.url);
    }
    for (const site of library.quickSites) {
      urls.push(site.url);
    }
    for (const tab of localSnapshot?.tabs ?? []) {
      if (!isBlankBrowserUrl(tab.url)) {
        urls.push(tab.url);
      }
    }
    for (const entry of library.history.slice(0, 80)) {
      urls.push(entry.url);
    }
    if (urls.length > 0) {
      requestBrowserFavicons(urls);
    }
  }, [library.bookmarks, library.quickSites, library.history, localSnapshot?.tabs]);

  // Keep local snapshot in sync with parent snapshot prop
  useEffect(() => {
    if (externalSnapshot) {
      setLocalSnapshot(externalSnapshot);
    }
  }, [externalSnapshot]);

  const applySnapshot = useCallback((next: BrowserWorkspaceSnapshot) => {
    setLocalSnapshot(next);
    onSnapshotChange?.(next);
  }, [onSnapshotChange]);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await invoke<BrowserWorkspaceSnapshot>("agent_workspace_rpc", {
        method: "browser_status",
        args: {},
      });
      if (next) applySnapshot(next);
    } catch { /* non-fatal */ }
  }, [applySnapshot]);

  useEffect(() => {
    if (!externalSnapshot) {
      void refreshStatus();
    }
  }, [externalSnapshot, refreshStatus]);

  // Listen to zero-latency native KVO tab metadata updates (progress, URL, title, back/forward)
  useEffect(() => {
    let mounted = true;
    let unlistenMeta: UnlistenFn | undefined;
    void listen<NativeTabMetaEvent>("browser-tab-meta", ({ payload }) => {
      if (!mounted || !payload?.tabId) return;
      if (
        typeof payload.url === "string"
        && !isBlankBrowserUrl(payload.url)
        && (payload.isLoading === false || (typeof payload.title === "string" && payload.title.trim().length > 0))
      ) {
        const sig = `${payload.url}::${(payload.title ?? "").trim()}`;
        if (lastRecordedTabRef.current.get(payload.tabId) !== sig) {
          lastRecordedTabRef.current.set(payload.tabId, sig);
          recordBrowserVisit(payload.url, payload.title);
        }
      }
      setLocalSnapshot((prev) => {
        if (!prev) return prev;
        let changed = false;
        const tabs = prev.tabs.map((tab) => {
          if (tab.tabId !== payload.tabId) return tab;
          const nextUrl = typeof payload.url === "string" && payload.url ? payload.url : tab.url;
          const nextTitle = typeof payload.title === "string" ? payload.title : tab.title;
          const nextLoading = typeof payload.isLoading === "boolean" ? payload.isLoading : tab.isLoading;
          const nextProgress = typeof payload.progress === "number" ? payload.progress : tab.progress;
          const nextBack = typeof payload.canGoBack === "boolean" ? payload.canGoBack : tab.canGoBack;
          const nextForward = typeof payload.canGoForward === "boolean" ? payload.canGoForward : tab.canGoForward;
          if (
            nextUrl === tab.url
            && nextTitle === tab.title
            && nextLoading === tab.isLoading
            && Math.abs(nextProgress - tab.progress) < 0.01
            && nextBack === tab.canGoBack
            && nextForward === tab.canGoForward
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            url: nextUrl,
            title: nextTitle,
            isLoading: nextLoading,
            progress: nextProgress,
            canGoBack: nextBack,
            canGoForward: nextForward,
          };
        });
        return changed ? { ...prev, tabs } : prev;
      });
    }).then((dispose) => {
      if (mounted) unlistenMeta = dispose;
      else dispose();
    }).catch(() => {});

    return () => {
      mounted = false;
      unlistenMeta?.();
    };
  }, []);

  // Watch DOM for modal/dialog overlays that actually cover the native browser viewport.
  // Localized non-modal popovers outside .eb-viewport stay non-occluding so the page never blanks.
  useEffect(() => {
    let rafId = 0;
    const runCheck = () => {
      rafId = 0;
      const next = hasOverlappingBrowserOverlay(viewportRef.current);
      setDomModalOpen((prev) => (prev === next ? prev : next));
    };
    const scheduleCheck = () => {
      if (rafId === 0) {
        rafId = requestAnimationFrame(runCheck);
      }
    };
    const isRelevantTarget = (node: Node | null): boolean => {
      if (!node || !(node instanceof Element)) return false;
      // Ignore SVG/Mofli animation frames and textarea auto-resize ticks completely
      if (node instanceof SVGElement || node.tagName === "TEXTAREA" || node.tagName === "CANVAS") {
        return false;
      }
      if (node.closest(".pp-mofli-avatar, .pp-mofli-canvas")) {
        return false;
      }
      return true;
    };
    const isModalLikeNode = (node: Node): boolean => {
      if (!(node instanceof Element)) return false;
      if (node instanceof SVGElement) return false;
      if (node.matches(BROWSER_OVERLAY_WATCH_SELECTOR)) {
        return true;
      }
      return Boolean(node.querySelector(BROWSER_OVERLAY_WATCH_SELECTOR));
    };

    runCheck();
    const observer = new MutationObserver((records) => {
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]!;
        if (rec.type === "attributes") {
          const target = rec.target;
          if (!isRelevantTarget(target)) continue;
          const el = target as Element;
          if (
            rec.attributeName === "open"
            || rec.attributeName === "aria-hidden"
            || el.matches(BROWSER_OVERLAY_WATCH_SELECTOR)
          ) {
            scheduleCheck();
            return;
          }
        } else if (rec.type === "childList") {
          if (!isRelevantTarget(rec.target)) continue;
          for (let j = 0; j < rec.addedNodes.length; j += 1) {
            if (isModalLikeNode(rec.addedNodes[j]!)) {
              scheduleCheck();
              return;
            }
          }
          for (let j = 0; j < rec.removedNodes.length; j += 1) {
            if (isModalLikeNode(rec.removedNodes[j]!)) {
              scheduleCheck();
              return;
            }
          }
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-hidden", "style", "class"],
    });
    const vpRo = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleCheck) : null;
    if (vpRo && viewportRef.current) {
      vpRo.observe(viewportRef.current);
    }
    window.addEventListener("resize", scheduleCheck, { passive: true });
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer.disconnect();
      vpRo?.disconnect();
      window.removeEventListener("resize", scheduleCheck);
    };
  }, []);

  const allTabs = useMemo(() => localSnapshot?.tabs ?? [], [localSnapshot?.tabs]);

  // Native and agent-driven closes bypass handleCloseTab.
  useEffect(() => {
    const liveIds = new Set(allTabs.map(tab => tab.tabId));
    for (const id of lastRecordedTabRef.current.keys()) {
      if (!liveIds.has(id)) lastRecordedTabRef.current.delete(id);
    }
    if (localSnapshot) {
      pruneClosedTabsFromGroups(liveIds);
    }
  }, [allTabs, localSnapshot]);

  const scopedTabs = useMemo(
    () => allTabs.filter((tab) => browserTabMatchesScope(tab, scope)),
    [scope, allTabs],
  );

  const visibleTabs = useMemo(
    () => (splitFilterActive ? scopedTabs : allTabs),
    [splitFilterActive, scopedTabs, allTabs],
  );

  const groupSidebarScopes = !singleTab && (standalone || !splitFilterActive);
  const stripLayout = useMemo(
    () => buildBrowserTabStripItems(visibleTabs, tabGroupsState, { groupSidebarScopes, trFn: tr }),
    [visibleTabs, tabGroupsState, groupSidebarScopes, tr],
  );
  const allTabsGroupLayout = useMemo(
    () => buildBrowserTabStripItems(allTabs, tabGroupsState, { groupSidebarScopes: true, trFn: tr }),
    [allTabs, tabGroupsState, tr],
  );

  useEffect(() => {
    if (!preferredTabId) {
      lastHandledPreferredRef.current = null;
      return;
    }
    if (lastHandledPreferredRef.current === preferredTabId) return;
    const targetGroup = stripLayout.groupByTabId.get(preferredTabId);
    if (!visibleTabs.some((t) => t.tabId === preferredTabId)) return;
    lastHandledPreferredRef.current = preferredTabId;
    if (targetGroup?.collapsed) {
      setBrowserTabGroupCollapsed(targetGroup.id, false);
    }
    setSelectedTabId(preferredTabId);
  }, [preferredTabId, stripLayout.groupByTabId, visibleTabs]);

  const activeTab = useMemo<BrowserTabSnapshot | null>(() => {
    if (singleTab) {
      if (!boundTabId) return null;
      return allTabs.find((t) => t.tabId === boundTabId) ?? null;
    }
    return resolveDisplayedBrowserTab(visibleTabs, stripLayout.groupByTabId, {
      preferredTabId,
      selectedTabId,
      globalActiveTabId: localSnapshot?.activeTabId,
      allowCollapsedFallback: !standalone,
    });
  }, [singleTab, boundTabId, allTabs, visibleTabs, stripLayout.groupByTabId, preferredTabId, selectedTabId, localSnapshot?.activeTabId, standalone]);

  const activeTabHasLivePage = Boolean(activeTab && !isBlankBrowserUrl(activeTab.url));

  const activeGroupBarGroup = useMemo<ResolvedBrowserTabGroup | null>(() => {
    if (groupBar?.kind !== "group") return null;
    return stripLayout.groups.find((g) => g.id === groupBar.groupId)
      ?? allTabsGroupLayout.groups.find((g) => g.id === groupBar.groupId)
      ?? null;
  }, [groupBar, stripLayout.groups, allTabsGroupLayout.groups]);

  const activeGroupBarTab = useMemo<BrowserTabSnapshot | null>(() => {
    if (groupBar?.kind !== "tab") return null;
    return allTabs.find((t) => t.tabId === groupBar.tabId) ?? null;
  }, [groupBar, allTabs]);

  useEffect(() => {
    if (groupBar?.kind === "group" && !activeGroupBarGroup) setGroupBar(null);
    if (groupBar?.kind === "tab" && !activeGroupBarTab) setGroupBar(null);
  }, [groupBar, activeGroupBarGroup, activeGroupBarTab]);

  const hasGroupBar = Boolean(activeGroupBarGroup || activeGroupBarTab);

  // Detect native popup / target="_blank" user tabs created while viewing a bound singleTab page
  const prevKnownTabIdsRef = useRef<Set<string> | null>(null);
  const selfCreatingTabRef = useRef(false);
  useEffect(() => {
    const currentIds = new Set(allTabs.map((t) => t.tabId));
    const prevIds = prevKnownTabIdsRef.current;
    prevKnownTabIdsRef.current = currentIds;
    if (!singleTab || !prevIds || selfCreatingTabRef.current || occluded || !activeTab) return;
    const newestActiveId = localSnapshot?.activeTabId;
    if (!newestActiveId || newestActiveId === activeTab.tabId || prevIds.has(newestActiveId)) return;
    const newestTab = allTabs.find((t) => t.tabId === newestActiveId);
    if (newestTab && newestTab.owner.kind === "user" && ownsBrowserViewport(ownerTokenRef.current)) {
      onRequestOpenOuterTab?.(newestActiveId);
    }
  }, [singleTab, allTabs, localSnapshot?.activeTabId, occluded, activeTab, onRequestOpenOuterTab]);

  // Sync address bar text with active tab URL when user isn't typing in it
  useEffect(() => {
    if (addressFocusedRef.current) return;
    if (!activeTab || isBlankBrowserUrl(activeTab.url)) {
      setUrlDraft("");
    } else {
      setUrlDraft(activeTab.url);
    }
    setOmniboxEdited(false);
    setOmniboxSelectedIdx(-1);
  }, [activeTab?.tabId, activeTab?.url]);

  const omniboxSuggestions = useMemo<BrowserOmniboxSuggestion[]>(() => {
    if (!omniboxFocused || !omniboxEdited || !urlDraft.trim()) return [];
    return queryOmniboxSuggestions(urlDraft, {
      tabs: allTabs
        .filter((t) => !isBlankBrowserUrl(t.url))
        .map((t) => ({
          tabId: t.tabId,
          url: t.url,
          title: displayTabTitle(t, tr),
          ownerLabel: t.owner.kind === "agent" ? (t.owner.agentName || tr("伙伴", "Partner")) : tr("我的页签", "My Tabs"),
        })),
      bookmarks: library.bookmarks,
      quickSites: library.quickSites,
      history: library.history,
      limit: 6,
    });
  }, [omniboxFocused, omniboxEdited, urlDraft, allTabs, library.bookmarks, library.quickSites, library.history, tr, locale]);

  const omniboxPanelOpen = omniboxSuggestions.length > 0;

  useEffect(() => {
    setOmniboxSelectedIdx(-1);
  }, [urlDraft, omniboxSuggestions.length]);

  const showBookmarksBar = library.prefs.showBookmarksBar && library.bookmarks.length > 0;

  const bookmarksBarEntries = useMemo(
    () => buildBookmarkBarEntries(library.bookmarks),
    [library.bookmarks],
  );

  const bookmarkTreeRoots = useMemo(
    () => buildBookmarkTree(library.bookmarks, bookmarkQuery),
    [library.bookmarks, bookmarkQuery],
  );

  useEffect(() => {
    if (drawerTab) {
      setRenderedDrawerTab(drawerTab);
    }
  }, [drawerTab]);

  const filteredHistory = useMemo(() => {
    const tokens = historyQuery
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return library.history.slice(0, 120);
    return library.history
      .filter((entry) => {
        const hay = `${entry.title} ${entry.url}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 120);
  }, [library.history, historyQuery]);

  const activeTabBookmarked = useMemo(
    () => Boolean(activeTab && !isBlankBrowserUrl(activeTab.url) && isUrlBookmarked(library.bookmarks, activeTab.url)),
    [activeTab?.url, library.bookmarks],
  );

  const [dispatchSites, setDispatchSites] = useState(() => getLinkPreferences().dispatchDisabled);
  useEffect(() => subscribeLinkPreferences(() => setDispatchSites(getLinkPreferences().dispatchDisabled)), []);
  const dispatchDisabled = Boolean(dispatchSites?.includes(linkHostname(activeTab?.url ?? "") ?? ""));
  const displayedId = activeTab?.tabId;
  const captureKey = JSON.stringify([scopeIdentity, displayedId, activeTab?.url]);
  const lastKey = useRef(captureKey);
  lastKey.current = captureKey;
  const [quoteFeedback, setQuoteFeedback] = useState("");
  useEffect(() => {
    if (!quoteFeedback) return;
    const timer = window.setTimeout(() => setQuoteFeedback(""), 1800);
    return () => window.clearTimeout(timer);
  }, [quoteFeedback]);
  useEffect(() => {
    setQuoteFeedback("");
    setCapture(null);
    setDesignModeTabId(null);
  }, [captureKey]);
  const quote = (snippet: string, image: File) => {
    if (lastKey.current !== captureKey) return;
    if (!canQuote) {
      setError(tr("请先在右侧栏打开一个任务或伙伴对话后再引用。", "Open a task or partner conversation in the right sidebar to quote this page."));
      return;
    }
    if (quoteBrowserView({ scopeId: browserScopeId(scope), snippet, image })) {
      setCapture(null);
      setError("");
    } else {
      setError(tr("无法加入当前对话，请检查输入框和附件数量。", "Check the composer and attachment limit, then try again."));
    }
  };

  const visiblePasskeyNotice = passkeyNotice && activeTab && passkeyNotice.tabId === activeTab.tabId
    ? passkeyNotice
    : null;
  const hasPasskeyNotice = Boolean(visiblePasskeyNotice);

  useEffect(() => {
    setPasskeyNotice((prev) => reconcilePasskeyNotice(prev, activeTab, Date.now()));
  }, [activeTab?.tabId, activeTab?.url]);

  // Native viewport geometry and visibility sync
  const drawerOccludesWebView = Boolean(drawerTab && drawerUsesOverlay);
  const isBrowserOccluded = Boolean(occluded || domModalOpen || drawerOccludesWebView);
  const shouldShowNativeWebView = Boolean(
    activeTab
    && !isBlankBrowserUrl(activeTab.url)
    && !capture
    && !isBrowserOccluded,
  );

  const selectedAgentTab = activeTab?.owner.kind === "agent" && !isBlankBrowserUrl(activeTab.url)
    ? { tabId: activeTab.tabId, inConversation: isConversationTab(activeTab, scope) }
    : null;

  useEffect(() => {
    const owner = ownerTokenRef.current;
    claimBrowserViewport(owner);

    const hideNativeNow = (force = false) => {
      onDisplayedTabChange?.(null);
      syncBrowserViewport(owner, {
        visible: false,
        selectedAgentTab: document.hidden ? null : selectedAgentTab,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        activeTabId: null,
      }, force);
    };

    if (!shouldShowNativeWebView || document.hidden || !activeTab) {
      const prevLive = liveSurfaceActiveRef.current;
      liveSurfaceActiveRef.current = null;
      const canCapturePoster = Boolean(
        isBrowserOccluded
        && !document.hidden
        && !capture
        && activeTab
        && !isBlankBrowserUrl(activeTab.url)
        && prevLive?.tabId === activeTab.tabId,
      );
      if (!canCapturePoster || !activeTab) {
        posterSeqRef.current += 1;
        if (!isBrowserOccluded || !activeTab || isBlankBrowserUrl(activeTab.url) || capture) {
          setOccludedPoster(null);
        }
        hideNativeNow(true);
        return;
      }
      // Capture a fast frozen frame at exact viewport bounds before stepping the native view
      // aside so modals/drawers never reveal a blank white box (capped at 120ms max).
      const seq = ++posterSeqRef.current;
      const targetTabId = activeTab.tabId;
      let didHide = false;
      let raf1 = 0;
      let raf2 = 0;
      const hideOnce = () => {
        if (didHide || posterSeqRef.current !== seq) return;
        didHide = true;
        window.clearTimeout(fallbackTimer);
        hideNativeNow(true);
      };
      const fallbackTimer = window.setTimeout(hideOnce, 120);
      void invoke<{ base64?: string; mimeType?: string }>("browser_capture_poster", {
        tabId: targetTabId,
      }).then((res) => {
        if (posterSeqRef.current !== seq || !res?.base64) {
          hideOnce();
          return;
        }
        const src = `data:${res.mimeType || "image/jpeg"};base64,${res.base64}`;
        const paintAndHide = () => {
          if (posterSeqRef.current !== seq) return;
          setOccludedPoster({ tabId: targetTabId, src });
          raf1 = requestAnimationFrame(() => {
            raf1 = 0;
            raf2 = requestAnimationFrame(() => {
              raf2 = 0;
              hideOnce();
            });
          });
        };
        if (typeof Image !== "undefined") {
          const img = new Image();
          img.src = src;
          if (typeof img.decode === "function") {
            img.decode().then(paintAndHide, paintAndHide);
          } else {
            img.onload = paintAndHide;
            img.onerror = paintAndHide;
          }
        } else {
          paintAndHide();
        }
      }).catch(() => {
        hideOnce();
      });
      return () => {
        window.clearTimeout(fallbackTimer);
        if (raf1 !== 0) cancelAnimationFrame(raf1);
        if (raf2 !== 0) cancelAnimationFrame(raf2);
      };
    }

    posterSeqRef.current += 1;
    let clearPosterRaf = requestAnimationFrame(() => {
      clearPosterRaf = 0;
      setOccludedPoster((prev) => (prev ? null : prev));
    });

    const pushBounds = (force = false) => {
      const el = viewportRef.current;
      if (document.hidden || !el || !activeTab) {
        liveSurfaceActiveRef.current = null;
        hideNativeNow(force);
        return;
      }
      const rect = el.getBoundingClientRect();
      const visible = rect.width >= 8 && rect.height >= 8;
      liveSurfaceActiveRef.current = visible ? { tabId: activeTab.tabId, url: activeTab.url } : null;
      syncBrowserViewport(owner, {
        visible,
        selectedAgentTab,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        activeTabId: visible ? activeTab.tabId : null,
        bookmarked: activeTabBookmarked,
        dispatchDisabled,
      }, force);
      onDisplayedTabChange?.(visible && !activeTab.isLoading && ownsBrowserViewport(owner) ? activeTab : null);
    };

    pushBounds(true);
    let rafId = requestAnimationFrame(() => {
      rafId = 0;
      pushBounds(false);
    });
    const scheduleBounds = () => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        pushBounds(false);
      });
    };

    // The divider already batches changes per animation frame. Send the measured
    // viewport immediately so a shrinking native page cannot cover the divider.
    const ro = new ResizeObserver(() => pushBounds(false));
    if (viewportRef.current) {
      ro.observe(viewportRef.current);
    }
    const onVisibility = () => pushBounds(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("resize", scheduleBounds, { passive: true });

    return () => {
      if (clearPosterRaf !== 0) cancelAnimationFrame(clearPosterRaf);
      if (rafId !== 0) cancelAnimationFrame(rafId);
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [shouldShowNativeWebView, isBrowserOccluded, capture, activeTab?.tabId, activeTab?.url, activeTab?.isLoading, onDisplayedTabChange,
    selectedAgentTab?.tabId, selectedAgentTab?.inConversation,
    activeTabBookmarked, dispatchDisabled, drawerTab, drawerUsesOverlay, fullscreen, showBookmarksBar, omniboxPanelOpen, hasPasskeyNotice, hasGroupBar]);

  useEffect(() => () => onDisplayedTabChange?.(null), [onDisplayedTabChange]);

  // Release viewport cleanly on unmount
  useEffect(() => {
    const owner = ownerTokenRef.current;
    return () => {
      releaseBrowserViewport(owner);
    };
  }, []);

  // RPC actions
  const runRpc = useCallback(async (method: string, args: Record<string, unknown> = {}) => {
    setBusy(true);
    setError("");
    try {
      const res = await invoke<BrowserWorkspaceSnapshot | { tabId?: string; snapshot?: BrowserWorkspaceSnapshot }>("agent_workspace_rpc", {
        method,
        args,
      });
      if (res && "tabs" in res) {
        applySnapshot(res);
      } else if (res && "snapshot" in res && res.snapshot) {
        applySnapshot(res.snapshot);
      } else {
        await refreshStatus();
      }
      return res;
    } catch (err) {
      setError(errorText(err));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [applySnapshot, refreshStatus]);

  const extractCreatedTabId = (
    res: BrowserWorkspaceSnapshot | { tabId?: string; snapshot?: BrowserWorkspaceSnapshot } | undefined,
  ): string | null => {
    if (!res) return null;
    if ("tabId" in res && typeof res.tabId === "string" && res.tabId.trim()) return res.tabId.trim();
    if ("snapshot" in res && res.snapshot?.activeTabId) return res.snapshot.activeTabId;
    if ("activeTabId" in res && res.activeTabId) return res.activeTabId;
    return null;
  };

  const scopeCreateArgs = useMemo(() => {
    if (standalone) return {};
    if (scope.kind === "matter" && scope.taskId) {
      return { rootTaskId: scope.taskId, taskId: scope.taskId };
    }
    return {
      ...(scope.channelId ? { channelId: scope.channelId } : {}),
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
    };
  }, [standalone, scope.kind, scope.taskId, scope.channelId, scope.agentId]);

  const handleNewTab = useCallback(async (rawUrl = "") => {
    const trimmed = rawUrl.trim();
    const resolved = trimmed ? resolveBrowserAddressInput(trimmed, library.prefs.searchEngine) : "";
    if (singleTab) {
      if (!trimmed) {
        onRequestNewOuterTab?.();
        return;
      }
      if (activeTab && onRequestNewOuterTab) {
        onRequestNewOuterTab(resolved);
        return;
      }
      selfCreatingTabRef.current = true;
      try {
        const res = await runRpc("browser_tab_create", {
          url: resolved,
          newTab: true,
          activate: true,
          ...scopeCreateArgs,
        });
        const createdId = extractCreatedTabId(res);
        if (createdId) onBoundTabIdChange?.(createdId);
      } finally {
        selfCreatingTabRef.current = false;
      }
      return;
    }
    const res = await runRpc("browser_tab_create", {
      url: resolved,
      newTab: true,
      activate: true,
      ...scopeCreateArgs,
    });
    const createdId = extractCreatedTabId(res);
    if (createdId) setSelectedTabId(createdId);
    if (!trimmed) {
      setTimeout(() => {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      }, 30);
    }
  }, [singleTab, activeTab, onRequestNewOuterTab, onBoundTabIdChange, library.prefs.searchEngine, runRpc, scopeCreateArgs]);

  const handleActivateTab = useCallback(async (tabId: string) => {
    if (drawerUsesOverlay) setDrawerTab(null);
    const targetGroup = stripLayout.groupByTabId.get(tabId) ?? allTabsGroupLayout.groupByTabId.get(tabId);
    if (targetGroup?.collapsed) {
      setBrowserTabGroupCollapsed(targetGroup.id, false);
    }
    if (singleTab) {
      if (onRequestOpenOuterTab) {
        onRequestOpenOuterTab(tabId);
      } else {
        onBoundTabIdChange?.(tabId);
      }
      await runRpc("browser_tab_activate", { tabId });
      return;
    }
    setSelectedTabId(tabId);
    if (splitFilterActive && !scopedTabs.some((t) => t.tabId === tabId)) {
      setSplitFilterActive(false);
    }
    if (tabId === activeTab?.tabId && tabId === localSnapshot?.activeTabId && activeTab.owner.kind === "user") return;
    await runRpc("browser_tab_activate", { tabId });
  }, [singleTab, onRequestOpenOuterTab, onBoundTabIdChange, drawerUsesOverlay, stripLayout.groupByTabId, allTabsGroupLayout.groupByTabId, splitFilterActive, scopedTabs, activeTab?.tabId, activeTab?.owner.kind, localSnapshot?.activeTabId, runRpc]);

  const openGroupEditor = useCallback((group: ResolvedBrowserTabGroup, focusInput = false) => {
    setGroupTitleDraft(
      group.kind === "manual" && (group.title === tr("未命名分组", "Untitled Group"))
        ? ""
        : group.title,
    );
    setGroupBar({ kind: "group", groupId: group.id });
    if (focusInput) {
      requestAnimationFrame(() => {
        groupTitleInputRef.current?.focus();
        groupTitleInputRef.current?.select();
      });
    }
  }, [tr]);

  const handleCreateGroupFromTab = useCallback((tabId: string) => {
    const created = createManualTabGroup([tabId], { title: "" });
    if (!created) return;
    setGroupTitleDraft("");
    setGroupBar({ kind: "group", groupId: created.group.id });
    requestAnimationFrame(() => {
      groupTitleInputRef.current?.focus();
      groupTitleInputRef.current?.select();
    });
  }, []);

  const handleCreateNewManualGroup = useCallback(async () => {
    const res = await runRpc("browser_tab_create", {
      url: "",
      newTab: true,
      activate: true,
      ...scopeCreateArgs,
    });
    const createdId = extractCreatedTabId(res);
    if (!createdId) return;
    setSelectedTabId(createdId);
    const created = createManualTabGroup([createdId], { title: "" });
    if (!created) return;
    setGroupTitleDraft("");
    setGroupBar({ kind: "group", groupId: created.group.id });
    requestAnimationFrame(() => {
      groupTitleInputRef.current?.focus();
      groupTitleInputRef.current?.select();
    });
  }, [runRpc, scopeCreateArgs]);

  const handleNewTabInGroup = useCallback(async (group: ResolvedBrowserTabGroup) => {
    const groupScopeArgs = group.kind === "scope"
      ? {
          ...(group.taskId ? { rootTaskId: group.taskId, taskId: group.taskId } : {}),
          ...(group.channelId ? { channelId: group.channelId } : {}),
          ...(group.agentId ? { agentId: group.agentId } : {}),
        }
      : scopeCreateArgs;
    const res = await runRpc("browser_tab_create", {
      url: "",
      newTab: true,
      activate: true,
      ...groupScopeArgs,
    });
    const createdId = extractCreatedTabId(res);
    if (!createdId) return;
    if (group.kind === "manual") {
      addTabToManualGroup(group.id, createdId);
    }
    setBrowserTabGroupCollapsed(group.id, false);
    setSelectedTabId(createdId);
    setTimeout(() => {
      addressInputRef.current?.focus();
      addressInputRef.current?.select();
    }, 30);
  }, [runRpc, scopeCreateArgs]);

  const handleCloseGroup = useCallback(async (group: ResolvedBrowserTabGroup) => {
    const tabIds = group.tabs.map((t) => t.tabId);
    setGroupBar((prev) => (prev?.kind === "group" && prev.groupId === group.id ? null : prev));
    for (const tabId of tabIds) {
      lastRecordedTabRef.current.delete(tabId);
      await runRpc("browser_tab_close", { tabId });
    }
    if (group.kind === "manual") {
      ungroupManualTabGroup(group.id);
    }
  }, [runRpc]);

  const handleToggleGroupCollapsed = useCallback((group: ResolvedBrowserTabGroup) => {
    const nextCollapsed = !group.collapsed;
    toggleBrowserTabGroupCollapsed(group.id);
    if (nextCollapsed && activeTab && group.tabs.some((t) => t.tabId === activeTab.tabId)) {
      setSelectedTabId(null);
    }
  }, [activeTab]);

  const handleCloseTab = useCallback(async (tabId: string) => {
    if (singleTab && onRequestCloseOuterTab) {
      onRequestCloseOuterTab();
      return;
    }
    lastRecordedTabRef.current.delete(tabId);
    setSelectedTabId((prev) => (prev === tabId ? null : prev));
    await runRpc("browser_tab_close", { tabId });
  }, [singleTab, onRequestCloseOuterTab, runRpc]);

  const handleNavigate = useCallback(async (action: "url" | "back" | "forward" | "reload" | "stop", url?: string) => {
    if (action === "url") {
      const trimmed = (url ?? "").trim();
      if (!trimmed) return;
      const resolved = resolveBrowserAddressInput(trimmed, library.prefs.searchEngine);
      if (drawerUsesOverlay) setDrawerTab(null);
      if (!activeTab) {
        selfCreatingTabRef.current = true;
        try {
          const res = await runRpc("browser_tab_create", {
            url: resolved,
            newTab: true,
            activate: true,
            ...scopeCreateArgs,
          });
          const createdId = extractCreatedTabId(res);
          if (singleTab) {
            if (createdId) onBoundTabIdChange?.(createdId);
          } else if (createdId) {
            setSelectedTabId(createdId);
          }
        } finally {
          selfCreatingTabRef.current = false;
        }
        return;
      }
      await runRpc("browser_tab_navigate", { tabId: activeTab.tabId, action: "url", url: resolved });
      return;
    }
    if (!activeTab) return;
    await runRpc("browser_tab_navigate", { tabId: activeTab.tabId, action });
  }, [activeTab, singleTab, onBoundTabIdChange, drawerUsesOverlay, library.prefs.searchEngine, runRpc, scopeCreateArgs]);

  const handleSelectOmniboxSuggestion = useCallback((item: BrowserOmniboxSuggestion, openInNewTab = false) => {
    setOmniboxEdited(false);
    setOmniboxFocused(false);
    setOmniboxSelectedIdx(-1);
    addressFocusedRef.current = false;
    addressInputRef.current?.blur();
    if (item.kind === "tab" && item.tabId && !openInNewTab) {
      void handleActivateTab(item.tabId);
      return;
    }
    if (openInNewTab) {
      void handleNewTab(item.url);
    } else {
      void handleNavigate("url", item.url);
    }
  }, [handleActivateTab, handleNavigate, handleNewTab]);

  const handleAddressSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (omniboxIme.isComposing()) return;
    if (omniboxSelectedIdx >= 0 && omniboxSelectedIdx < omniboxSuggestions.length) {
      handleSelectOmniboxSuggestion(omniboxSuggestions[omniboxSelectedIdx]!, false);
      return;
    }
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    setOmniboxEdited(false);
    setOmniboxFocused(false);
    addressFocusedRef.current = false;
    addressInputRef.current?.blur();
    void handleNavigate("url", trimmed);
  };

  const handleAddressKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (omniboxIme.shouldIgnoreKeyDown(e)) {
      return;
    }
    if (e.key === "ArrowDown") {
      if (!omniboxEdited && urlDraft.trim()) {
        setOmniboxEdited(true);
      }
      if (omniboxSuggestions.length > 0) {
        e.preventDefault();
        setOmniboxSelectedIdx((prev) => (prev + 1) % omniboxSuggestions.length);
      }
      return;
    }
    if (e.key === "ArrowUp" && omniboxSuggestions.length > 0) {
      e.preventDefault();
      setOmniboxSelectedIdx((prev) => (prev <= 0 ? omniboxSuggestions.length - 1 : prev - 1));
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setOmniboxEdited(false);
      setOmniboxSelectedIdx(-1);
      if (activeTab && !isBlankBrowserUrl(activeTab.url)) {
        setUrlDraft(activeTab.url);
      } else {
        setUrlDraft("");
      }
      addressInputRef.current?.blur();
    }
  };

  const handleStartNavigate = useCallback((url: string, openInNewTab = false) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (singleTab) {
      if (openInNewTab && onRequestNewOuterTab) {
        onRequestNewOuterTab(resolveBrowserAddressInput(trimmed, library.prefs.searchEngine));
      } else {
        void handleNavigate("url", trimmed);
      }
      return;
    }
    if (!openInNewTab && activeTab && isBlankBrowserUrl(activeTab.url)) {
      void handleNavigate("url", trimmed);
    } else {
      void handleNewTab(trimmed);
    }
  }, [singleTab, onRequestNewOuterTab, library.prefs.searchEngine, activeTab, handleNavigate, handleNewTab]);

  const handleOpenSavedUrl = useCallback((url: string, openInNewTab = false) => {
    if (openInNewTab) {
      if (singleTab && onRequestNewOuterTab) {
        onRequestNewOuterTab(resolveBrowserAddressInput(url.trim(), library.prefs.searchEngine));
        return;
      }
      void handleNewTab(url);
    } else {
      void handleNavigate("url", url);
    }
  }, [singleTab, onRequestNewOuterTab, library.prefs.searchEngine, handleNavigate, handleNewTab]);

  const openDrawerTab = useCallback((tab: BrowserDrawerTab) => {
    if (tab !== "groups") {
      setLastLibraryTab(tab);
    }
    setDrawerTab(tab);
  }, []);

  const handleOpenBookmarkBarFolderMenu = useCallback(async (
    folder: BookmarkTreeNode,
    anchorEl: HTMLElement,
  ) => {
    const revealFolder = () => {
      setBookmarkQuery("");
      setExpandedFolders((prev) => ({
        ...prev,
        [folder.bucket + "::" + folder.path[0]]: true,
        [folder.id]: true,
      }));
      setPendingFolder(folder.id);
      openDrawerTab("bookmarks");
    };
    if (!mac) return revealFolder();
    const rect = anchorEl.getBoundingClientRect();
    setActiveBarFolderId(folder.id);
    try {
      const selection = await invoke<{ url: string; openInNewTab: boolean } | null>(
        "browser_popup_bookmark_menu",
        {
          x: rect.left,
          y: rect.bottom + 3,
          folder,
        },
      );
      if (selection?.url) {
        handleOpenSavedUrl(selection.url, Boolean(selection.openInNewTab));
      }
    } catch {
      revealFolder();
    } finally {
      setActiveBarFolderId((prev) => (prev === folder.id ? null : prev));
    }
  }, [handleOpenSavedUrl, mac, openDrawerTab]);

  useEffect(() => {
    if (!pendingFolder || drawerTab !== "bookmarks" || renderedDrawerTab !== "bookmarks") return;
    const frame = requestAnimationFrame(() => {
      const button = folderButtonRef.current;
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
      setPendingFolder(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingFolder, drawerTab, renderedDrawerTab]);

  const isTreeFolderExpanded = useCallback((node: BookmarkTreeNode, depth: number): boolean => {
    if (bookmarkQuery.trim()) return true;
    if (node.id in expandedFolders) return Boolean(expandedFolders[node.id]);
    return depth === 0;
  }, [bookmarkQuery, expandedFolders]);

  const toggleTreeFolder = useCallback((node: BookmarkTreeNode, depth: number) => {
    setExpandedFolders((prev) => {
      const current = node.id in prev ? Boolean(prev[node.id]) : depth === 0;
      return { ...prev, [node.id]: !current };
    });
  }, []);

  const renderBookmarkTreeNode = (node: BookmarkTreeNode, depth: number) => {
    const expanded = isTreeFolderExpanded(node, depth);
    return (
      <div key={node.id} className="eb-tree-node" data-depth={String(depth)}>
        <button
          type="button"
          ref={node.id === pendingFolder ? folderButtonRef : undefined}
          aria-expanded={expanded}
          className="eb-folder-header"
          onClick={() => toggleTreeFolder(node, depth)}
        >
          <svg
            className="eb-folder-chevron"
            data-collapsed={!expanded ? "true" : undefined}
            width="10"
            height="10"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 4.5 6 7.5l3-3" />
          </svg>
          <svg
            className="eb-folder-icon"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M2.25 4.5a1.25 1.25 0 0 1 1.25-1.25h2.6l1.35 1.5h5.05a1.25 1.25 0 0 1 1.25 1.25v5.5a1.25 1.25 0 0 1-1.25 1.25h-9A1.25 1.25 0 0 1 2.25 11.5v-7Z" />
          </svg>
          <span className="eb-folder-name" title={node.path.join(" / ")}>{node.name}</span>
          <span className="eb-folder-count">{node.totalCount}</span>
        </button>

        {expanded && (
          <div className="eb-tree-children">
            {node.bookmarks.map((bm) => (
              <div
                key={bm.id}
                className="eb-group-row eb-lib-row eb-tree-bookmark"
                title={tr("{title}\n{url}\n点击打开 · {key} 点击新页签", "{title}\n{url}\nClick to open · {key}-Click for new tab", { key: mac ? "⌘" : "Ctrl", title: bm.title, url: bm.url })}
                onClick={(e) => handleOpenSavedUrl(bm.url, e.metaKey || e.ctrlKey)}
              >
                <BrowserFavicon
                  url={bm.url}
                  size={14}
                  className="eb-bm-bar-favicon"
                  fallback={(
                    <span
                      className="eb-bm-bar-dot"
                      data-color={String(hashBrowserColorIndex(displayBrowserHost(bm.url) || bm.title))}
                      aria-hidden="true"
                    />
                  )}
                />
                <span className="eb-group-row-copy">
                  <span className="eb-group-row-title">{bm.title}</span>
                  <span className="eb-group-row-meta">{displayBrowserHost(bm.url) || bm.url}</span>
                </span>
                <div className="eb-lib-row-actions">
                  <button
                    type="button"
                    className="eb-group-row-close"
                    title={tr("添加到起始页「常用网站」", "Add to Start Page \"Quick Sites\"")}
                    aria-label={tr("将 {title} 添加到常用网站", "Add {title} to Quick Sites", { title: bm.title })}
                    onClick={(e) => {
                      e.stopPropagation();
                      addQuickSiteItem(bm.url, bm.title);
                    }}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className="eb-group-row-close"
                    title={tr("删除书签", "Delete bookmark")}
                    aria-label={tr("删除书签 {title}", "Delete bookmark {title}", { title: bm.title })}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeBookmarkById(bm.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
            {node.folders.map((child) => renderBookmarkTreeNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  function capturePage(request?: BrowserDispatchEvent) {
    if (!shouldShowNativeWebView || !activeTab || capturing || designModeTabId) return;
    const imageArea = dispatchImageArea(request?.image);
    if (request?.action === "image" && !imageArea) return;
    setCapturing(true);
    setError("");
    void invoke<{ base64: string }>("agent_workspace_rpc", {
      method: "browser_capture_view", args: { tabId: activeTab.tabId },
    }).then(({ base64 }) => {
      if (lastKey.current === captureKey) {
        setCapture({ tabId: activeTab.tabId, title: activeTab.title, url: activeTab.url, base64,
          quick: Boolean(request), imageArea });
      }
    }).catch((err) => setError(errorText(err))).finally(() => setCapturing(false));
  }

  function quoteReference(target?: Pick<BrowserDispatchEvent, "selection" | "element">) {
    if (!activeTab) return;
    if (!canQuote) {
      setError(tr("请先在右侧栏打开一个任务或伙伴对话后再引用。", "Open a task or partner conversation in the right sidebar to quote this page."));
      return;
    }
    const scopeId = browserScopeId(scope);
    setQuoteFeedback("");
    void createBrowserReference(activeTab, scopeId, target ?? { preferSelection: true }).then((reference) => {
      if (lastKey.current !== captureKey) return;
      if (!quoteBrowserView({ scopeId, reference })) {
        setError(tr("无法加入当前对话，请检查输入框。", "Check the composer and try again."));
        return;
      }
      setError("");
      setQuoteFeedback(reference.source === "selection" ? tr("已引用选文", "Selection added")
        : reference.source === "element" ? tr("已引用元素", "Element added") : tr("已引用网页", "Page added"));
    }).catch((err) => {
      if (lastKey.current === captureKey) setError(errorText(err));
    });
  }

  function toggleBookmark() {
    if (activeTab) toggleCurrentPageBookmark(activeTab.url, displayTabTitle(activeTab, tr));
  }

  const dispatchBrowserAction = useEffectEvent((request: BrowserDispatchEvent) => {
    if (!activeTab || !shouldShowNativeWebView || document.hidden || dispatchDisabled
        || !ownsBrowserViewport(ownerTokenRef.current) || !matchesDispatch(activeTab, request)) return;
    if (designModeTabId) {
      setError(tr("请先按 Esc 退出元素点选。", "Press Esc to exit element picking first."));
      return;
    }
    // A long press is handled by the same global gesture as other apps, so
    // the native page never receives a mouse down. Keep it on an actual action.
    if ((activeTab.preview || activeTab.owner.kind === "agent") && ["capture", "image", "bookmark"].includes(request.action)) {
      void runRpc("browser_tab_keep", { tabId: activeTab.tabId });
    }
    switch (request.action) {
      case "capture":
      case "image":
        capturePage(request);
        break;
      case "quote":
        quoteReference({ selection: request.selection });
        break;
      case "element":
        if (request.element) quoteReference({ element: request.element });
        break;
      case "bookmark": toggleBookmark(); break;
      case "disable":
        if (!setSiteDispatchEnabled(activeTab.url, false)) {
          setError(tr("未能保存网站偏好。", "Could not save this site preference."));
        }
        break;
    }
  });

  useEffect(() => {
    let live = true;
    const subscription = listen<BrowserDispatchEvent>("browser-quick-dispatch", ({ payload }) => {
      if (live) dispatchBrowserAction(payload);
    }).catch(() => undefined);
    return () => { live = false; void subscription.then((stop) => stop?.()); };
  }, []);

  const handlePasskeyUnsupported = useEffectEvent((payload: NativePasskeyUnsupportedEvent) => {
    if (!activeTab || !shouldShowNativeWebView || !ownsBrowserViewport(ownerTokenRef.current)) return;
    const next = parseBrowserPasskeyEvent(payload, activeTab, Date.now());
    if (next) setPasskeyNotice(next);
  });

  useEffect(() => {
    let live = true;
    const subscription = listen<NativePasskeyUnsupportedEvent>("browser-passkey-unsupported", ({ payload }) => {
      if (live && payload) handlePasskeyUnsupported(payload);
    }).catch(() => undefined);
    return () => { live = false; void subscription.then((stop) => stop?.()); };
  }, []);

  // Forwarded by WKWebView or the WebView2 accelerator handler.
  useEffect(() => {
    let mounted = true;
    let unlisten: UnlistenFn | undefined;
    void listen<NativeShortcutEvent>("browser-shortcut", ({ payload }) => {
      if (!mounted || !payload?.key || (payload.tabId && payload.tabId !== activeTab?.tabId)) return;
      if (payload.key === "t") {
        void handleNewTab("");
      } else if (payload.key === "w") {
        if (singleTab && onRequestCloseOuterTab) {
          onRequestCloseOuterTab();
        } else if (activeTab) {
          void handleCloseTab(activeTab.tabId);
        }
      } else if (payload.key === "l") {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      }
    }).then((dispose) => {
      if (mounted) unlisten = dispose;
      else dispose();
    }).catch(() => {});

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [singleTab, onRequestCloseOuterTab, activeTab, handleNewTab, handleCloseTab]);

  // Handle the same shortcuts when the browser toolbar/header tabs have focus or the sidebar is fullscreen.
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (occluded || domModalOpen) return;
      const activeEl = document.activeElement;
      const focusInsideBrowser = Boolean(
        (activeEl && shellRef.current?.contains(activeEl))
        || (activeEl && headerSlot?.contains(activeEl)),
      );
      const focusNeutralInStandalone = Boolean(
        standalone
        && (!activeEl || activeEl === document.body || activeEl === document.documentElement),
      );
      if (!fullscreen && !focusInsideBrowser && !focusNeutralInStandalone) return;
      const isEditable = Boolean(
        activeEl
        && (activeEl.tagName === "INPUT"
          || activeEl.tagName === "TEXTAREA"
          || (activeEl as HTMLElement).isContentEditable),
      );

      // Windows/Linux standard browser accelerators: F5 reload, Alt+D address bar, Alt+←/→ history
      if (!mac && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (!e.altKey && e.key === "F5" && activeTabHasLivePage) {
          e.preventDefault();
          void handleNavigate("reload");
          return;
        }
        if (e.altKey && e.key.toLowerCase() === "d") {
          e.preventDefault();
          addressInputRef.current?.focus();
          addressInputRef.current?.select();
          return;
        }
        if (e.altKey && !isEditable && e.key === "ArrowLeft" && activeTab?.canGoBack) {
          e.preventDefault();
          void handleNavigate("back");
          return;
        }
        if (e.altKey && !isEditable && e.key === "ArrowRight" && activeTab?.canGoForward) {
          e.preventDefault();
          void handleNavigate("forward");
          return;
        }
      }

      if (!(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "l") {
        e.preventDefault();
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      } else if (key === "t") {
        e.preventDefault();
        void handleNewTab("");
      } else if (key === "w") {
        if (singleTab && onRequestCloseOuterTab) {
          e.preventDefault();
          onRequestCloseOuterTab();
        } else if (activeTab) {
          e.preventDefault();
          void handleCloseTab(activeTab.tabId);
        }
      } else if (key === "r" && activeTabHasLivePage) {
        e.preventDefault();
        void handleNavigate("reload");
      } else if (mac && !isEditable && key === "[" && activeTab?.canGoBack) {
        e.preventDefault();
        void handleNavigate("back");
      } else if (mac && !isEditable && key === "]" && activeTab?.canGoForward) {
        e.preventDefault();
        void handleNavigate("forward");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mac, standalone, headerSlot, singleTab, onRequestCloseOuterTab, fullscreen, occluded, domModalOpen, activeTab, activeTabHasLivePage, handleNewTab, handleCloseTab, handleNavigate]);

  // Keep the active browser tab visible inside horizontally scrollable tab strips.
  useLayoutEffect(() => {
    const tabEl = activeTabElRef.current;
    const row = tabEl?.parentElement;
    if (!tabEl || !row) return;
    const reveal = () => {
      const bounds = row.getBoundingClientRect();
      const selected = tabEl.getBoundingClientRect();
      if (!bounds.width) return;
      if (selected.left < bounds.left) row.scrollLeft -= Math.ceil(bounds.left - selected.left);
      else if (selected.right > bounds.right) row.scrollLeft += Math.ceil(selected.right - bounds.right);
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(reveal);
    ro.observe(row);
    return () => ro.disconnect();
  }, [activeTab?.tabId, visibleTabs.length, headerSlot]);

  // Grouped tabs for the inline Tab Groups drawer
  const groupedTabs = useMemo(() => {
    const awaiting = allTabs.filter((tab) => tab.controlState === "awaiting_human");
    const manualGroups = allTabsGroupLayout.groups.filter((group) => group.kind === "manual");
    const sidebarGroups = allTabsGroupLayout.groups.filter((group) => group.kind === "scope");
    const ungroupedTabs = allTabsGroupLayout.items
      .filter((item): item is { kind: "tab"; tab: BrowserTabSnapshot } => item.kind === "tab")
      .map((item) => item.tab);
    return {
      awaiting,
      manualGroups,
      sidebarGroups,
      ungroupedTabs,
    };
  }, [allTabs, allTabsGroupLayout]);

  const awaitingCount = localSnapshot?.awaitingTakeoverCount ?? 0;

  const renderTabPill = (tab: BrowserTabSnapshot, parentGroup?: ResolvedBrowserTabGroup) => {
    const isActive = tab.tabId === activeTab?.tabId;
    const isAgent = tab.owner.kind === "agent";
    const agentInitial = (tab.owner.agentName || tr("伙", "P")).slice(0, 1);
    const showDot = isAgent && (
      tab.controlState === "agent"
      || tab.controlState === "awaiting_human"
      || tab.controlState === "human"
    );
    const colorIndex = parentGroup ? parentGroup.colorIndex : (isAgent ? (tab.owner.groupColorIndex ?? 0) : undefined);

    return (
      <div
        key={tab.tabId}
        ref={isActive ? (el) => { activeTabElRef.current = el; } : undefined}
        role="tab"
        tabIndex={0}
        aria-selected={isActive}
        draggable={!singleTab}
        className="eb-tab"
        data-active={isActive ? "true" : undefined}
        data-owner={tab.owner.kind}
        data-in-group={parentGroup ? "true" : undefined}
        data-group-color={colorIndex !== undefined ? String(colorIndex) : undefined}
        data-dragging={draggingTabId === tab.tabId ? "true" : undefined}
        data-preview={tab.preview || undefined}
        title={
          (tab.preview ? tr("双击保留此页签", "Double-click to keep this tab") + "\n" : "")
          + tabOwnerTooltip(tab, tr)
          + (!singleTab ? `\n${tr("右键可加入或管理标签页组", "Right-click to manage tab groups")}` : "")
        }
        onDragStart={(event) => {
          if (singleTab) return;
          setDraggingTabId(tab.tabId);
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/x-keyline-tab-id", tab.tabId);
        }}
        onDragEnd={() => {
          setDraggingTabId(null);
          setDropTargetId(null);
        }}
        onContextMenu={(event) => {
          if (singleTab) return;
          event.preventDefault();
          setGroupBar((prev) => (prev?.kind === "tab" && prev.tabId === tab.tabId ? null : { kind: "tab", tabId: tab.tabId }));
        }}
        onDoubleClick={(event) => {
          if (!tab.preview || (event.target as Element).closest("button")) return;
          void runRpc("browser_tab_keep", { tabId: tab.tabId });
        }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            void handleCloseTab(tab.tabId);
          }
        }}
        onClick={() => { void handleActivateTab(tab.tabId); }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            void handleActivateTab(tab.tabId);
          }
        }}
      >
        <span className="eb-tab-leading">
          {isAgent ? (
            <span className="eb-tab-agent-badge" aria-hidden="true">{agentInitial}</span>
          ) : (
            <BrowserFavicon
              url={isBlankBrowserUrl(tab.url) ? undefined : tab.url}
              size={13}
              className="eb-tab-favicon"
              fallback={(
                <svg className="eb-tab-globe" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                  <circle cx="8" cy="8" r="5.5" />
                  <path d="M2.8 8h10.4M8 2.5c1.5 1.5 2.3 3.4 2.3 5.5S9.5 12 8 13.5C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.5Z" />
                </svg>
              )}
            />
          )}
          {showDot && <span className="eb-tab-state-dot" data-state={tab.controlState} />}
        </span>
        <span className="eb-tab-title">{displayTabTitle(tab, tr)}</span>
        <button
          type="button"
          className="eb-tab-close"
          aria-label={tr("关闭页签 {title}", "Close tab {title}", { title: displayTabTitle(tab, tr) })}
          onClick={(e) => {
            e.stopPropagation();
            void handleCloseTab(tab.tabId);
          }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M3 3 9 9M9 3 3 9" />
          </svg>
        </button>
      </div>
    );
  };

  const renderTabGroupCluster = (group: ResolvedBrowserTabGroup) => {
    const canDropIntoGroup = group.kind === "manual" && Boolean(draggingTabId);
    const isDropTarget = canDropIntoGroup && dropTargetId === group.id;
    const containsActive = Boolean(activeTab && group.tabs.some((t) => t.tabId === activeTab.tabId));
    const chipTooltip = group.collapsed
      ? tr("{title}（{count} 个页签）\n点击展开 · 右键编辑分组", "{title} ({count} tabs)\nClick to expand · Right-click to edit group", { title: group.title, count: group.tabs.length })
      : tr("{title}（{count} 个页签）\n点击折叠 · 右键编辑分组", "{title} ({count} tabs)\nClick to collapse · Right-click to edit group", { title: group.title, count: group.tabs.length });

    return (
      <div
        key={group.id}
        className="eb-tab-group"
        data-kind={group.kind}
        data-collapsed={group.collapsed ? "true" : "false"}
        data-active-inside={containsActive ? "true" : undefined}
        data-group-color={String(group.colorIndex)}
        data-drop-target={isDropTarget ? "true" : undefined}
        onDragOver={(event) => {
          if (!canDropIntoGroup) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          if (dropTargetId !== group.id) setDropTargetId(group.id);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTargetId === group.id) {
            setDropTargetId(null);
          }
        }}
        onDrop={(event) => {
          if (!canDropIntoGroup) return;
          event.preventDefault();
          event.stopPropagation();
          const droppedTabId = event.dataTransfer.getData("text/x-keyline-tab-id") || draggingTabId;
          setDraggingTabId(null);
          setDropTargetId(null);
          if (droppedTabId) {
            addTabToManualGroup(group.id, droppedTabId);
            setBrowserTabGroupCollapsed(group.id, false);
          }
        }}
      >
        <button
          type="button"
          className="eb-group-chip"
          aria-expanded={!group.collapsed}
          title={chipTooltip}
          onClick={() => handleToggleGroupCollapsed(group)}
          onContextMenu={(event) => {
            event.preventDefault();
            openGroupEditor(group, false);
          }}
        >
          <span className="eb-group-chip-dot" aria-hidden="true" />
          <span className="eb-group-chip-title">{group.title}</span>
          {group.collapsed && (
            <span className="eb-group-chip-count">{group.tabs.length}</span>
          )}
          {group.collapsed && (group.hasAwaitingTakeover || group.hasActiveAgent) && (
            <span
              className="eb-group-chip-status"
              data-state={group.hasAwaitingTakeover ? "awaiting_human" : "agent"}
              aria-hidden="true"
            />
          )}
          <svg
            className="eb-group-chip-chevron"
            data-collapsed={group.collapsed ? "true" : undefined}
            width="9"
            height="9"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 4.5 6 7.5l3-3" />
          </svg>
        </button>
        {!group.collapsed && group.tabs.map((tab) => renderTabPill(tab, group))}
      </div>
    );
  };

  const renderStripItems = () => stripLayout.items.map((item) => (
    item.kind === "group" ? renderTabGroupCluster(item.group) : renderTabPill(item.tab)
  ));

  const draggingManualTab = Boolean(
    draggingTabId && stripLayout.groupByTabId.get(draggingTabId)?.kind === "manual",
  );

  const tabScrollDragProps = {
    "data-ungroup-drop": draggingManualTab && dropTargetId === "__ungroup__" ? "true" : undefined,
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!draggingManualTab) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (dropTargetId !== "__ungroup__") setDropTargetId("__ungroup__");
    },
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTargetId === "__ungroup__") {
        setDropTargetId(null);
      }
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      if (!draggingManualTab) return;
      event.preventDefault();
      const droppedTabId = event.dataTransfer.getData("text/x-keyline-tab-id") || draggingTabId;
      setDraggingTabId(null);
      setDropTargetId(null);
      if (droppedTabId) {
        removeTabFromManualGroup(droppedTabId);
      }
    },
  };

  const tabStripContent = (
    <>
      <div className="eb-tab-scroll" role="tablist" aria-label={tr("浏览器页签", "Browser tabs")} {...tabScrollDragProps}>
        {renderStripItems()}
      </div>
      <button
        type="button"
        className="eb-icon-btn"
        title={tr("新建页签 ({key}T)", "New tab ({key}T)", { key: shortcut })}
        aria-label={tr("新建页签", "New tab")}
        onClick={() => { void handleNewTab(""); }}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M8 3.5v9M3.5 8h9" />
        </svg>
      </button>
    </>
  );

  const activeIsAgentRunning = Boolean(activeTab && activeTab.owner.kind === "agent" && activeTab.controlState === "agent");
  const activeNeedsStrip = Boolean(
    activeTab
    && (activeTab.controlState === "awaiting_human" || activeTab.controlState === "human"),
  );
  const activeActions = useMemo(
    () => [...(activeTab?.actions ?? [])].reverse(),
    [activeTab?.actions],
  );
  const showScopeToggle = allTabs.length > 0 && (allTabs.length !== scopedTabs.length || !splitFilterActive);

  const libraryDrawerButton = (
    <button
      type="button"
      className="eb-icon-btn"
      data-active={drawerTab === "bookmarks" || drawerTab === "history" || drawerTab === "actions" ? "true" : undefined}
      title={tr("书签、历史与操作记录", "Bookmarks, history, and activity log")}
      aria-label={tr("书签、历史与操作记录", "Bookmarks, history, and activity log")}
      onClick={() => {
        setDrawerTab((prev) => (
          prev === "bookmarks" || prev === "history" || prev === "actions"
            ? null
            : lastLibraryTab
        ));
      }}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.6 3.5h3.9A1.9 1.9 0 0 1 8 5.2v7.7a1.5 1.5 0 0 0-1.5-1.3H2.6V3.5Z" />
        <path d="M13.4 3.5H9.5A1.9 1.9 0 0 0 8 5.2v7.7a1.5 1.5 0 0 1 1.5-1.3h3.9V3.5Z" />
      </svg>
    </button>
  );

  const tabGroupsButton = (
    <button
      type="button"
      className="eb-count-btn"
      data-active={drawerTab === "groups" ? "true" : undefined}
      data-warn={awaitingCount > 0 ? "true" : undefined}
      title={tr("按任务与伙伴查看全部页签", "View all tabs by task and partner")}
      aria-label={tr("按任务与伙伴查看全部页签 ({count})", "View all tabs by task and partner ({count})", { count: allTabs.length })}
      onClick={() => setDrawerTab((prev) => (prev === "groups" ? null : "groups"))}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="3" width="11" height="10" rx="2" />
        <path d="M2.5 6.5h11" />
      </svg>
      <span>{allTabs.length}</span>
    </button>
  );

  return (
    <div
      ref={shellRef}
      className="eb-shell"
      data-mode={isWideStage ? "main" : "split"}
      data-single-tab={singleTab ? "true" : undefined}
      data-header-slot={usesHeaderSlot ? "true" : undefined}
    >
      {/* Unified Top-Row Browser Tab Strip (portaled into DeskHeader when Browser is main content) */}
      {usesHeaderSlot && headerSlot && createPortal(
        <div
          className="eb-header-strip"
          data-empty={visibleTabs.length === 0 ? "true" : undefined}
          data-tauri-drag-region
        >
          {visibleTabs.length === 0 ? (
            <h1 className="pp-shell-title eb-header-empty-title" data-tauri-drag-region>
              {tr("浏览器", "Browser")}
            </h1>
          ) : (
            <div className="eb-tab-scroll" role="tablist" aria-label={tr("浏览器页签", "Browser tabs")} {...tabScrollDragProps}>
              {renderStripItems()}
            </div>
          )}
          <button
            type="button"
            className="eb-icon-btn eb-header-new-tab"
            title={tr("新建页签 ({key}T)", "New tab ({key}T)", { key: shortcut })}
            aria-label={tr("新建页签", "New tab")}
            onClick={() => { void handleNewTab(""); }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <path d="M8 3.5v9M3.5 8h9" />
            </svg>
          </button>
          <div className="eb-drag-fill" data-tauri-drag-region aria-hidden="true" />
          {(allTabs.length > 0 || awaitingCount > 0) && (
            <div className="eb-header-right">
              {tabGroupsButton}
            </div>
          )}
        </div>,
        headerSlot,
      )}

      {/* Fallback Inline Tab Strip (omitted in singleTab sidebar mode and when portaled into DeskHeader) */}
      {!singleTab && !usesHeaderSlot && (
        <div className="eb-split-tabbar">
          {tabStripContent}
          {showScopeToggle && (
            <button
              type="button"
              className="eb-scope-toggle"
              data-active={splitFilterActive ? "true" : undefined}
              title={splitFilterActive ? tr("当前仅显示本对话页签，点击查看全部页签", "Showing tabs for this conversation only. Click to show all tabs") : tr("当前显示全部页签，点击仅看本对话", "Showing all tabs. Click to show only this conversation")}
              onClick={() => setSplitFilterActive((v) => !v)}
            >
              {splitFilterActive ? tr("当前 {count}", "Current {count}", { count: scopedTabs.length }) : tr("全部 {count}", "All {count}", { count: allTabs.length })}
            </button>
          )}
          <div className="eb-header-right">
            {tabGroupsButton}
            {libraryDrawerButton}
          </div>
        </div>
      )}

      {/* Slim Single-Row Navigation Bar */}
      <div className="eb-toolbar">
        <div className="eb-nav-group">
          <button
            type="button"
            className="eb-icon-btn"
            title={mac ? tr("后退 (⌘[)", "Back (⌘[)") : tr("后退 (Alt+←)", "Back (Alt+←)")}
            aria-label={tr("后退", "Back")}
            disabled={!activeTab?.canGoBack}
            onClick={() => { void handleNavigate("back"); }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 3.5 5.5 8l4.5 4.5" />
            </svg>
          </button>
          <button
            type="button"
            className="eb-icon-btn"
            title={mac ? tr("前进 (⌘])", "Forward (⌘])") : tr("前进 (Alt+→)", "Forward (Alt+→)")}
            aria-label={tr("前进", "Forward")}
            disabled={!activeTab?.canGoForward}
            onClick={() => { void handleNavigate("forward"); }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 3.5 10.5 8 6 12.5" />
            </svg>
          </button>
          <button
            type="button"
            className="eb-icon-btn"
            title={activeTab?.isLoading ? tr("停止加载", "Stop loading") : tr("刷新 ({key}R)", "Reload ({key}R)", { key: shortcut })}
            aria-label={activeTab?.isLoading ? tr("停止加载", "Stop loading") : tr("刷新", "Reload")}
            disabled={!activeTabHasLivePage}
            onClick={() => { void handleNavigate(activeTab?.isLoading ? "stop" : "reload"); }}
          >
            {activeTab?.isLoading ? (
              <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
              </svg>
            ) : (
              <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12.8 8a4.8 4.8 0 1 1-1.25-3.2M12.8 3.2v2.3h-2.3" />
              </svg>
            )}
          </button>
        </div>

        <form className="eb-omnibox" onSubmit={handleAddressSubmit}>
          <span className="eb-omnibox-icon" aria-hidden="true">
            {activeTab?.url?.startsWith("https://") ? (
              <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3.5" y="7.5" width="9" height="6" rx="1.5" />
                <path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="7.2" cy="7.2" r="4.5" />
                <path d="m10.8 10.8 2.6 2.6" />
              </svg>
            )}
          </span>
          <input
            ref={addressInputRef}
            type="text"
            className="eb-omnibox-input"
            value={urlDraft}
            placeholder={tr("输入网址、书签或历史关键词，回车前往…", "Enter URL, bookmark, or history keyword, then press Enter…")}
            onFocus={(e) => {
              addressFocusedRef.current = true;
              setOmniboxFocused(true);
              e.currentTarget.select();
            }}
            onCompositionStart={omniboxIme.onCompositionStart}
            onCompositionEnd={omniboxIme.onCompositionEnd}
            onBlur={() => {
              omniboxIme.onBlur();
              addressFocusedRef.current = false;
              setOmniboxFocused(false);
              setOmniboxEdited(false);
              setOmniboxSelectedIdx(-1);
              if (activeTab && !isBlankBrowserUrl(activeTab.url)) {
                setUrlDraft(activeTab.url);
              }
            }}
            onKeyDown={handleAddressKeyDown}
            onChange={(e) => {
              setUrlDraft(e.target.value);
              setOmniboxEdited(true);
            }}
          />
          {activeTabHasLivePage && activeTab && (
            <>
              <button
                type="button"
                className="eb-omnibox-star"
                data-bookmarked={designModeTabId === activeTab.tabId ? "true" : undefined}
                title={designModeTabId === activeTab.tabId ? tr("退出元素点选", "Exit element picker") : tr("点选网页元素并引用到对话", "Pick an element to reference in chat")}
                aria-label={tr("引用网页元素", "Reference a page element")}
                aria-pressed={designModeTabId === activeTab.tabId}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (designModeTabId === activeTab.tabId) {
                    setDesignModeTabId(null);
                    void invoke("agent_workspace_rpc", {
                      method: "browser_element_picker_stop",
                      args: { tabId: activeTab.tabId },
                    }).catch(() => {});
                  } else {
                    void invoke<{ ok?: boolean }>("agent_workspace_rpc", {
                      method: "browser_element_picker_start",
                      args: { tabId: activeTab.tabId },
                    }).then((res) => {
                      if (res?.ok && lastKey.current === captureKey) setDesignModeTabId(activeTab.tabId);
                      else if (res?.ok) void invoke("agent_workspace_rpc", {
                        method: "browser_element_picker_stop", args: { tabId: activeTab.tabId },
                      }).catch(() => {});
                    }).catch(() => {});
                  }
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 2.5 13 7.2 8.6 8.8 7 13.2 3 2.5Z" />
                  <path d="M9.5 9.5 13 13" />
                </svg>
              </button>
              <button
                type="button"
                className="eb-omnibox-star"
                title={tr("截图或框选后引用到对话", "Capture a view or region for the conversation")}
                aria-label={tr("截图引用", "Quote screenshot")}
                disabled={!shouldShowNativeWebView || capturing || Boolean(designModeTabId)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { capturePage(); }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
                  <path d="M1.5 5h3l1.4-2h4.2l1.4 2h3v8h-13Z" /><circle cx="8" cy="9" r="2.4" />
                </svg>
              </button>
              <button
                type="button"
                className="eb-omnibox-star"
                title={quoteFeedback || tr("引用选中文本，未选择时引用当前网页", "Quote selected text, or the page if nothing is selected")}
                aria-label={quoteFeedback || tr("引用选文或当前网页到对话", "Quote selection or page in chat")}
                disabled={!shouldShowNativeWebView || capturing || Boolean(designModeTabId)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => quoteReference()}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <path d={quoteFeedback ? "M2.5 8l3.5 3.5 7.5-7.5" : "M13 3H3v8h3v2.5L9.5 11H13V3Z"} />
                </svg>
              </button>
              <button
                type="button"
                className="eb-omnibox-star"
                data-bookmarked={activeTabBookmarked ? "true" : undefined}
                title={activeTabBookmarked ? tr("取消收藏此页", "Remove bookmark") : tr("收藏此页到书签", "Bookmark this page")}
                aria-label={activeTabBookmarked ? tr("取消收藏此页", "Remove bookmark") : tr("收藏此页到书签", "Bookmark this page")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { toggleBookmark(); }}
              >
                {activeTabBookmarked ? (
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
                    <path d="M8 2.1 9.85 5.85l4.15.6-3 2.93.71 4.13L8 11.56l-3.71 1.95.71-4.13-3-2.93 4.15-.6L8 2.1Z" />
                  </svg>
                ) : (
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round">
                    <path d="M8 2.4 9.75 5.95l3.9.57-2.82 2.75.67 3.88L8 11.32l-3.5 1.83.67-3.88-2.82-2.75 3.9-.57L8 2.4Z" />
                  </svg>
                )}
              </button>
            </>
          )}
        </form>

        {activeIsAgentRunning && activeTab && (
          <div className="eb-agent-pill" title={tr("直接点击下方网页也会自动暂停伙伴", "Clicking the page below also pauses the partner automatically")}>
            <span className="eb-agent-pill-dot" />
            <span>{activeTab.owner.agentName || tr("伙伴", "Partner")}</span>
            <button
              type="button"
              className="eb-agent-pill-btn"
              disabled={busy}
              onClick={() => { void runRpc("browser_takeover_begin", { tabId: activeTab.tabId }); }}
            >
              {tr("接管", "Take Over")}
            </button>
          </div>
        )}

        {(singleTab || usesHeaderSlot) && (
          <div className="eb-toolbar-actions">
            {libraryDrawerButton}
            {usesHeaderSlot && onOpenSettings && (
              <button
                type="button"
                className="eb-icon-btn"
                title={tr("内置浏览器设置", "Built-in browser settings")}
                aria-label={tr("内置浏览器设置", "Built-in browser settings")}
                onClick={onOpenSettings}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="2.2" />
                  <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
                </svg>
              </button>
            )}
          </div>
        )}

        {activeTab?.isLoading && (
          <div
            className="eb-progress-line"
            style={{ width: `${Math.max(8, Math.min(98, Math.round((activeTab.progress || 0.15) * 100)))}%` }}
          />
        )}
      </div>

      {/* Slim Hierarchical Bookmarks Bar (native macOS cascading NSMenu for folders) */}
      {showBookmarksBar && (
        <div className="eb-bookmarks-bar" role="navigation" aria-label={tr("书签栏", "Bookmarks bar")}>
          <div className="eb-bookmarks-bar-scroll">
            {bookmarksBarEntries.map((entry) => {
              if (entry.kind === "folder") {
                const isFolderOpen = activeBarFolderId === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    className="eb-bm-bar-item eb-bm-bar-folder"
                    data-active={isFolderOpen ? "true" : undefined}
                    title={mac ? tr("{name}（{count} 项）\n点击展开多级菜单 · ⌘ 点击菜单项新页签打开", "{name} ({count} items)\nClick to open menu · ⌘-Click an item to open in new tab", { name: entry.name, count: entry.node.totalCount }) : tr("在书签侧栏展开 {name}（{count} 项）", "Show {name} in bookmarks ({count} items)", { name: entry.name, count: entry.node.totalCount })}
                    onClick={(e) => {
                      void handleOpenBookmarkBarFolderMenu(entry.node, e.currentTarget);
                    }}
                  >
                    <svg className="eb-bm-bar-folder-icon" width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M2.25 4.5a1.25 1.25 0 0 1 1.25-1.25h2.6l1.35 1.5h5.05a1.25 1.25 0 0 1 1.25 1.25v5.5a1.25 1.25 0 0 1-1.25 1.25h-9A1.25 1.25 0 0 1 2.25 11.5v-7Z" />
                    </svg>
                    <span className="eb-bm-bar-label">{entry.name}</span>
                  </button>
                );
              }

              const bm = entry.bookmark;
              const colorIdx = hashBrowserColorIndex(displayBrowserHost(bm.url) || bm.title);
              return (
                <button
                  key={bm.id}
                  type="button"
                  className="eb-bm-bar-item"
                  title={tr("{title}\n{url}\n点击打开 · {key} 点击新建页签", "{title}\n{url}\nClick to open · {key}-Click for new tab", { key: mac ? "⌘" : "Ctrl", title: bm.title, url: bm.url })}
                  onClick={(e) => handleOpenSavedUrl(bm.url, e.metaKey || e.ctrlKey)}
                >
                  <BrowserFavicon
                    url={bm.url}
                    size={14}
                    className="eb-bm-bar-favicon"
                    fallback={<span className="eb-bm-bar-dot" data-color={String(colorIdx)} aria-hidden="true" />}
                  />
                  <span className="eb-bm-bar-label">{bm.title}</span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="eb-bm-bar-more"
            title={tr("在侧边栏查看全部书签", "View all bookmarks in sidebar")}
            onClick={() => openDrawerTab("bookmarks")}
          >
            {tr("全部 ({count})", "All ({count})", { count: library.bookmarks.length })}
          </button>
        </div>
      )}

      {/* Element picker status stays above the native webview */}
      {designModeTabId && activeTab?.tabId === designModeTabId && (
        <div className="kl-browser-picker-bar" role="status">
          <span>{tr("点击网页元素即可引用到对话，按 Esc 退出", "Click an element to reference it in chat. Press Esc to exit.")}</span>
          <button
            type="button"
            className="kl-review-dock-link"
            onClick={() => {
              const tid = designModeTabId;
              setDesignModeTabId(null);
              void invoke("agent_workspace_rpc", {
                method: "browser_element_picker_stop",
                args: { tabId: tid },
              }).catch(() => {});
            }}
          >
            {tr("退出点选", "Exit Picker")}
          </button>
        </div>
      )}

      {/* In-Flow Omnibox Autocomplete Panel (always above WKWebView, never clipped!) */}
      {omniboxPanelOpen && (
        <div className="eb-omnibox-panel" role="listbox" aria-label={tr("地址栏联想建议", "Address bar suggestions")}>
          {omniboxSuggestions.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === omniboxSelectedIdx}
              className="eb-suggest-row"
              data-selected={idx === omniboxSelectedIdx ? "true" : undefined}
              onMouseEnter={() => setOmniboxSelectedIdx(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                handleSelectOmniboxSuggestion(item, e.metaKey || e.ctrlKey);
              }}
            >
              <OmniboxSuggestionLeadingIcon item={item} />
              <span className="eb-suggest-copy">
                <span className="eb-suggest-title">{item.title}</span>
                <span className="eb-suggest-url">{item.url}</span>
              </span>
              <span className="eb-suggest-badge">{item.subtitle}</span>
            </button>
          ))}
        </div>
      )}

      {/* In-Flow Tab Group Action / Editor Bar (always above WKWebView, never clipped!) */}
      {activeGroupBarGroup && (
        <div
          className="eb-group-bar"
          data-group-color={String(activeGroupBarGroup.colorIndex)}
          role="region"
          aria-label={tr("编辑标签页组", "Edit tab group")}
        >
          <span className="eb-group-bar-dot" aria-hidden="true" />
          <input
            ref={groupTitleInputRef}
            type="text"
            className="eb-group-bar-input"
            value={groupTitleDraft}
            placeholder={tr("分组名称…", "Group name…")}
            aria-label={tr("分组名称", "Group name")}
            onCompositionStart={groupTitleIme.onCompositionStart}
            onCompositionEnd={groupTitleIme.onCompositionEnd}
            onBlur={groupTitleIme.onBlur}
            onChange={(e) => {
              const next = e.target.value;
              setGroupTitleDraft(next);
              renameBrowserTabGroup(activeGroupBarGroup.id, next);
            }}
            onKeyDown={(e) => {
              if (groupTitleIme.shouldIgnoreKeyDown(e)) return;
              if (e.key === "Enter" || e.key === "Escape") {
                e.preventDefault();
                setGroupBar(null);
              }
            }}
          />
          <div className="eb-group-bar-colors" role="radiogroup" aria-label={tr("分组颜色", "Group color")}>
            {BROWSER_TAB_GROUP_COLORS.map((opt) => (
              <button
                key={opt.index}
                type="button"
                role="radio"
                aria-checked={activeGroupBarGroup.colorIndex === opt.index}
                className="eb-group-color-swatch"
                data-selected={activeGroupBarGroup.colorIndex === opt.index ? "true" : undefined}
                style={{ backgroundColor: opt.color }}
                title={tr(opt.labelZh, opt.labelEn)}
                aria-label={tr(opt.labelZh, opt.labelEn)}
                onClick={() => setBrowserTabGroupColor(activeGroupBarGroup.id, opt.index)}
              />
            ))}
          </div>
          <div className="eb-group-bar-actions">
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              disabled={busy}
              onClick={() => { void handleNewTabInGroup(activeGroupBarGroup); }}
            >
              {tr("+ 组内新页签", "+ New Tab")}
            </button>
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              onClick={() => handleToggleGroupCollapsed(activeGroupBarGroup)}
            >
              {activeGroupBarGroup.collapsed ? tr("展开", "Expand") : tr("折叠", "Collapse")}
            </button>
            {activeGroupBarGroup.kind === "manual" && (
              <button
                type="button"
                className="eb-strip-btn"
                data-tone="ghost"
                onClick={() => {
                  ungroupManualTabGroup(activeGroupBarGroup.id);
                  setGroupBar(null);
                }}
              >
                {tr("取消分组", "Ungroup")}
              </button>
            )}
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              disabled={busy}
              onClick={() => { void handleCloseGroup(activeGroupBarGroup); }}
            >
              {tr("关闭分组", "Close Group")}
            </button>
            <button
              type="button"
              className="eb-passkey-close"
              onClick={() => setGroupBar(null)}
              aria-label={tr("完成编辑", "Done")}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {activeGroupBarTab && (
        <div className="eb-group-bar" role="region" aria-label={tr("页签分组操作", "Tab group actions")}>
          <span className="eb-group-bar-label" title={displayTabTitle(activeGroupBarTab, tr)}>
            {displayTabTitle(activeGroupBarTab, tr)}
          </span>
          <div className="eb-group-bar-actions">
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="primary"
              onClick={() => handleCreateGroupFromTab(activeGroupBarTab.tabId)}
            >
              {tr("添加到新分组", "Add to New Group")}
            </button>
            {groupedTabs.manualGroups.map((grp) => {
              const alreadyIn = grp.tabs.some((t) => t.tabId === activeGroupBarTab.tabId);
              return (
                <button
                  key={grp.id}
                  type="button"
                  className="eb-group-move-pill"
                  data-group-color={String(grp.colorIndex)}
                  disabled={alreadyIn}
                  onClick={() => {
                    addTabToManualGroup(grp.id, activeGroupBarTab.tabId);
                    setBrowserTabGroupCollapsed(grp.id, false);
                    setGroupBar(null);
                  }}
                >
                  <span className="eb-group-chip-dot" aria-hidden="true" />
                  <span>{grp.title}</span>
                </button>
              );
            })}
            {allTabsGroupLayout.groupByTabId.get(activeGroupBarTab.tabId)?.kind === "manual" && (
              <button
                type="button"
                className="eb-strip-btn"
                data-tone="ghost"
                onClick={() => {
                  removeTabFromManualGroup(activeGroupBarTab.tabId);
                  setGroupBar(null);
                }}
              >
                {tr("移出分组", "Remove from Group")}
              </button>
            )}
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              onClick={() => {
                setGroupBar(null);
                void handleCloseTab(activeGroupBarTab.tabId);
              }}
            >
              {tr("关闭页签", "Close Tab")}
            </button>
            <button
              type="button"
              className="eb-passkey-close"
              onClick={() => setGroupBar(null)}
              aria-label={tr("关闭操作栏", "Close bar")}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* Conditional Slim Single-Line Takeover / Human-Paused Strip */}
      {activeNeedsStrip && activeTab && (
        <div className="eb-takeover-strip" data-mode={activeTab.controlState}>
          <span className="eb-takeover-dot" />
          <span className="eb-takeover-copy" title={activeTab.takeoverSummary || undefined}>
            {activeTab.controlState === "awaiting_human" ? (
              <>
                <strong>
                  {tr("{agent}等待{reason}", "{agent} waiting for {reason}", {
                    agent: activeTab.owner.agentName || tr("伙伴", "Partner"),
                    reason: activeTab.takeoverReason
                      ? getTakeoverReasonText(activeTab.takeoverReason, tr)
                      : tr("接管", "Takeover"),
                  })}
                </strong>
                {activeTab.takeoverSummary
                  ? tr("：{summary}", ": {summary}", { summary: activeTab.takeoverSummary })
                  : tr(" — 请直接在下方网页完成操作", " — please complete this directly in the page below")}
              </>
            ) : (
              <>
                <strong>{tr("你正在手动操作", "Manual control active")}</strong>
                {activeTab.owner.runId
                  ? tr("（{agent}已暂停，交还后将重新读取网页）", " ({agent} is paused and will reread the page after handback)", {
                      agent: activeTab.owner.agentName || tr("伙伴", "Partner"),
                    })
                  : tr("（当前没有正在等待的任务）", " (No active task is waiting)") }
              </>
            )}
          </span>
          <div className="eb-takeover-actions">
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="primary"
              disabled={busy || (activeTab.controlState === "awaiting_human" && !activeTab.pendingApprovalId)}
              onClick={() => { void runRpc("browser_takeover_resume", { tabId: activeTab.tabId }); }}
            >
              {activeTab.controlState === "awaiting_human" ? tr("已完成，交还继续", "Done, Hand Back") : activeTab.owner.runId ? tr("交还继续", "Hand Back") : tr("完成查看", "Done")}
            </button>
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              disabled={busy || (activeTab.controlState === "awaiting_human" && !activeTab.pendingApprovalId)}
              onClick={() => { void runRpc("browser_takeover_resume", { tabId: activeTab.tabId, cancel: true }); }}
            >
              {tr("停止", "Stop")}
            </button>
          </div>
        </div>
      )}

      {visiblePasskeyNotice && activeTab && (
        <div className="eb-passkey-strip" role="status">
          <svg
            className="eb-passkey-icon"
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="5.5" cy="8" r="2.75" />
            <path d="M8.25 8H14m-2.25 0v2.25M13.5 8v1.75" />
          </svg>
          <span className="eb-passkey-copy">
            {visiblePasskeyNotice.action === "create"
              ? tr(
                  "受 macOS 系统限制，内置浏览器暂不支持创建通行密钥（Passkey），请在系统浏览器中完成设置。",
                  "Creating passkeys isn’t supported in the built-in browser due to macOS restrictions. Open this page in your system browser to finish setup.",
                )
              : tr(
                  "受 macOS 系统限制，内置浏览器暂不支持通行密钥（Passkey），可改用密码或验证码登录，或在系统浏览器中打开。",
                  "Passkeys aren’t supported in the built-in browser due to macOS restrictions. Use a password or code instead, or open this page in your system browser.",
                )}
          </span>
          <div className="eb-passkey-actions">
            {canOpenPasskeyUrlExternally(activeTab.url) && (
              <button
                type="button"
                className="eb-strip-btn"
                data-tone="ghost"
                onClick={() => {
                  void invoke("agent_runtime_open_url", { url: activeTab.url }).catch((err) => {
                    setError(errorText(err));
                  });
                }}
              >
                {tr("在系统浏览器中打开", "Open in System Browser")}
              </button>
            )}
            <button
              type="button"
              className="eb-passkey-close"
              onClick={() => setPasskeyNotice(null)}
              aria-label={tr("关闭提示", "Dismiss notice")}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="eb-error-strip" role="alert">
          <span>{error}</span>
          <button type="button" className="eb-error-close" onClick={() => setError("")} aria-label={tr("关闭提示", "Dismiss alert")}>×</button>
        </div>
      )}

      {/* Main Live Stage: Native WKWebView Viewport + Responsive Side/Overlay Drawer */}
      <div ref={stageRef} className="eb-stage">
        <div ref={viewportRef} className="eb-viewport">
          {occludedPoster && activeTab && occludedPoster.tabId === activeTab.tabId && !capture && (
            <img
              className="eb-occluded-poster"
              src={occludedPoster.src}
              alt=""
              aria-hidden="true"
              draggable={false}
            />
          )}
          {capture && capture.tabId === displayedId && (
            <BrowserCapture source={capture} onCancel={() => { setCapture(null); setError(""); }}
              onAccept={(file, description) => quote(description, file)} />
          )}
          {(!activeTab || isBlankBrowserUrl(activeTab.url)) && (
            <EmbeddedBrowserStartPage
              compact={!isWideStage}
              scope={standalone ? { kind: "agent" } : scope}
              startTabId={activeTab?.tabId}
              onPluginOpened={(snap) => {
                applySnapshot(snap);
                if (singleTab && snap.activeTabId) {
                  onBoundTabIdChange?.(snap.activeTabId);
                } else if (snap.activeTabId) {
                  setSelectedTabId(snap.activeTabId);
                }
              }}
              busy={busy}
              allTabs={allTabs}
              awaitingTabs={groupedTabs.awaiting}
              onNavigateUrl={handleStartNavigate}
              onActivateTab={(tabId) => {
                if (!scopedTabs.some((t) => t.tabId === tabId)) {
                  setSplitFilterActive(false);
                }
                void handleActivateTab(tabId);
              }}
              onOpenGroupsDrawer={() => openDrawerTab("groups")}
              onOpenSettings={onOpenSettings}
            />
          )}
        </div>

        <div
          key={drawerUsesOverlay ? "overlay" : "inline"}
          className="eb-drawer-wrap"
          data-open={drawerTab ? "true" : "false"}
          data-overlay={drawerUsesOverlay ? "true" : undefined}
          aria-hidden={!drawerTab}
          onTransitionEnd={(e) => {
            if (!document.hidden && e.propertyName === "width" && viewportRef.current && shouldShowNativeWebView && activeTab) {
              const rect = viewportRef.current.getBoundingClientRect();
              const visible = rect.width >= 8 && rect.height >= 8;
              syncBrowserViewport(ownerTokenRef.current, {
                visible,
                selectedAgentTab,
                x: rect.left,
                y: rect.top,
                width: rect.width,
                height: rect.height,
                activeTabId: visible ? activeTab.tabId : null,
                bookmarked: activeTabBookmarked,
                dispatchDisabled,
              }, false);
            }
          }}
        >
            <aside
              className="eb-drawer"
              aria-label={
                renderedDrawerTab === "groups"
                  ? tr("全部页签分组", "All tab groups")
                  : renderedDrawerTab === "bookmarks"
                    ? tr("浏览器书签", "Browser bookmarks")
                    : renderedDrawerTab === "history"
                      ? tr("浏览历史", "Browsing history")
                      : tr("页签操作记录", "Tab activity log")
              }
            >
              <div className="eb-drawer-head">
                <div className="eb-drawer-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "groups" ? "true" : undefined}
                    onClick={() => openDrawerTab("groups")}
                  >
                    {tr("页签", "Tabs")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "bookmarks" ? "true" : undefined}
                    onClick={() => openDrawerTab("bookmarks")}
                  >
                    {tr("书签", "Bookmarks")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "history" ? "true" : undefined}
                    onClick={() => openDrawerTab("history")}
                  >
                    {tr("历史", "History")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "actions" ? "true" : undefined}
                    onClick={() => openDrawerTab("actions")}
                  >
                    {tr("操作", "Activity")}
                  </button>
                </div>
                <button
                  type="button"
                  className="eb-icon-btn"
                  aria-label={tr("收起侧栏", "Collapse sidebar")}
                  onClick={() => setDrawerTab(null)}
                >
                  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                    <path d="M3 3 9 9M9 3 3 9" />
                  </svg>
                </button>
              </div>

              <div className="eb-drawer-body">
                {renderedDrawerTab === "groups" && (
                  <>
                    {!singleTab && (
                      <div className="eb-drawer-tools">
                        <div className="eb-drawer-tool-row">
                          <button
                            type="button"
                            className="eb-drawer-mini-btn"
                            disabled={busy}
                            onClick={() => { void handleCreateNewManualGroup(); }}
                          >
                            {tr("+ 新建标签页组", "+ New Tab Group")}
                          </button>
                        </div>
                      </div>
                    )}
                    {allTabs.length === 0 ? (
                      <div className="eb-drawer-empty">{tr("暂无已打开的页签", "No open tabs")}</div>
                    ) : (
                      <>
                        {groupedTabs.awaiting.length > 0 && (
                          <div className="eb-group-block">
                            <div className="eb-group-header">
                              <span className="eb-group-header-left">
                                <span className="eb-group-accent" style={{ background: "#f59e0b" }} />
                                <span className="eb-group-name">{tr("等待接管（{count}）", "Awaiting Takeover ({count})", { count: groupedTabs.awaiting.length })}</span>
                              </span>
                            </div>
                            {groupedTabs.awaiting.map((tab) => (
                              <div
                                key={`await:${tab.tabId}`}
                                className="eb-group-row"
                                data-active={tab.tabId === activeTab?.tabId ? "true" : undefined}
                                onClick={() => { void handleActivateTab(tab.tabId); }}
                              >
                                <span className="eb-group-row-copy">
                                  <span className="eb-group-row-title">{displayTabTitle(tab, tr)}</span>
                                  <span className="eb-group-row-meta">
                                    {tab.owner.agentName || tr("伙伴", "Partner")} · {tab.takeoverReason ? getTakeoverReasonText(tab.takeoverReason, tr) : tr("接管", "Takeover")}
                                  </span>
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        {groupedTabs.manualGroups.map((group) => (
                          <div key={group.id} className="eb-group-block">
                            <div className="eb-group-header">
                              <button
                                type="button"
                                className="eb-group-header-toggle"
                                aria-expanded={!group.collapsed}
                                onClick={() => handleToggleGroupCollapsed(group)}
                              >
                                <span className="eb-group-accent" data-color={String(group.colorIndex)} />
                                <span className="eb-group-name" title={group.title}>
                                  {group.title} ({group.tabs.length})
                                </span>
                              </button>
                              <div className="eb-group-header-actions">
                                <button
                                  type="button"
                                  className="eb-group-clear"
                                  title={tr("编辑分组名称与颜色", "Edit group name and color")}
                                  onClick={() => openGroupEditor(group, true)}
                                >
                                  {tr("编辑", "Edit")}
                                </button>
                                <button
                                  type="button"
                                  className="eb-group-clear"
                                  title={tr("取消分组（保留页签）", "Ungroup (keep tabs)")}
                                  onClick={() => ungroupManualTabGroup(group.id)}
                                >
                                  {tr("解散", "Ungroup")}
                                </button>
                                <button
                                  type="button"
                                  className="eb-group-clear"
                                  title={tr("关闭该组全部页签", "Close all tabs in this group")}
                                  onClick={() => { void handleCloseGroup(group); }}
                                >
                                  {tr("全关", "Close")}
                                </button>
                              </div>
                            </div>
                            {!group.collapsed && group.tabs.map((tab) => (
                              <div
                                key={tab.tabId}
                                className="eb-group-row"
                                data-preview={tab.preview || undefined}
                                data-active={tab.tabId === activeTab?.tabId ? "true" : undefined}
                                onClick={() => { void handleActivateTab(tab.tabId); }}
                              >
                                <BrowserFavicon
                                  url={isBlankBrowserUrl(tab.url) ? undefined : tab.url}
                                  size={14}
                                  className="eb-bm-bar-favicon"
                                  fallback={(
                                    <svg className="eb-tab-globe" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                                      <circle cx="8" cy="8" r="5.5" />
                                      <path d="M2.8 8h10.4M8 2.5c1.5 1.5 2.3 3.4 2.3 5.5S9.5 12 8 13.5C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.5Z" />
                                    </svg>
                                  )}
                                />
                                <span className="eb-group-row-copy">
                                  <span className="eb-group-row-title">{displayTabTitle(tab, tr)}</span>
                                  <span className="eb-group-row-meta">{displayBrowserHost(tab.url) || tr("新标签页", "New Tab")}</span>
                                </span>
                                <button
                                  type="button"
                                  className="eb-group-row-close"
                                  aria-label={tr("关闭页签", "Close tab")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleCloseTab(tab.tabId);
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                          </div>
                        ))}

                        {groupedTabs.ungroupedTabs.length > 0 && (
                          <div className="eb-group-block">
                            <div className="eb-group-header">
                              <span className="eb-group-header-left">
                                <span className="eb-group-name">{tr("未分组页签（{count}）", "Ungrouped Tabs ({count})", { count: groupedTabs.ungroupedTabs.length })}</span>
                              </span>
                            </div>
                            {groupedTabs.ungroupedTabs.map((tab) => (
                              <div
                                key={tab.tabId}
                                className="eb-group-row"
                                data-preview={tab.preview || undefined}
                                data-active={tab.tabId === activeTab?.tabId ? "true" : undefined}
                                onClick={() => { void handleActivateTab(tab.tabId); }}
                              >
                                <BrowserFavicon
                                  url={isBlankBrowserUrl(tab.url) ? undefined : tab.url}
                                  size={14}
                                  className="eb-bm-bar-favicon"
                                  fallback={(
                                    <svg className="eb-tab-globe" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                                      <circle cx="8" cy="8" r="5.5" />
                                      <path d="M2.8 8h10.4M8 2.5c1.5 1.5 2.3 3.4 2.3 5.5S9.5 12 8 13.5C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.5Z" />
                                    </svg>
                                  )}
                                />
                                <span className="eb-group-row-copy">
                                  <span className="eb-group-row-title">{displayTabTitle(tab, tr)}</span>
                                  <span className="eb-group-row-meta">{displayBrowserHost(tab.url) || tr("新标签页", "New Tab")}</span>
                                </span>
                                {!singleTab && (
                                  <button
                                    type="button"
                                    className="eb-group-row-close"
                                    title={tr("加入标签页组", "Add to tab group")}
                                    aria-label={tr("加入标签页组", "Add to tab group")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setGroupBar({ kind: "tab", tabId: tab.tabId });
                                    }}
                                  >
                                    +
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="eb-group-row-close"
                                  aria-label={tr("关闭页签", "Close tab")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleCloseTab(tab.tabId);
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                          </div>
                        )}

                        {groupedTabs.sidebarGroups.map((group) => (
                          <div key={group.id} className="eb-group-block">
                            <div className="eb-group-header">
                              <button
                                type="button"
                                className="eb-group-header-toggle"
                                aria-expanded={!group.collapsed}
                                onClick={() => handleToggleGroupCollapsed(group)}
                              >
                                <span className="eb-group-accent" data-color={String(group.colorIndex)} />
                                <span className="eb-group-name" title={group.title}>
                                  {group.title} ({group.tabs.length})
                                </span>
                              </button>
                              <div className="eb-group-header-actions">
                                <button
                                  type="button"
                                  className="eb-group-clear"
                                  onClick={() => handleToggleGroupCollapsed(group)}
                                >
                                  {group.collapsed ? tr("展开", "Expand") : tr("折叠", "Collapse")}
                                </button>
                                <button
                                  type="button"
                                  className="eb-group-clear"
                                  title={tr("关闭该侧边栏分组的全部页签", "Close all tabs in this sidebar group")}
                                  onClick={() => { void handleCloseGroup(group); }}
                                >
                                  {tr("全关", "Close")}
                                </button>
                              </div>
                            </div>
                            {!group.collapsed && group.tabs.map((tab) => (
                              <div
                                key={tab.tabId}
                                className="eb-group-row"
                                data-active={tab.tabId === activeTab?.tabId ? "true" : undefined}
                                onClick={() => { void handleActivateTab(tab.tabId); }}
                              >
                                <span className="eb-group-row-copy">
                                  <span className="eb-group-row-title">{displayTabTitle(tab, tr)}</span>
                                  <span className="eb-group-row-meta">
                                    {tab.owner.kind === "agent"
                                      ? (tab.owner.agentName || tr("伙伴", "Partner"))
                                      : tr("侧边栏", "Sidebar")}
                                    {displayBrowserHost(tab.url) ? ` · ${displayBrowserHost(tab.url)}` : ""}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  className="eb-group-row-close"
                                  aria-label={tr("关闭页签", "Close tab")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleCloseTab(tab.tabId);
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                          </div>
                        ))}
                      </>
                    )}
                  </>
                )}

              {renderedDrawerTab === "bookmarks" && (
                <div className="eb-drawer-lib">
                  {library.bookmarks.length > 0 && (
                    <div className="eb-drawer-tools">
                      <input
                        type="text"
                        className="eb-drawer-search"
                        value={bookmarkQuery}
                        placeholder={tr("搜索书签标题、网址或文件夹…", "Search bookmark titles, URLs, or folders…")}
                        onChange={(e) => setBookmarkQuery(e.target.value)}
                      />
                    </div>
                  )}

                  {library.bookmarks.length === 0 ? (
                    <div className="eb-drawer-empty">{tr("暂无已保存的书签", "No saved bookmarks")}</div>
                  ) : bookmarkTreeRoots.length === 0 ? (
                    <div className="eb-drawer-empty">{tr("未找到匹配的书签", "No matching bookmarks found")}</div>
                  ) : (
                    <div className="eb-bm-tree" role="tree" aria-label={tr("书签目录树", "Bookmark tree")}>
                      {bookmarkTreeRoots.map((root) => renderBookmarkTreeNode(root, 0))}
                    </div>
                  )}
                </div>
              )}

              {renderedDrawerTab === "history" && (
                <div className="eb-drawer-lib">
                  {library.history.length > 0 && (
                    <div className="eb-drawer-tools">
                      <input
                        type="text"
                        className="eb-drawer-search"
                        value={historyQuery}
                        placeholder={tr("搜索历史标题或网址…", "Search history titles or URLs…")}
                        onChange={(e) => setHistoryQuery(e.target.value)}
                      />
                      <div className="eb-drawer-tool-row">
                        <button
                          type="button"
                          className="eb-drawer-mini-btn"
                          onClick={() => clearBrowserHistory()}
                        >
                          {tr("清空历史", "Clear History")}
                        </button>
                      </div>
                    </div>
                  )}

                  {library.history.length === 0 ? (
                    <div className="eb-drawer-empty">{tr("暂无浏览历史", "No browsing history")}</div>
                  ) : filteredHistory.length === 0 ? (
                    <div className="eb-drawer-empty">{tr("未找到匹配的历史记录", "No matching history entries found")}</div>
                  ) : (
                    <div className="eb-group-block">
                      {filteredHistory.map((entry) => (
                        <div
                          key={entry.url}
                          className="eb-group-row eb-lib-row"
                          title={tr("{title}\n{url}\n点击打开 · {key} 点击新页签", "{title}\n{url}\nClick to open · {key}-Click for new tab", { key: mac ? "⌘" : "Ctrl", title: entry.title, url: entry.url })}
                          onClick={(e) => handleOpenSavedUrl(entry.url, e.metaKey || e.ctrlKey)}
                        >
                          <BrowserFavicon
                            url={entry.url}
                            size={14}
                            className="eb-bm-bar-favicon"
                            fallback={(
                              <span
                                className="eb-bm-bar-dot"
                                data-color={String(hashBrowserColorIndex(displayBrowserHost(entry.url) || entry.title))}
                                aria-hidden="true"
                              />
                            )}
                          />
                          <span className="eb-group-row-copy">
                            <span className="eb-group-row-title">{entry.title}</span>
                            <span className="eb-group-row-meta">
                              {displayBrowserHost(entry.url) || entry.url}
                              {entry.lastVisitAt > 0 ? ` · ${formatHistoryTime(entry.lastVisitAt, tr)}` : ""}
                              {entry.source === "chrome" ? " · Chrome" : ""}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="eb-group-row-close"
                            title={tr("移除此历史记录", "Remove from history")}
                            aria-label={tr("移除历史 {title}", "Remove history item {title}", { title: entry.title })}
                            onClick={(e) => {
                              e.stopPropagation();
                              removeHistoryEntryByUrl(entry.url);
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {renderedDrawerTab === "actions" && (
                activeActions.length === 0 ? (
                  <div className="eb-drawer-empty">{tr("当前页签暂无操作记录", "No activity logged for this tab")}</div>
                ) : (
                  <div className="eb-log-list">
                    {activeActions.map((item) => (
                      <div key={item.id} className="eb-log-row" data-ok={item.ok ? "true" : "false"}>
                        <span className="eb-log-time">{formatClock(item.at)}</span>
                        <span className="eb-log-text">
                          {item.summary}
                          {item.error ? ` · ${item.error}` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                )
              )}
              </div>

              {onOpenSettings && (
                <div className="eb-drawer-footer">
                  <button
                    type="button"
                    className="eb-drawer-import-btn"
                    onClick={() => {
                      setDrawerTab(null);
                      onOpenSettings();
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="2.2" />
                      <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
                    </svg>
                    <span>{tr("内置浏览器设置…", "Built-in Browser Settings…")}</span>
                  </button>
                </div>
              )}
            </aside>
          </div>
      </div>
    </div>
  );
}
