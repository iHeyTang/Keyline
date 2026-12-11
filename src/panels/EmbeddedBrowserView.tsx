import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import type {
  BrowserTabSnapshot,
  BrowserTakeoverReason,
  BrowserWorkspaceSnapshot,
} from "../../packages/agent/protocol.ts";
import {
  claimBrowserViewport,
  releaseBrowserViewport,
  syncBrowserViewport,
} from "../shared/browser-viewport";
import { useDeskHeaderSlot } from "./DeskHeader";
import "./embedded-browser.css";

const TAKEOVER_REASON_TEXT: Record<BrowserTakeoverReason, string> = {
  login: "登录",
  captcha: "验证码",
  payment: "支付确认",
  confirm_submit: "提交确认",
  manual_step: "手动操作",
};

const QUICK_SITES = [
  { label: "GitHub", url: "https://github.com" },
  { label: "Google", url: "https://www.google.com" },
  { label: "飞书", url: "https://www.feishu.cn" },
  { label: "Bing", url: "https://www.bing.com" },
];

export interface EmbeddedBrowserScopeFilter {
  taskId?: string;
  agentId?: string;
  channelId?: string;
}

export interface EmbeddedBrowserViewProps {
  mode: "main" | "split";
  snapshot: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  /** Optional scope context used in split mode to highlight/filter relevant task or partner tabs. */
  scopeFilter?: EmbeddedBrowserScopeFilter;
  /** True when an overlapping modal or popover should temporarily hide the native WKWebView surface. */
  occluded?: boolean;
  /** Jump from split pane into full-width main browser view on a specific tab. */
  onExpandFull?: (tabId?: string) => void;
  /** Preferred tab ID to select when switching into this view. */
  preferredTabId?: string | null;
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

function isBlankUrl(url?: string): boolean {
  const trimmed = (url ?? "").trim();
  return !trimmed || trimmed === "about:blank";
}

function displayTabTitle(tab: BrowserTabSnapshot): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (isBlankUrl(tab.url)) return "新标签页";
  try {
    return new URL(tab.url).hostname.replace(/^www\./, "") || tab.url;
  } catch {
    return tab.url;
  }
}

function displayHost(url?: string): string {
  if (isBlankUrl(url)) return "";
  try {
    return new URL(url!).hostname.replace(/^www\./, "");
  } catch {
    return url ?? "";
  }
}

function tabOwnerTooltip(tab: BrowserTabSnapshot): string {
  const title = displayTabTitle(tab);
  const host = displayHost(tab.url);
  if (tab.owner.kind === "user") {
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

function tabMatchesScope(tab: BrowserTabSnapshot, filter?: EmbeddedBrowserScopeFilter): boolean {
  if (!filter) return true;
  if (tab.owner.kind === "user") return false;
  if (filter.taskId) {
    if (tab.owner.rootTaskId === filter.taskId || tab.owner.taskId === filter.taskId || tab.owner.scopeKey === filter.taskId) {
      return true;
    }
  }
  if (filter.channelId && tab.owner.channelId === filter.channelId) {
    return true;
  }
  if (filter.agentId && tab.owner.agentId === filter.agentId) {
    return true;
  }
  return false;
}

function hasVisibleModalOverlay(): boolean {
  const nodes = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i] as HTMLElement;
    if (el.offsetParent !== null || getComputedStyle(el).position === "fixed") {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) return true;
    }
  }
  return false;
}

export function EmbeddedBrowserView({
  mode,
  snapshot: externalSnapshot,
  onSnapshotChange,
  scopeFilter,
  occluded = false,
  onExpandFull,
  preferredTabId,
}: EmbeddedBrowserViewProps) {
  const headerSlot = useDeskHeaderSlot();
  const ownerTokenRef = useRef<symbol>(Symbol("embedded-browser-viewport"));
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const addressFocusedRef = useRef(false);

  const [localSnapshot, setLocalSnapshot] = useState<BrowserWorkspaceSnapshot | null>(externalSnapshot);
  const [splitFilterActive, setSplitFilterActive] = useState(true);
  const [urlDraft, setUrlDraft] = useState("");
  const [startUrlDraft, setStartUrlDraft] = useState("");
  const [drawerTab, setDrawerTab] = useState<"groups" | "history" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [domModalOpen, setDomModalOpen] = useState(false);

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

  // Watch DOM for any modal/dialog overlays so native WKWebView automatically steps behind them
  useEffect(() => {
    const check = () => setDomModalOpen(hasVisibleModalOverlay());
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "open", "aria-hidden"] });
    return () => observer.disconnect();
  }, []);

  const allTabs = useMemo(() => localSnapshot?.tabs ?? [], [localSnapshot?.tabs]);

  const scopedTabs = useMemo(() => {
    if (mode !== "split" || !scopeFilter) return allTabs;
    return allTabs.filter((tab) => tabMatchesScope(tab, scopeFilter));
  }, [mode, scopeFilter, allTabs]);

  const visibleTabs = useMemo(() => {
    if (mode !== "split" || !scopeFilter) return allTabs;
    if (splitFilterActive && scopedTabs.length > 0) return scopedTabs;
    return allTabs;
  }, [mode, scopeFilter, splitFilterActive, scopedTabs, allTabs]);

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
    if (!activeTab || isBlankUrl(activeTab.url)) {
      setUrlDraft("");
    } else {
      setUrlDraft(activeTab.url);
    }
  }, [activeTab?.tabId, activeTab?.url]);

  // Native WKWebView viewport geometry sync
  const shouldShowNativeWebView = Boolean(
    activeTab
    && !isBlankUrl(activeTab.url)
    && !occluded
    && !domModalOpen,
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
    const rafId = requestAnimationFrame(() => pushBounds(false));

    const ro = new ResizeObserver(() => pushBounds(false));
    if (viewportRef.current) {
      ro.observe(viewportRef.current);
    }
    const onWindowResize = () => pushBounds(false);
    window.addEventListener("resize", onWindowResize);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener("resize", onWindowResize);
    };
  }, [shouldShowNativeWebView, activeTab?.tabId, drawerTab, mode]);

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

  const handleNewTab = useCallback(async (url = "") => {
    await runRpc("browser_tab_create", { url, newTab: true, activate: true });
    if (!url) {
      setTimeout(() => {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      }, 30);
    }
  }, [runRpc]);

  const handleActivateTab = useCallback(async (tabId: string) => {
    if (tabId === activeTab?.tabId && tabId === localSnapshot?.activeTabId) return;
    await runRpc("browser_tab_activate", { tabId });
  }, [activeTab?.tabId, localSnapshot?.activeTabId, runRpc]);

  const handleCloseTab = useCallback(async (tabId: string) => {
    await runRpc("browser_tab_close", { tabId });
  }, [runRpc]);

  const handleNavigate = useCallback(async (action: "url" | "back" | "forward" | "reload" | "stop", url?: string) => {
    if (action === "url") {
      const trimmed = (url ?? "").trim();
      if (!trimmed) return;
      if (!activeTab) {
        await runRpc("browser_tab_create", { url: trimmed, newTab: true, activate: true });
        return;
      }
      await runRpc("browser_tab_navigate", { tabId: activeTab.tabId, action: "url", url: trimmed });
      return;
    }
    if (!activeTab) return;
    await runRpc("browser_tab_navigate", { tabId: activeTab.tabId, action });
  }, [activeTab, runRpc]);

  const handleAddressSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    addressInputRef.current?.blur();
    void handleNavigate("url", trimmed);
  };

  const handleStartSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = startUrlDraft.trim();
    if (!trimmed) return;
    setStartUrlDraft("");
    if (activeTab && isBlankUrl(activeTab.url)) {
      void handleNavigate("url", trimmed);
    } else {
      void handleNewTab(trimmed);
    }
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

  // Also handle ⌘T / ⌘L when focus is on the React host chrome in main mode
  useEffect(() => {
    if (mode !== "main") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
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
  }, [mode, activeTab, handleNewTab, handleCloseTab]);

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
            <svg className="eb-tab-globe" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <circle cx="8" cy="8" r="5.5" />
              <path d="M2.8 8h10.4M8 2.5c1.5 1.5 2.3 3.4 2.3 5.5S9.5 12 8 13.5C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.5Z" />
            </svg>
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

  const mainHeaderPortal = mode === "main" && headerSlot
    ? createPortal(
      <div className="eb-header-strip" data-tauri-drag-region>
        {tabStripContent}
        <div className="eb-drag-fill" data-tauri-drag-region aria-hidden="true" />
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
            data-active={drawerTab === "history" ? "true" : undefined}
            title="当前页签操作记录"
            aria-label="操作记录"
            onClick={() => setDrawerTab((prev) => (prev === "history" ? null : "history"))}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="8" cy="8" r="5.5" />
              <path d="M8 5v3.2l2.1 1.4" />
            </svg>
          </button>
        </div>
      </div>,
      headerSlot,
    )
    : null;

  const activeIsAgentRunning = Boolean(activeTab && activeTab.owner.kind === "agent" && activeTab.controlState === "agent");
  const activeNeedsStrip = Boolean(
    activeTab
    && (activeTab.controlState === "awaiting_human" || activeTab.controlState === "human"),
  );
  const activeActions = useMemo(
    () => [...(activeTab?.actions ?? [])].reverse(),
    [activeTab?.actions],
  );

  return (
    <div className="eb-shell" data-mode={mode}>
      {mainHeaderPortal}

      {/* Split mode renders a compact inline tab strip */}
      {mode === "split" && (
        <div className="eb-split-tabbar">
          {tabStripContent}
          {scopeFilter && scopedTabs.length > 0 && allTabs.length > scopedTabs.length && (
            <button
              type="button"
              className="eb-scope-toggle"
              title={splitFilterActive ? "当前仅显示本任务/伙伴页签，点击查看全部" : "当前显示全部页签，点击仅看本任务"}
              onClick={() => setSplitFilterActive((v) => !v)}
            >
              {splitFilterActive ? `当前 ${scopedTabs.length}` : `全部 ${allTabs.length}`}
            </button>
          )}
          {onExpandFull && (
            <button
              type="button"
              className="eb-icon-btn"
              title="在完整浏览器视图中打开"
              aria-label="在完整浏览器视图中打开"
              onClick={() => onExpandFull(activeTab?.tabId)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9.5 3h3.5v3.5M13 3l-4.5 4.5M6.5 13H3V9.5M3 13l4.5-4.5" />
              </svg>
            </button>
          )}
        </div>
      )}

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
            disabled={!activeTab || isBlankUrl(activeTab.url)}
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
            placeholder="输入网址或搜索内容，回车前往…"
            onFocus={(e) => {
              addressFocusedRef.current = true;
              e.currentTarget.select();
            }}
            onBlur={() => {
              addressFocusedRef.current = false;
              if (activeTab && !isBlankUrl(activeTab.url)) {
                setUrlDraft(activeTab.url);
              }
            }}
            onChange={(e) => setUrlDraft(e.target.value)}
          />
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

      {/* Main Live Stage: Native WKWebView Viewport + Optional Inline Side Drawer */}
      <div className="eb-stage">
        <div ref={viewportRef} className="eb-viewport">
          {(!activeTab || isBlankUrl(activeTab.url)) && (
            <div className="eb-start-page">
              <div className="eb-start-hero">
                <div className="eb-start-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M3.6 9h16.8M3.6 15h16.8M12 3c2.4 2.6 3.7 5.7 3.7 9s-1.3 6.4-3.7 9c-2.4-2.6-3.7-5.7-3.7-9s1.3-6.4 3.7-9Z" />
                  </svg>
                </div>
                <h2 className="eb-start-title">Keyline 内置浏览器</h2>
                <p className="eb-start-sub">
                  直接输入网址浏览，或查看不同任务与伙伴的隔离页签，共享登录态。
                </p>
              </div>

              <form className="eb-start-form" onSubmit={handleStartSubmit}>
                <input
                  type="text"
                  className="eb-start-input"
                  value={startUrlDraft}
                  placeholder="输入网址（如 github.com）或关键词搜索…"
                  onChange={(e) => setStartUrlDraft(e.target.value)}
                />
                <button type="submit" className="eb-start-go" disabled={!startUrlDraft.trim() || busy}>
                  前往
                </button>
              </form>

              <div className="eb-quick-sites">
                {QUICK_SITES.map((site) => (
                  <button
                    key={site.url}
                    type="button"
                    className="eb-quick-chip"
                    onClick={() => {
                      if (activeTab && isBlankUrl(activeTab.url)) {
                        void handleNavigate("url", site.url);
                      } else {
                        void handleNewTab(site.url);
                      }
                    }}
                  >
                    {site.label}
                  </button>
                ))}
              </div>

              {allTabs.filter((t) => !isBlankUrl(t.url)).length > 0 && (
                <div className="eb-start-active-tabs">
                  <span className="eb-start-section-label">已打开的页签</span>
                  {allTabs.filter((t) => !isBlankUrl(t.url)).slice(0, 5).map((tab) => (
                    <button
                      key={tab.tabId}
                      type="button"
                      className="eb-group-row"
                      onClick={() => { void handleActivateTab(tab.tabId); }}
                    >
                      <span
                        className="eb-group-accent"
                        data-color={tab.owner.kind === "agent" ? String(tab.owner.groupColorIndex ?? 0) : undefined}
                      />
                      <span className="eb-group-row-copy">
                        <span className="eb-group-row-title">{displayTabTitle(tab)}</span>
                        <span className="eb-group-row-meta">
                          {tab.owner.kind === "agent"
                            ? `${tab.owner.taskTitle || "对话"} · ${tab.owner.agentName || "伙伴"}`
                            : displayHost(tab.url)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {mode === "main" && drawerTab && (
          <aside className="eb-drawer" aria-label={drawerTab === "groups" ? "全部页签分组" : "操作记录"}>
            <div className="eb-drawer-head">
              <div className="eb-drawer-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  className="eb-drawer-tab"
                  data-active={drawerTab === "groups" ? "true" : undefined}
                  onClick={() => setDrawerTab("groups")}
                >
                  页签 ({allTabs.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  className="eb-drawer-tab"
                  data-active={drawerTab === "history" ? "true" : undefined}
                  onClick={() => setDrawerTab("history")}
                >
                  记录 ({activeActions.length})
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
              {drawerTab === "groups" ? (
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
                            <span className="eb-group-row-copy">
                              <span className="eb-group-row-title">{displayTabTitle(tab)}</span>
                              <span className="eb-group-row-meta">{displayHost(tab.url) || "新标签页"}</span>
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
                                {displayHost(tab.url) ? ` · ${displayHost(tab.url)}` : ""}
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
              ) : activeActions.length === 0 ? (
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
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
