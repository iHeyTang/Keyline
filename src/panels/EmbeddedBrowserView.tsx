import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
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
  releaseBrowserViewport,
  syncBrowserViewport,
} from "../shared/browser-viewport";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { BrowserFavicon, useBrowserFavicon } from "./BrowserFavicon";
import { EmbeddedBrowserStartPage } from "./EmbeddedBrowserStartPage";
import "./embedded-browser.css";

const TAKEOVER_REASON_TEXT: Record<BrowserTakeoverReason, string> = {
  login: "登录",
  captcha: "验证码",
  payment: "支付确认",
  confirm_submit: "提交确认",
  manual_step: "手动操作",
};

type BrowserDrawerTab = "groups" | "bookmarks" | "history" | "actions";

export interface EmbeddedBrowserViewProps {
  snapshot: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  /** Conversation stream scope (task or partner) that hosts this sidebar browser. */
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
  return "操作失败，请重试。";
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatHistoryTime(ts: number): string {
  if (!ts || ts <= 0) return "";
  const now = Date.now();
  const diff = now - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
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

function displayTabTitle(tab: BrowserTabSnapshot): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (isBlankBrowserUrl(tab.url)) return "新标签页";
  return displayBrowserHost(tab.url) || tab.url;
}

function tabOwnerTooltip(tab: BrowserTabSnapshot): string {
  const title = displayTabTitle(tab);
  const host = displayBrowserHost(tab.url);
  if (tab.owner.kind === "user") {
    const scopePart = tab.owner.taskTitle || tab.owner.agentName;
    if (scopePart) {
      return `${title}${host ? ` (${host})` : ""}\n归属：${scopePart}`;
    }
    return host ? `${title}\n${host}` : title;
  }
  const stateLabel = tab.controlState === "awaiting_human"
    ? "等待接管"
    : tab.controlState === "human"
      ? "手动接管中"
      : tab.controlState === "agent"
        ? "伙伴操作中"
        : "已完成 / 空闲";
  const scopePart = tab.owner.taskTitle || "对话";
  const agentPart = tab.owner.agentName || "伙伴";
  return `${title}${host ? ` (${host})` : ""}\n归属：${scopePart} · ${agentPart} · ${stateLabel}`;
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

  // If a specifically requested tab (e.g., takeover jump) lives outside current scope, reveal all tabs
  useEffect(() => {
    if (!preferredTabId) return;
    if (allTabs.some((t) => t.tabId === preferredTabId) && !scopedTabs.some((t) => t.tabId === preferredTabId)) {
      setSplitFilterActive(false);
    }
  }, [preferredTabId, allTabs, scopedTabs]);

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
          title: displayTabTitle(t),
          ownerLabel: t.owner.kind === "agent" ? (t.owner.agentName || "伙伴") : "我的页签",
        })),
      bookmarks: library.bookmarks,
      quickSites: library.quickSites,
      history: library.history,
      limit: 6,
    });
  }, [omniboxFocused, omniboxEdited, urlDraft, allTabs, library.bookmarks, library.quickSites, library.history]);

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

  // Native WKWebView viewport geometry sync
  const drawerOccludesWebView = Boolean(drawerTab && drawerUsesOverlay);
  const shouldShowNativeWebView = Boolean(
    activeTab
    && !isBlankBrowserUrl(activeTab.url)
    && !occluded
    && !domModalOpen
    && !drawerOccludesWebView,
  );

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

    const ro = new ResizeObserver(scheduleBounds);
    if (viewportRef.current) {
      ro.observe(viewportRef.current);
    }
    window.addEventListener("resize", scheduleBounds, { passive: true });

    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [shouldShowNativeWebView, activeTab?.tabId, drawerTab, drawerUsesOverlay, fullscreen, showBookmarksBar, omniboxPanelOpen]);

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
                title={`${bm.title}\n${bm.url}\n点击打开 · ⌘ 点击新页签`}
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
                    title="添加到起始页「常用网站」"
                    aria-label={`将 ${bm.title} 添加到常用网站`}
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
                    title="删除书签"
                    aria-label={`删除书签 ${bm.title}`}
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
            title: tab.owner.taskTitle || `${tab.owner.agentName || "伙伴"} 的对话`,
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
  }, [allTabs]);

  const awaitingCount = localSnapshot?.awaitingTakeoverCount ?? 0;

  const renderTabPill = (tab: BrowserTabSnapshot) => {
    const isActive = tab.tabId === activeTab?.tabId;
    const isAgent = tab.owner.kind === "agent";
    const agentInitial = (tab.owner.agentName || "伙").slice(0, 1);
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
        title={tabOwnerTooltip(tab)}
        onClick={() => { void handleActivateTab(tab.tabId); }}
        onKeyDown={(e) => {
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
        <span className="eb-tab-title">{displayTabTitle(tab)}</span>
        <button
          type="button"
          className="eb-tab-close"
          aria-label={`关闭页签 ${displayTabTitle(tab)}`}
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
      <div className="eb-tab-scroll" role="tablist" aria-label="浏览器页签">
        {visibleTabs.map(renderTabPill)}
      </div>
      <button
        type="button"
        className="eb-icon-btn"
        title="新建页签 (⌘T)"
        aria-label="新建页签"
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
            title={splitFilterActive ? "当前仅显示本对话页签，点击查看全部页签" : "当前显示全部页签，点击仅看本对话"}
            onClick={() => setSplitFilterActive((v) => !v)}
          >
            {splitFilterActive ? `当前 ${scopedTabs.length}` : `全部 ${allTabs.length}`}
          </button>
        )}
        <div className="eb-header-right">
          <button
            type="button"
            className="eb-count-btn"
            data-active={drawerTab === "groups" ? "true" : undefined}
            data-warn={awaitingCount > 0 ? "true" : undefined}
            title="按任务与伙伴查看全部页签"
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
            title="书签、历史与操作记录"
            aria-label="书签、历史与操作记录"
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
            title="后退 (⌘[)"
            aria-label="后退"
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
            title="前进 (⌘])"
            aria-label="前进"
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
            title={activeTab?.isLoading ? "停止加载" : "刷新 (⌘R)"}
            aria-label={activeTab?.isLoading ? "停止加载" : "刷新"}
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
            placeholder="输入网址、书签或历史关键词，回车前往…"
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
                title={designModeTabId === activeTab.tabId ? "退出页面元素点选（Design Mode）" : "点选页面元素添加批注（指哪改哪）"}
                aria-label="点选页面元素添加批注"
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
                title="引用当前网页或选中内容到输入框"
                aria-label="引用当前网页到对话"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  void invoke<{ markdownSnippet?: string; title?: string; url?: string }>("agent_workspace_rpc", {
                    method: "browser_extract_context",
                    args: { tabId: activeTab.tabId },
                  }).then((ctx) => {
                    if (ctx?.markdownSnippet) {
                      window.dispatchEvent(new CustomEvent("keyline:quote-browser-context", {
                        detail: { snippet: ctx.markdownSnippet, title: ctx.title, url: ctx.url },
                      }));
                    }
                  }).catch(() => {});
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M13 3H3v8h3v2.5L9.5 11H13V3Z" />
                </svg>
              </button>
              <button
                type="button"
                className="eb-omnibox-star"
                title="定时监控此页面变化（仅在内容变化时通知）"
                aria-label="监控此页变化"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  void invoke("agent_workspace_rpc", {
                    method: "browser_watch_page",
                    args: {
                      url: activeTab.url,
                      title: displayTabTitle(activeTab),
                      cadence: "daily",
                      ...(scope?.channelId ? { channelId: scope.channelId } : {}),
                      ...(scope?.agentId ? { agentId: scope.agentId } : {}),
                    },
                  }).catch(() => {});
                }}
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
                title={activeTabBookmarked ? "取消收藏此页" : "收藏此页到书签"}
                aria-label={activeTabBookmarked ? "取消收藏此页" : "收藏此页到书签"}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  toggleCurrentPageBookmark(activeTab.url, displayTabTitle(activeTab));
                }}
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
          <div className="eb-agent-pill" title="直接点击下方网页也会自动暂停伙伴">
            <span className="eb-agent-pill-dot" />
            <span>{activeTab.owner.agentName || "伙伴"}</span>
            <button
              type="button"
              className="eb-agent-pill-btn"
              disabled={busy}
              onClick={() => { void runRpc("browser_takeover_begin", { tabId: activeTab.tabId }); }}
            >
              接管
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
        <div className="eb-bookmarks-bar" role="navigation" aria-label="书签栏">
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
                    title={`${entry.name}（${entry.node.totalCount} 项）\n点击展开多级菜单 · ⌘ 点击菜单项新页签打开`}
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
                  title={`${bm.title}\n${bm.url}\n点击打开 · ⌘ 点击新建页签`}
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
            title="在侧边栏查看全部书签"
            onClick={() => openDrawerTab("bookmarks")}
          >
            全部 ({library.bookmarks.length})
          </button>
        </div>
      )}

      {/* In-Flow Design Mode Status & Picked Element Annotation Card (always above WKWebView) */}
      {designModeTabId && activeTab?.tabId === designModeTabId && (
        <div className="kl-browser-picker-bar" role="status">
          <span>指哪改哪已开启：点击下方网页任意元素即可添加定点修订批注（按 Esc 退出）</span>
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
            退出点选
          </button>
        </div>
      )}

      {pickedElement && (
        <div className="kl-browser-picked-card" role="region" aria-label="网页元素批注">
          <div className="kl-browser-picked-head">
            <span className="kl-review-kind-pill" data-kind="web_element">网页元素</span>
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
              aria-label="取消元素批注"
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
              placeholder="告诉伙伴这个元素要怎么改（如：圆角改 8px、间距调宽）…"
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
              加入修订篮
            </button>
          </form>
        </div>
      )}

      {/* In-Flow Omnibox Autocomplete Panel (always above WKWebView, never clipped!) */}
      {omniboxPanelOpen && (
        <div className="eb-omnibox-panel" role="listbox" aria-label="地址栏联想建议">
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
                  {activeTab.owner.agentName || "伙伴"}等待{activeTab.takeoverReason ? TAKEOVER_REASON_TEXT[activeTab.takeoverReason] : "接管"}
                </strong>
                {activeTab.takeoverSummary ? `：${activeTab.takeoverSummary}` : " — 请直接在下方网页完成操作"}
              </>
            ) : (
              <>
                <strong>你正在手动操作</strong>
                （{activeTab.owner.agentName || "伙伴"}已暂停，完成后点击交还即可继续）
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
              {activeTab.controlState === "awaiting_human" ? "已完成，交还继续" : "交还继续"}
            </button>
            <button
              type="button"
              className="eb-strip-btn"
              data-tone="ghost"
              disabled={busy}
              onClick={() => { void runRpc("browser_takeover_resume", { tabId: activeTab.tabId, cancel: true }); }}
            >
              停止
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="eb-error-strip" role="alert">
          <span>{error}</span>
          <button type="button" className="eb-error-close" onClick={() => setError("")} aria-label="关闭提示">×</button>
        </div>
      )}

      {/* Main Live Stage: Native WKWebView Viewport + Responsive Side/Overlay Drawer */}
      <div ref={stageRef} className="eb-stage">
        <div ref={viewportRef} className="eb-viewport">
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
              }, false);
            }
          }}
        >
            <aside
              className="eb-drawer"
              aria-label={
                renderedDrawerTab === "groups"
                  ? "全部页签分组"
                  : renderedDrawerTab === "bookmarks"
                    ? "浏览器书签"
                    : renderedDrawerTab === "history"
                      ? "浏览历史"
                      : "页签操作记录"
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
                    页签
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "bookmarks" ? "true" : undefined}
                    onClick={() => openDrawerTab("bookmarks")}
                  >
                    书签
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "history" ? "true" : undefined}
                    onClick={() => openDrawerTab("history")}
                  >
                    历史
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="eb-drawer-tab"
                    data-active={renderedDrawerTab === "actions" ? "true" : undefined}
                    onClick={() => openDrawerTab("actions")}
                  >
                    操作
                  </button>
                </div>
                <button
                  type="button"
                  className="eb-icon-btn"
                  aria-label="收起侧栏"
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
                  <div className="eb-drawer-empty">暂无已打开的页签</div>
                ) : (
                  <>
                    {groupedTabs.awaiting.length > 0 && (
                      <div className="eb-group-block">
                        <div className="eb-group-header">
                          <span className="eb-group-header-left">
                            <span className="eb-group-accent" style={{ background: "#f59e0b" }} />
                            <span className="eb-group-name">等待接管（{groupedTabs.awaiting.length}）</span>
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
                              <span className="eb-group-row-title">{displayTabTitle(tab)}</span>
                              <span className="eb-group-row-meta">
                                {tab.owner.agentName || "伙伴"} · {tab.takeoverReason ? TAKEOVER_REASON_TEXT[tab.takeoverReason] : "接管"}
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
                            <span className="eb-group-name">我的页签（{groupedTabs.userTabs.length}）</span>
                          </span>
                        </div>
                        {groupedTabs.userTabs.map((tab) => (
                          <div
                            key={tab.tabId}
                            className="eb-group-row"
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
                              <span className="eb-group-row-title">{displayTabTitle(tab)}</span>
                              <span className="eb-group-row-meta">{displayBrowserHost(tab.url) || "新标签页"}</span>
                            </span>
                            <button
                              type="button"
                              className="eb-group-row-close"
                              aria-label="关闭页签"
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
                            title="关闭该任务全部页签"
                            onClick={() => { void runRpc("browser_tabs_close_scope", { scopeKey: group.scopeKey }); }}
                          >
                            全关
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
                              <span className="eb-group-row-title">{displayTabTitle(tab)}</span>
                              <span className="eb-group-row-meta">
                                {tab.owner.agentName || "伙伴"}
                                {displayBrowserHost(tab.url) ? ` · ${displayBrowserHost(tab.url)}` : ""}
                              </span>
                            </span>
                            <button
                              type="button"
                              className="eb-group-row-close"
                              aria-label="关闭页签"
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
                        placeholder="搜索书签标题、网址或文件夹…"
                        onChange={(e) => setBookmarkQuery(e.target.value)}
                      />
                    </div>
                  )}

                  {library.bookmarks.length === 0 ? (
                    <div className="eb-drawer-empty">暂无已保存的书签</div>
                  ) : bookmarkTreeRoots.length === 0 ? (
                    <div className="eb-drawer-empty">未找到匹配的书签</div>
                  ) : (
                    <div className="eb-bm-tree" role="tree" aria-label="书签目录树">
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
                        placeholder="搜索历史标题或网址…"
                        onChange={(e) => setHistoryQuery(e.target.value)}
                      />
                      <div className="eb-drawer-tool-row">
                        <button
                          type="button"
                          className="eb-drawer-mini-btn"
                          onClick={() => clearBrowserHistory()}
                        >
                          清空历史
                        </button>
                      </div>
                    </div>
                  )}

                  {library.history.length === 0 ? (
                    <div className="eb-drawer-empty">暂无浏览历史</div>
                  ) : filteredHistory.length === 0 ? (
                    <div className="eb-drawer-empty">未找到匹配的历史记录</div>
                  ) : (
                    <div className="eb-group-block">
                      {filteredHistory.map((entry) => (
                        <div
                          key={entry.url}
                          className="eb-group-row eb-lib-row"
                          title={`${entry.title}\n${entry.url}\n点击打开 · ⌘ 点击新页签`}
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
                              {entry.lastVisitAt > 0 ? ` · ${formatHistoryTime(entry.lastVisitAt)}` : ""}
                              {entry.source === "chrome" ? " · Chrome" : ""}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="eb-group-row-close"
                            title="移除此历史记录"
                            aria-label={`移除历史 ${entry.title}`}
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
                  <div className="eb-drawer-empty">当前页签暂无操作记录</div>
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
                    <span>浏览器设置…</span>
                  </button>
                </div>
              )}
            </aside>
          </div>
      </div>
    </div>
  );
}
