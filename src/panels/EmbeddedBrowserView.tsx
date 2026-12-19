import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type {
  BrowserTabSnapshot,
  BrowserTakeoverReason,
  BrowserWorkspaceSnapshot,
} from "../../packages/agent/protocol.ts";
import type {
  BrowserElementPickerPollResult,
  BrowserPickedElement,
} from "../../packages/agent/browser/types.ts";
import { dispatchImageArea, matchesDispatch, type BrowserDispatchEvent } from "../shared/browser-dispatch";
import { getLinkPreferences, linkHostname, setSiteDispatchEnabled, subscribeLinkPreferences } from "../shared/browser-link-preferences";
import { BrowserCapture, type BrowserCaptureSource } from "./BrowserCapture";
import { browserScopeId, isConversationTab, quoteBrowserView } from "../shared/browser-collaboration";
import { reviewQueueStore } from "../shared/review-queue";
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
  /** Conversation stream scope (task or partner) that hosts the built-in browser. */
  scope: BrowserConversationScope;
  /** True when the hosting conversation sidebar is expanded fullscreen. */
  fullscreen?: boolean;
  /** True when an overlapping modal or popover should temporarily hide the native WKWebView surface. */
  occluded?: boolean;
  /** Preferred tab ID to select when switching into this view. */
  preferredTabId?: string | null;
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

function hasVisibleModalOverlay(): boolean {
  const nodes = document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i] as HTMLElement;
    if (el.tagName === "DIALOG" || el.offsetParent !== null || getComputedStyle(el).position === "fixed") {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) return true;
    }
  }
  return false;
}

export function EmbeddedBrowserView({
  snapshot: externalSnapshot,
  onSnapshotChange,
  scope,
  fullscreen = false,
  occluded = false,
  preferredTabId,
  onOpenSettings,
}: EmbeddedBrowserViewProps) {
  const { tr, locale } = useI18n();
  const omniboxIme = useImeCompositionGuard();
  const ownerTokenRef = useRef<symbol>(Symbol("embedded-browser-viewport"));
  const shellRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const addressFocusedRef = useRef(false);
  const lastRecordedTabRef = useRef<Map<string, string>>(new Map());

  const [localSnapshot, setLocalSnapshot] = useState<BrowserWorkspaceSnapshot | null>(externalSnapshot);
  const [library, setLibrary] = useState<BrowserLibraryState>(() => getBrowserLibrarySnapshot());
  const defaultScopeIsolated = library.prefs.isolateTabsByConversation !== false;
  const [splitFilterActive, setSplitFilterActive] = useState<boolean>(defaultScopeIsolated);
  const [stageWidth, setStageWidth] = useState(0);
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
  const [historyQuery, setHistoryQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [domModalOpen, setDomModalOpen] = useState(false);
  const [designModeTabId, setDesignModeTabId] = useState<string | null>(null);
  const [capture, setCapture] = useState<BrowserCaptureSource | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [pickedElement, setPickedElement] = useState<BrowserPickedElement | null>(null);
  const [pickedComment, setPickedComment] = useState("");
  const pickedInputRef = useRef<HTMLInputElement | null>(null);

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
          setPickedElement(res.picked);
          setPickedComment("");
          requestAnimationFrame(() => pickedInputRef.current?.focus());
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

  // Track stage width to switch cleanly between narrow overlay drawer and side-by-side drawer
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let rafId = 0;
    let pendingWidth = Math.round(el.getBoundingClientRect().width);
    setStageWidth((curr) => (curr === pendingWidth ? curr : pendingWidth));
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const next = rect ? Math.round(rect.width) : Math.round(el.getBoundingClientRect().width);
      if (next === pendingWidth) return;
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

  const isWideStage = fullscreen || stageWidth >= 600;
  const drawerUsesOverlay = !isWideStage;

  // Keep default tab isolation preference in sync with Settings -> 浏览器 and conversation switches
  const scopeIdentity = `${scope.kind}:${scope.taskId ?? ""}:${scope.channelId ?? ""}:${scope.agentId ?? ""}`;
  useEffect(() => {
    setSplitFilterActive(defaultScopeIsolated);
  }, [defaultScopeIsolated, scopeIdentity]);

  // Subscribe to reactive local browser library (bookmarks, quick sites, history, prefs)
  useEffect(() => subscribeBrowserLibrary(setLibrary), []);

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

  // Watch DOM for any modal/dialog overlays so native WKWebView automatically steps behind them.
  // Filter out high-frequency SVG/Mofli/text-streaming mutations and coalesce checks to 1x per rAF.
  useEffect(() => {
    let rafId = 0;
    const runCheck = () => {
      rafId = 0;
      const next = hasVisibleModalOverlay();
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
      if (node.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
        return true;
      }
      return Boolean(node.querySelector('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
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
            || el.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]')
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
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  const allTabs = useMemo(() => localSnapshot?.tabs ?? [], [localSnapshot?.tabs]);

  const scopedTabs = useMemo(
    () => allTabs.filter((tab) => browserTabMatchesScope(tab, scope)),
    [scope, allTabs],
  );

  const visibleTabs = useMemo(
    () => (splitFilterActive ? scopedTabs : allTabs),
    [splitFilterActive, scopedTabs, allTabs],
  );

  const activeTab = useMemo<BrowserTabSnapshot | null>(() => {
    if (visibleTabs.length === 0) return null;
    if (preferredTabId) {
      const preferred = visibleTabs.find((t) => t.tabId === preferredTabId);
      if (preferred) return preferred;
    }
    const globalActive = localSnapshot?.activeTabId
      ? visibleTabs.find((t) => t.tabId === localSnapshot.activeTabId)
      : undefined;
    return globalActive ?? visibleTabs[0] ?? null;
  }, [visibleTabs, preferredTabId, localSnapshot?.activeTabId]);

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
  useEffect(() => {
    setCapture(null);
    setPickedElement(null);
    setDesignModeTabId(null);
  }, [captureKey]);
  const quote = (snippet: string, image?: File) => {
    if (lastKey.current !== captureKey) return;
    if (quoteBrowserView({ scopeId: browserScopeId(scope), snippet, image })) {
      setCapture(null);
      setError("");
    } else {
      setError(tr("无法加入当前对话，请检查输入框和附件数量。", "Check the composer and attachment limit, then try again."));
    }
  };

  // Native WKWebView viewport geometry sync
  const drawerOccludesWebView = Boolean(drawerTab && drawerUsesOverlay);
  const shouldShowNativeWebView = Boolean(
    activeTab
    && !isBlankBrowserUrl(activeTab.url)
    && !occluded
    && !capture
    && !domModalOpen
    && !drawerOccludesWebView,
  );

  const visiblePartnerTab = shouldShowNativeWebView && activeTab && activeTab.owner.kind === "agent"
    && isConversationTab(activeTab, scope) ? activeTab.tabId : null;
  useEffect(() => {
    if (!visiblePartnerTab) return;
    const report = (tabId: string | null) => {
      void invoke("agent_workspace_rpc", { method: "browser_visible_tab", args: { tabId } }).catch(() => {});
    };
    const update = () => report(document.hidden ? null : visiblePartnerTab);
    update();
    document.addEventListener("visibilitychange", update);
    return () => { document.removeEventListener("visibilitychange", update); report(null); };
  }, [visiblePartnerTab]);

  useEffect(() => {
    const owner = ownerTokenRef.current;
    claimBrowserViewport(owner);

    const pushBounds = (force = false) => {
      const el = viewportRef.current;
      if (!shouldShowNativeWebView || !el || !activeTab) {
        syncBrowserViewport(owner, {
          visible: false,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          activeTabId: null,
        }, force);
        return;
      }
      const rect = el.getBoundingClientRect();
      const visible = rect.width >= 8 && rect.height >= 8;
      syncBrowserViewport(owner, {
        visible,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        activeTabId: visible ? activeTab.tabId : null,
        bookmarked: activeTabBookmarked,
        dispatchDisabled,
      }, force);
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
    window.addEventListener("resize", scheduleBounds, { passive: true });

    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [shouldShowNativeWebView, activeTab?.tabId, activeTabBookmarked, dispatchDisabled, drawerTab, drawerUsesOverlay, fullscreen, showBookmarksBar, omniboxPanelOpen]);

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
      const res = await invoke<BrowserWorkspaceSnapshot | { snapshot?: BrowserWorkspaceSnapshot }>("agent_workspace_rpc", {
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
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }, [applySnapshot, refreshStatus]);

  const scopeCreateArgs = useMemo(() => {
    if (scope.kind === "matter" && scope.taskId) {
      return { rootTaskId: scope.taskId, taskId: scope.taskId };
    }
    return {
      ...(scope.channelId ? { channelId: scope.channelId } : {}),
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
    };
  }, [scope.kind, scope.taskId, scope.channelId, scope.agentId]);

  const handleNewTab = useCallback(async (rawUrl = "") => {
    const trimmed = rawUrl.trim();
    const resolved = trimmed ? resolveBrowserAddressInput(trimmed, library.prefs.searchEngine) : "";
    await runRpc("browser_tab_create", {
      url: resolved,
      newTab: true,
      activate: true,
      ...scopeCreateArgs,
    });
    if (!trimmed) {
      setTimeout(() => {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      }, 30);
    }
  }, [library.prefs.searchEngine, runRpc, scopeCreateArgs]);

  const handleActivateTab = useCallback(async (tabId: string) => {
    if (drawerUsesOverlay) setDrawerTab(null);
    if (splitFilterActive && !scopedTabs.some((t) => t.tabId === tabId)) {
      setSplitFilterActive(false);
    }
    if (tabId === activeTab?.tabId && tabId === localSnapshot?.activeTabId) return;
    await runRpc("browser_tab_activate", { tabId });
  }, [drawerUsesOverlay, splitFilterActive, scopedTabs, activeTab?.tabId, localSnapshot?.activeTabId, runRpc]);

  const handleCloseTab = useCallback(async (tabId: string) => {
    lastRecordedTabRef.current.delete(tabId);
    await runRpc("browser_tab_close", { tabId });
  }, [runRpc]);

  const handleNavigate = useCallback(async (action: "url" | "back" | "forward" | "reload" | "stop", url?: string) => {
    if (action === "url") {
      const trimmed = (url ?? "").trim();
      if (!trimmed) return;
      const resolved = resolveBrowserAddressInput(trimmed, library.prefs.searchEngine);
      if (drawerUsesOverlay) setDrawerTab(null);
      if (!activeTab) {
        await runRpc("browser_tab_create", {
          url: resolved,
          newTab: true,
          activate: true,
          ...scopeCreateArgs,
        });
        return;
      }
      await runRpc("browser_tab_navigate", { tabId: activeTab.tabId, action: "url", url: resolved });
      return;
    }
    if (!activeTab) return;
    await runRpc("browser_tab_navigate", { tabId: activeTab.tabId, action });
  }, [activeTab, drawerUsesOverlay, library.prefs.searchEngine, runRpc, scopeCreateArgs]);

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
    if (!openInNewTab && activeTab && isBlankBrowserUrl(activeTab.url)) {
      void handleNavigate("url", trimmed);
    } else {
      void handleNewTab(trimmed);
    }
  }, [activeTab, handleNavigate, handleNewTab]);

  const handleOpenSavedUrl = useCallback((url: string, openInNewTab = false) => {
    if (openInNewTab) {
      void handleNewTab(url);
    } else {
      void handleNavigate("url", url);
    }
  }, [handleNavigate, handleNewTab]);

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
      openDrawerTab("bookmarks");
    } finally {
      setActiveBarFolderId((prev) => (prev === folder.id ? null : prev));
    }
  }, [handleOpenSavedUrl, openDrawerTab]);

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
                title={tr("{title}\n{url}\n点击打开 · ⌘ 点击新页签", "{title}\n{url}\nClick to open · ⌘-Click for new tab", { title: bm.title, url: bm.url })}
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

  function quotePage() {
    if (!activeTab) return;
    void invoke<{ markdownSnippet?: string }>("agent_workspace_rpc", {
      method: "browser_extract_context", args: { tabId: activeTab.tabId },
    }).then((ctx) => {
      if (ctx?.markdownSnippet) quote(ctx.markdownSnippet);
    }).catch((err) => setError(errorText(err)));
  }

  function watchPage() {
    if (!activeTab) return;
    void invoke("agent_workspace_rpc", {
      method: "browser_watch_page",
      args: {
        url: activeTab.url, title: displayTabTitle(activeTab, tr), cadence: "daily",
        ...(scope.channelId ? { channelId: scope.channelId } : {}),
        ...(scope.agentId ? { agentId: scope.agentId } : {}),
      },
    }).catch((err) => setError(errorText(err)));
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
    if (activeTab.preview && request.action !== "disable") {
      void runRpc("browser_tab_keep", { tabId: activeTab.tabId });
    }
    switch (request.action) {
      case "capture":
      case "image":
        capturePage(request);
        break;
      case "quote":
        if (request.selection) {
          const url = new URL(activeTab.url);
          quote([url.origin + url.pathname, ...request.selection.split("\n").map((line) => "> " + line)].join("\n"));
        } else quotePage();
        break;
      case "annotate":
        if (!request.element) return;
        setPickedElement({ ...request.element, url: activeTab.url, pageTitle: activeTab.title,
          computedStyles: {}, outerHtmlSnippet: "" });
        setPickedComment("");
        requestAnimationFrame(() => pickedInputRef.current?.focus());
        break;
      case "watch": watchPage(); break;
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

  // Handle native browser keyboard shortcuts forwarded from WKWebView (⌘T, ⌘W, ⌘L)
  useEffect(() => {
    let mounted = true;
    let unlisten: UnlistenFn | undefined;
    void listen<NativeShortcutEvent>("browser-shortcut", ({ payload }) => {
      if (!mounted || !payload?.key) return;
      if (payload.key === "t") {
        void handleNewTab("");
      } else if (payload.key === "w" && activeTab) {
        void handleCloseTab(activeTab.tabId);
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
  }, [activeTab, handleNewTab, handleCloseTab]);

  // Also handle ⌘T / ⌘L / ⌘W when focus is inside the embedded browser chrome or when sidebar is fullscreen
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (occluded || domModalOpen) return;
      const activeEl = document.activeElement;
      const focusInsideBrowser = Boolean(activeEl && shellRef.current?.contains(activeEl));
      if (!fullscreen && !focusInsideBrowser) return;
      const key = e.key.toLowerCase();
      if (key === "l") {
        e.preventDefault();
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      } else if (key === "t") {
        e.preventDefault();
        void handleNewTab("");
      } else if (key === "w" && activeTab) {
        e.preventDefault();
        void handleCloseTab(activeTab.tabId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen, occluded, domModalOpen, activeTab, handleNewTab, handleCloseTab]);

  // Grouped tabs for the inline Tab Groups drawer
  const groupedTabs = useMemo(() => {
    const awaiting: BrowserTabSnapshot[] = [];
    const userTabs: BrowserTabSnapshot[] = [];
    const taskGroups = new Map<string, {
      scopeKey: string;
      title: string;
      colorIndex: number;
      tabs: BrowserTabSnapshot[];
    }>();

    for (const tab of allTabs) {
      if (tab.controlState === "awaiting_human") {
        awaiting.push(tab);
      }
      if (tab.owner.kind === "user") {
        userTabs.push(tab);
      } else {
        const key = tab.owner.scopeKey || `agent:${tab.owner.agentId || "default"}`;
        const existing = taskGroups.get(key);
        if (existing) {
          existing.tabs.push(tab);
        } else {
          taskGroups.set(key, {
            scopeKey: key,
            title: tab.owner.taskTitle || tr("{agent} 的对话", "{agent}'s conversation", { agent: tab.owner.agentName || tr("伙伴", "Partner") }),
            colorIndex: tab.owner.groupColorIndex ?? 0,
            tabs: [tab],
          });
        }
      }
    }
    return {
      awaiting,
      userTabs,
      taskGroups: Array.from(taskGroups.values()),
    };
  }, [allTabs, tr]);

  const awaitingCount = localSnapshot?.awaitingTakeoverCount ?? 0;

  const renderTabPill = (tab: BrowserTabSnapshot) => {
    const isActive = tab.tabId === activeTab?.tabId;
    const isAgent = tab.owner.kind === "agent";
    const agentInitial = (tab.owner.agentName || tr("伙", "P")).slice(0, 1);
    const showDot = isAgent && (
      tab.controlState === "agent"
      || tab.controlState === "awaiting_human"
      || tab.controlState === "human"
    );

    return (
      <div
        key={tab.tabId}
        role="tab"
        tabIndex={0}
        aria-selected={isActive}
        className="eb-tab"
        data-active={isActive ? "true" : undefined}
        data-owner={tab.owner.kind}
        data-group-color={isAgent ? String(tab.owner.groupColorIndex ?? 0) : undefined}
        data-preview={tab.preview || undefined}
        title={tab.preview
          ? tr("双击保留此页签", "Double-click to keep this tab") + "\n" + tabOwnerTooltip(tab, tr)
          : tabOwnerTooltip(tab, tr)}
        onDoubleClick={(event) => {
          if (!tab.preview || (event.target as Element).closest("button")) return;
          void runRpc("browser_tab_keep", { tabId: tab.tabId });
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

  const tabStripContent = (
    <>
      <div className="eb-tab-scroll" role="tablist" aria-label={tr("浏览器页签", "Browser tabs")}>
        {visibleTabs.map(renderTabPill)}
      </div>
      <button
        type="button"
        className="eb-icon-btn"
        title={tr("新建页签 (⌘T)", "New tab (⌘T)")}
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
  const activeTabHasLivePage = Boolean(activeTab && !isBlankBrowserUrl(activeTab.url));
  const showScopeToggle = allTabs.length > 0 && (allTabs.length !== scopedTabs.length || !splitFilterActive);

  return (
    <div ref={shellRef} className="eb-shell" data-mode={isWideStage ? "main" : "split"}>
      {/* Unified Embedded Tab Strip + Scope Filter + Drawer Controls */}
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
          <button
            type="button"
            className="eb-count-btn"
            data-active={drawerTab === "groups" ? "true" : undefined}
            data-warn={awaitingCount > 0 ? "true" : undefined}
            title={tr("按任务与伙伴查看全部页签", "View all tabs by task and partner")}
            onClick={() => setDrawerTab((prev) => (prev === "groups" ? null : "groups"))}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2.5" y="3" width="11" height="10" rx="2" />
              <path d="M2.5 6.5h11" />
            </svg>
            <span>{allTabs.length}</span>
          </button>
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
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.2" />
              <path d="M9.75 2.75v10.5" />
            </svg>
          </button>
        </div>
      </div>

      {/* Slim Single-Row Navigation Bar */}
      <div className="eb-toolbar">
        <div className="eb-nav-group">
          <button
            type="button"
            className="eb-icon-btn"
            title={tr("后退 (⌘[)", "Back (⌘[)")}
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
            title={tr("前进 (⌘])", "Forward (⌘])")}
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
            title={activeTab?.isLoading ? tr("停止加载", "Stop loading") : tr("刷新 (⌘R)", "Reload (⌘R)")}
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
                title={designModeTabId === activeTab.tabId ? tr("退出页面元素点选（Design Mode）", "Exit element picker (Design Mode)") : tr("点选页面元素添加批注（指哪改哪）", "Pick a page element to annotate (Point & Edit)")}
                aria-label={tr("点选页面元素添加批注", "Pick a page element to annotate")}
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
                    setPickedElement(null);
                    setPickedComment("");
                    void invoke<{ ok?: boolean }>("agent_workspace_rpc", {
                      method: "browser_element_picker_start",
                      args: { tabId: activeTab.tabId },
                    }).then((res) => {
                      if (res?.ok) setDesignModeTabId(activeTab.tabId);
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
                title={tr("引用当前网页或选中内容到输入框", "Quote current page or selection to composer")}
                aria-label={tr("引用当前网页到对话", "Quote current page to conversation")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { quotePage(); }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M13 3H3v8h3v2.5L9.5 11H13V3Z" />
                </svg>
              </button>
              <button
                type="button"
                className="eb-omnibox-star"
                title={tr("定时监控此页面变化（仅在内容变化时通知）", "Monitor this page on a schedule (notify only on changes)")}
                aria-label={tr("监控此页变化", "Monitor page changes")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { watchPage(); }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M1.6 8s2.4-4.2 6.4-4.2S14.4 8 14.4 8s-2.4 4.2-6.4 4.2S1.6 8 1.6 8Z" />
                  <circle cx="8" cy="8" r="1.9" />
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
                    title={tr("{name}（{count} 项）\n点击展开多级菜单 · ⌘ 点击菜单项新页签打开", "{name} ({count} items)\nClick to open menu · ⌘-Click an item to open in new tab", { name: entry.name, count: entry.node.totalCount })}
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
                  title={tr("{title}\n{url}\n点击打开 · ⌘ 点击新建页签", "{title}\n{url}\nClick to open · ⌘-Click for new tab", { title: bm.title, url: bm.url })}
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

      {/* In-Flow Design Mode Status & Picked Element Annotation Card (always above WKWebView) */}
      {designModeTabId && activeTab?.tabId === designModeTabId && (
        <div className="kl-browser-picker-bar" role="status">
          <span>{tr("指哪改哪已开启：点击下方网页任意元素即可添加定点修订批注（按 Esc 退出）", "Point & Edit active: click any element below to add a targeted revision note (press Esc to exit)")}</span>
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

      {pickedElement && (
        <div className="kl-browser-picked-card" role="region" aria-label={tr("网页元素批注", "Web element annotation")}>
          <div className="kl-browser-picked-head">
            <span className="kl-review-kind-pill" data-kind="web_element">{tr("网页元素", "Web Element")}</span>
            <span className="kl-browser-picked-selector" title={pickedElement.cssSelector}>
              {pickedElement.cssSelector || `<${pickedElement.tagName}>`}
            </span>
            {pickedElement.rect.width > 0 && (
              <span className="kl-browser-picked-meta">
                {pickedElement.rect.width}×{pickedElement.rect.height}
              </span>
            )}
            <button
              type="button"
              className="kl-review-item-remove"
              aria-label={tr("取消元素批注", "Cancel element annotation")}
              onClick={() => {
                setPickedElement(null);
                setPickedComment("");
              }}
            >
              ×
            </button>
          </div>
          {pickedElement.textPreview && (
            <div className="kl-review-item-excerpt">“{pickedElement.textPreview}”</div>
          )}
          <form
            className="kl-browser-picked-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!pickedComment.trim()) return;
              reviewQueueStore.add({
                locator: {
                  kind: "web_element",
                  url: pickedElement.url || activeTab?.url || "",
                  pageTitle: pickedElement.pageTitle || activeTab?.title || undefined,
                  cssSelector: pickedElement.cssSelector,
                  tagName: pickedElement.tagName,
                  textPreview: pickedElement.textPreview || undefined,
                  outerHtmlSnippet: pickedElement.outerHtmlSnippet || undefined,
                  computedStyles: pickedElement.computedStyles,
                  rect: pickedElement.rect,
                },
                comment: pickedComment.trim(),
              });
              setPickedElement(null);
              setPickedComment("");
            }}
          >
            <input
              ref={pickedInputRef}
              type="text"
              className="kl-review-inline-input"
              placeholder={tr("告诉伙伴这个元素要怎么改（如：圆角改 8px、间距调宽）…", "Tell Partner how to change this element (e.g., 8px radius, wider spacing)…")}
              value={pickedComment}
              onChange={(e) => setPickedComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setPickedElement(null);
                  setPickedComment("");
                }
              }}
            />
            <button
              type="submit"
              className="kl-sel-popover-trigger"
              disabled={!pickedComment.trim()}
            >
              {tr("加入修订篮", "Add to Review Queue")}
            </button>
          </form>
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
                {tr("（{agent}已暂停，完成后点击交还即可继续）", " ({agent} is paused; click Hand Back when done to resume)", {
                  agent: activeTab.owner.agentName || tr("伙伴", "Partner"),
                })}
              </>
            )}
          </span>
          <div className="eb-takeover-actions">
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="primary"
              disabled={busy}
              onClick={() => { void runRpc("browser_takeover_resume", { tabId: activeTab.tabId }); }}
            >
              {activeTab.controlState === "awaiting_human" ? tr("已完成，交还继续", "Done, Hand Back") : tr("交还继续", "Hand Back")}
            </button>
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              disabled={busy}
              onClick={() => { void runRpc("browser_takeover_resume", { tabId: activeTab.tabId, cancel: true }); }}
            >
              {tr("停止", "Stop")}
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
          {capture && capture.tabId === displayedId && (
            <BrowserCapture source={capture} onCancel={() => { setCapture(null); setError(""); }}
              onAccept={(file, description) => quote(description, file)} />
          )}
          {(!activeTab || isBlankBrowserUrl(activeTab.url)) && (
            <EmbeddedBrowserStartPage
              compact={!isWideStage}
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
          className="eb-drawer-wrap"
          data-open={drawerTab ? "true" : "false"}
          data-overlay={drawerUsesOverlay ? "true" : undefined}
          aria-hidden={!drawerTab}
          onTransitionEnd={(e) => {
            if (e.propertyName === "width" && viewportRef.current && shouldShowNativeWebView && activeTab) {
              const rect = viewportRef.current.getBoundingClientRect();
              const visible = rect.width >= 8 && rect.height >= 8;
              syncBrowserViewport(ownerTokenRef.current, {
                visible,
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
                allTabs.length === 0 ? (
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

                    {groupedTabs.userTabs.length > 0 && (
                      <div className="eb-group-block">
                        <div className="eb-group-header">
                          <span className="eb-group-header-left">
                            <span className="eb-group-name">{tr("我的页签（{count}）", "My Tabs ({count})", { count: groupedTabs.userTabs.length })}</span>
                          </span>
                        </div>
                        {groupedTabs.userTabs.map((tab) => (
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
                    )}

                    {groupedTabs.taskGroups.map((group) => (
                      <div key={group.scopeKey} className="eb-group-block">
                        <div className="eb-group-header">
                          <span className="eb-group-header-left">
                            <span className="eb-group-accent" data-color={String(group.colorIndex)} />
                            <span className="eb-group-name" title={group.title}>{group.title}</span>
                          </span>
                          <button
                            type="button"
                            className="eb-group-clear"
                            title={tr("关闭该任务全部页签", "Close all tabs for this task")}
                            onClick={() => { void runRpc("browser_tabs_close_scope", { scopeKey: group.scopeKey }); }}
                          >
                            {tr("全关", "Close All")}
                          </button>
                        </div>
                        {group.tabs.map((tab) => (
                          <div
                            key={tab.tabId}
                            className="eb-group-row"
                            data-active={tab.tabId === activeTab?.tabId ? "true" : undefined}
                            onClick={() => { void handleActivateTab(tab.tabId); }}
                          >
                            <span className="eb-group-row-copy">
                              <span className="eb-group-row-title">{displayTabTitle(tab, tr)}</span>
                              <span className="eb-group-row-meta">
                                {tab.owner.agentName || tr("伙伴", "Partner")}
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
                )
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
                          title={tr("{title}\n{url}\n点击打开 · ⌘ 点击新页签", "{title}\n{url}\nClick to open · ⌘-Click for new tab", { title: entry.title, url: entry.url })}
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
