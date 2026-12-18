import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
} from "react";
import type {
  IslandActionButton,
  IslandActionDescriptor,
  IslandExpandedTemplatePayload,
  IslandTone,
  IslandWidgetHeight,
  PluginIslandSnapshotResponse,
  PluginRuntimeEvent,
} from "../../packages/agent/plugins/types.ts";
import type {
  AgentProfile,
  ApprovalRequest,
  InboxItem,
  LiveRunSummary,
  MatterSummary,
  RunPhase,
  RuntimeProviderRecord,
  RuntimeQuotaSnapshot,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import { KeylineA2UIRenderer } from "../a2ui/KeylineA2UIRenderer";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { formatApprovalDisplayTitle } from "../shared/approval-presentation";
import { getLocale, subscribeLocale, tr as i18nTr, useI18n } from "../shared/i18n";
import { isActionableUrgentInboxItem } from "../shared/matter-disposition";
import { reconcileValue } from "../shared/structural-share";
import { getActiveThemeBridgePayload, subscribeThemeRuntime } from "../shared/theme-runtime";
import {
  resolveApprovalDisplayOptions,
  type DesktopPetDismissCriteria,
  type DesktopPetNotificationPayload,
} from "./desktop-pet-bubble";
import {
  ISLAND_BUILTIN_KEYS,
  adaptPluginIslandWidget,
  buildBuiltinIslandWidgets,
  convertPluginAlertToIslandAlert,
  convertSystemNotificationToIslandAlert,
  defaultDynamicIslandLayout,
  defaultDynamicIslandSettings,
  normalizeDynamicIslandLayout,
  reconcileIslandLayout,
  reorderIslandWidgets,
  resolveCompactPresentation,
  resolveIslandStageGeometry,
  summarizeRuntimeQuotaRings,
  toggleCompactWingPin,
  type DynamicIslandLayoutConfig,
  type DynamicIslandSettingsRecord,
  type IslandQuotaRingSummary,
  type IslandScreenMetrics,
  type IslandUnifiedAlert,
  type IslandWindowMode,
  type ReconciledIslandWidgetItem,
  type ResolvedCompactIndicator,
  type UnifiedIslandWidget,
} from "./dynamic-island-model";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";
import "./dynamic-island.css";

interface GlobalIslandBundle {
  agents: AgentProfile[];
  matters: MatterSummary[];
  inbox: InboxItem[];
  approvals: ApprovalRequest[];
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: { jobId: string; rootTaskId?: string; wakeOnComplete: boolean }[];
}

interface TrackedLiveRun {
  id: string;
  channelId: string;
  agentId?: string;
  phase: RunPhase;
  kind: "chat" | "task";
  backgroundTaskId?: string;
  activeToolLabel?: string;
  startedAt: number;
}

const DEFAULT_METRICS: IslandScreenMetrics = {
  hasNotch: false,
  notchWidth: 0,
  notchHeight: 24,
  menuBarHeight: 24,
  screenWidth: 1440,
  screenHeight: 900,
  scale: 2,
};

const PASSIVE_HOVER_SELECTOR =
  "button:not(:disabled), a[href], [role='button']:not([aria-disabled='true']), .di-approval-main";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function isActiveMatter(matter: MatterSummary): boolean {
  return (
    matter.matterPhase === "triaged"
    || matter.matterPhase === "planning"
    || matter.matterPhase === "running"
    || matter.matterPhase === "recovering"
    || matter.matterPhase === "finalizing"
  );
}

function formatElapsedCompact(startedAt: number, nowMs: number): string {
  const secs = Math.max(1, Math.floor((nowMs - startedAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

function IslandGlyph({ icon, size = 13 }: { icon?: string; size?: number }) {
  switch (icon) {
    case "git-branch":
    case "worktree":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="4.5" cy="3.5" r="1.7" />
          <circle cx="11.5" cy="5.5" r="1.7" />
          <circle cx="4.5" cy="12.5" r="1.7" />
          <path d="M4.5 5.2v5.6M11.5 7.2c0 2.1-1.6 3.1-4.2 3.3l-2.8.2" />
        </svg>
      );
    case "terminal":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m3 4.5 3.5 3.5L3 11.5M8 11.5h5" />
        </svg>
      );
    case "network":
    case "globe":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.8 8h10.4M8 2.6c1.5 1.4 2.3 3.3 2.3 5.4S9.5 12 8 13.4C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.6Z" />
        </svg>
      );
    case "gauge":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 11.5a5.8 5.8 0 1 1 10 0M8 8.5l2.6-2.4" />
          <circle cx="8" cy="9" r="1.1" fill="currentColor" stroke="none" />
        </svg>
      );
    case "users":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="6.2" cy="5.5" r="2.1" />
          <path d="M2.5 12.8a3.8 3.8 0 0 1 7.4 0M11 4.8a1.7 1.7 0 0 1 0 3.4M13.5 12.6a3 3 0 0 0-2.1-2.8" />
        </svg>
      );
    case "bolt":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 1.8 3.5 9h4.2l-.7 5.2L12.5 7H8.3L9 1.8Z" />
        </svg>
      );
    default:
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 9.4 6.1l3.9 1.4-3.9 1.4L8 12.8l-1.4-3.9-3.9-1.4 3.9-1.4L8 2.2Z" />
        </svg>
      );
  }
}

function MiniProgressRing({
  percent,
  tone,
  size = 14,
  strokeWidth = 2,
}: {
  percent: number;
  tone: IslandTone;
  size?: number;
  strokeWidth?: number;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, percent));
  const offset = circumference * (1 - clamped / 100);
  return (
    <svg className="di-mini-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle
        className="di-ring-track"
        cx={size / 2}
        cy={size / 2}
        r={radius}
        strokeWidth={strokeWidth}
      />
      <circle
        className="di-ring-arc"
        data-tone={tone}
        cx={size / 2}
        cy={size / 2}
        r={radius}
        strokeWidth={strokeWidth}
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

function CompactIndicatorPill({ indicator }: { indicator: ResolvedCompactIndicator }) {
  const tone = indicator.tone;
  if (indicator.kind === "ring" && indicator.percent !== undefined) {
    return (
      <span className="di-compact-chip" data-tone={tone} title={indicator.tooltip}>
        <MiniProgressRing percent={indicator.percent} tone={tone} size={13} strokeWidth={2} />
        <span className="di-compact-val">{indicator.value ?? `${indicator.percent}%`}</span>
      </span>
    );
  }
  if (indicator.kind === "progress" && indicator.percent !== undefined) {
    return (
      <span className="di-compact-chip" data-tone={tone} title={indicator.tooltip}>
        {indicator.label && <span className="di-compact-label">{indicator.label}</span>}
        <span className="di-compact-bar">
          <span className="di-compact-bar-fill" data-tone={tone} style={{ width: `${indicator.percent}%` }} />
        </span>
      </span>
    );
  }
  if (indicator.kind === "metric") {
    return (
      <span className="di-compact-chip" data-tone={tone} title={indicator.tooltip}>
        {indicator.icon && <IslandGlyph icon={indicator.icon} size={11.5} />}
        {indicator.label && <span className="di-compact-label">{indicator.label}</span>}
        {indicator.value && <span className="di-compact-val">{indicator.value}</span>}
      </span>
    );
  }
  if (indicator.kind === "ticker") {
    return (
      <span className="di-compact-chip di-compact-ticker" data-tone={tone} title={indicator.tooltip}>
        <span className="di-dot" data-tone={tone} data-pulse={indicator.pulse ? "true" : undefined} />
        <span className="di-compact-label">{indicator.value || indicator.label || indicator.title}</span>
      </span>
    );
  }
  return (
    <span className="di-compact-chip" data-tone={tone} title={indicator.tooltip}>
      <span className="di-dot" data-tone={tone} data-pulse={indicator.pulse ? "true" : undefined} />
      {(indicator.value || indicator.label) && (
        <span className="di-compact-val">{indicator.value || indicator.label}</span>
      )}
    </span>
  );
}

const IslandPluginWebviewFrame = memo(function IslandPluginWebviewFrame({
  pluginSlug,
  widgetId,
  title,
  heightTier,
  data,
  onExecuteAction,
}: {
  pluginSlug: string;
  widgetId: string;
  title: string;
  heightTier: IslandWidgetHeight;
  data?: Record<string, unknown>;
  onExecuteAction: (pluginSlug: string, widgetId: string, action: IslandActionDescriptor) => void;
}) {
  const { tr } = useI18n();
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const dataRef = useRef(data);
  dataRef.current = data;

  const postToFrame = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ __keylinePluginHost: 1, ...payload }, "*");
    } catch { /* ignore detached iframe */ }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setHtml(null);
    readyRef.current = false;
    void workspaceRpc<{ html: string; title: string; height: IslandWidgetHeight }>("plugin_island_widget_html", {
      pluginSlug,
      widgetId,
    })
      .then((res) => {
        if (!cancelled) setHtml(res.html);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [pluginSlug, widgetId]);

  useEffect(() => {
    const pushContext = () => {
      if (!readyRef.current) return;
      const themeBridge = getActiveThemeBridgePayload();
      postToFrame({
        type: "context_update",
        context: {
          surface: "dynamic-island",
          locale: getLocale(),
          appearance: "dark",
          themeId: themeBridge.themeId,
          themeCssVars: themeBridge.cssVars,
          data: dataRef.current ?? {},
        },
      });
    };
    pushContext();
    const unsubTheme = subscribeThemeRuntime(pushContext);
    const unsubLocale = subscribeLocale(pushContext);
    return () => {
      unsubTheme();
      unsubLocale();
    };
  }, [data, postToFrame]);

  useEffect(() => {
    const expectedPanelId = `island:${widgetId}`;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.__keylinePluginBridge !== 1) return;
      if (msg.pluginSlug !== pluginSlug || msg.panelId !== expectedPanelId) return;

      if (msg.type === "ready") {
        readyRef.current = true;
        const themeBridge = getActiveThemeBridgePayload();
        postToFrame({
          type: "context_update",
          context: {
            surface: "dynamic-island",
            locale: getLocale(),
            appearance: "dark",
            themeId: themeBridge.themeId,
            themeCssVars: themeBridge.cssVars,
            data: dataRef.current ?? {},
          },
        });
        return;
      }

      if (msg.type === "rpc_request" && typeof msg.id === "number" && typeof msg.method === "string") {
        const reqId = msg.id;
        void workspaceRpc("plugin_island_action", {
          pluginSlug,
          widgetId,
          rpcMethod: msg.method,
          params: msg.params && typeof msg.params === "object" ? msg.params : {},
        })
          .then((res) => postToFrame({ type: "rpc_response", id: reqId, result: res }))
          .catch((err) => postToFrame({
            type: "rpc_response",
            id: reqId,
            error: err instanceof Error ? err.message : String(err),
          }));
        return;
      }

      if (msg.type === "host_action") {
        if (msg.action === "copy_text" && typeof msg.text === "string") {
          onExecuteAction(pluginSlug, widgetId, { kind: "copy", text: msg.text });
        } else if (msg.action === "open_browser_url" && typeof msg.url === "string") {
          onExecuteAction(pluginSlug, widgetId, { kind: "open_url", url: msg.url });
        } else if (msg.action === "reveal_path" && typeof msg.path === "string") {
          onExecuteAction(pluginSlug, widgetId, { kind: "reveal_path", path: msg.path });
        } else if (msg.action === "open_panel" && typeof msg.targetPanelId === "string") {
          onExecuteAction(pluginSlug, widgetId, {
            kind: "open_panel",
            pluginSlug: typeof msg.targetSlug === "string" ? msg.targetSlug : pluginSlug,
            panelId: msg.targetPanelId,
          });
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onExecuteAction, pluginSlug, postToFrame, widgetId]);

  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void listen<PluginRuntimeEvent>("plugin-event", ({ payload }) => {
      if (!active || !payload || payload.pluginSlug !== pluginSlug) return;
      postToFrame({ type: "plugin_event", event: payload.event, payload: payload.payload });
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [pluginSlug, postToFrame]);

  if (error) {
    return <div className="di-webview-fallback">{tr("组件加载失败：{error}", "Widget error: {error}", { error })}</div>;
  }
  if (!html) {
    return <div className="di-webview-fallback">{tr("加载组件中…", "Loading widget…")}</div>;
  }
  return (
    <div className="di-webview-box" data-height={heightTier}>
      <SandboxedHtmlFrame
        iframeRef={iframeRef}
        mode="interactive"
        className="di-webview-iframe"
        html={html}
        title={title}
      />
    </div>
  );
});

export function DynamicIslandWindow() {
  const { tr } = useI18n();
  const [settings, setSettings] = useState<DynamicIslandSettingsRecord>(() => defaultDynamicIslandSettings());
  const [metrics, setMetrics] = useState<IslandScreenMetrics>(DEFAULT_METRICS);
  const [bundle, setBundle] = useState<GlobalIslandBundle | null>(null);
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [quotas, setQuotas] = useState<RuntimeQuotaSnapshot[]>([]);
  const [pluginSnap, setPluginSnap] = useState<PluginIslandSnapshotResponse>({ widgets: [], alerts: [], updatedAt: 0 });
  const [liveRunsMap, setLiveRunsMap] = useState<Record<string, TrackedLiveRun>>({});
  const [systemAlerts, setSystemAlerts] = useState<IslandUnifiedAlert[]>([]);
  const [dismissedPluginAlertIds, setDismissedPluginAlertIds] = useState<string[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState("");
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [expandedMeasuredHeight, setExpandedMeasuredHeight] = useState(280);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const visibleRef = useRef(true);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const hoveredRef = useRef(false);
  const hoverExpandTimerRef = useRef<number | null>(null);
  const hoverCollapseTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const bundleThrottleRef = useRef<number | null>(null);
  const bundleInFlightRef = useRef(false);
  const bundlePendingRef = useRef(false);
  const lastBundleFetchRef = useRef(0);
  const lastStageSigRef = useRef("");
  const lastHitRectSigRef = useRef("");
  const shellRef = useRef<HTMLDivElement | null>(null);
  const expandedBoxRef = useRef<HTMLDivElement | null>(null);
  const passivePointerRef = useRef<{ inside: boolean; x: number; y: number }>({ inside: false, x: -1, y: -1 });
  const passiveHoverElRef = useRef<HTMLElement | null>(null);
  const passiveHoverRafRef = useRef<number>(0);
  const lastPointerCursorRef = useRef<boolean>(false);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptsRef = useRef(0);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const syncPointerCursor = useCallback((interactive: boolean) => {
    if (lastPointerCursorRef.current === interactive) return;
    lastPointerCursorRef.current = interactive;
    if (isTauri()) {
      void invoke("dynamic_island_set_pointer_cursor", { interactive }).catch(() => {});
    }
  }, []);

  const setPassiveHoverElement = useCallback((next: HTMLElement | null) => {
    if (passiveHoverElRef.current === next) return;
    passiveHoverElRef.current?.removeAttribute("data-passive-hover");
    if (next) next.setAttribute("data-passive-hover", "true");
    passiveHoverElRef.current = next;
  }, []);

  const syncPassiveHover = useCallback(() => {
    const pt = passivePointerRef.current;
    if (!pt.inside || pt.x < 0 || pt.y < 0 || !visibleRef.current) {
      setPassiveHoverElement(null);
      syncPointerCursor(false);
      return;
    }
    const hit = document.elementFromPoint(pt.x, pt.y) as HTMLElement | null;
    const shell = shellRef.current;
    const interactive = hit?.closest<HTMLElement>(PASSIVE_HOVER_SELECTOR) ?? null;
    const scoped = interactive && shell && shell.contains(interactive) ? interactive : null;
    setPassiveHoverElement(scoped);
    syncPointerCursor(Boolean(scoped));
  }, [setPassiveHoverElement, syncPointerCursor]);

  const schedulePassiveHoverSync = useCallback(() => {
    if (passiveHoverRafRef.current !== 0) return;
    passiveHoverRafRef.current = window.requestAnimationFrame(() => {
      passiveHoverRafRef.current = 0;
      if (mountedRef.current) syncPassiveHover();
    });
  }, [syncPassiveHover]);

  const showToast = useCallback((text: string, durationMs = 2000) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setToast(text);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast((curr) => (curr === text ? "" : curr));
    }, durationMs);
  }, []);

  const clearHoverTimers = useCallback(() => {
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
    if (hoverCollapseTimerRef.current !== null) {
      window.clearTimeout(hoverCollapseTimerRef.current);
      hoverCollapseTimerRef.current = null;
    }
  }, []);

  const loadSettingsAndMetrics = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const [loadedSettings, loadedMetrics] = await Promise.all([
        invoke<DynamicIslandSettingsRecord>("dynamic_island_settings"),
        invoke<IslandScreenMetrics>("dynamic_island_metrics"),
      ]);
      if (!mountedRef.current) return;
      if (loadedSettings) {
        setSettings({
          ...defaultDynamicIslandSettings(),
          ...loadedSettings,
          layout: normalizeDynamicIslandLayout(loadedSettings.layout),
        });
      }
      if (loadedMetrics) setMetrics(loadedMetrics);
    } catch { /* ignore */ }
  }, []);

  const loadBundle = useCallback(async () => {
    if (bundleInFlightRef.current) {
      bundlePendingRef.current = true;
      return;
    }
    bundleInFlightRef.current = true;
    lastBundleFetchRef.current = Date.now();
    try {
      const next = await workspaceRpc<GlobalIslandBundle>("channel_workspace_bundle", {
        channelId: "default",
      });
      if (!mountedRef.current || !next) return;
      setBundle((prev) => (prev ? reconcileValue(prev, next) : next));
      if (Array.isArray(next.liveRuns)) {
        setLiveRunsMap((prev) => {
          const nextMap: Record<string, TrackedLiveRun> = {};
          for (const run of next.liveRuns!) {
            const existing = prev[run.id];
            nextMap[run.id] = {
              id: run.id,
              channelId: run.channelId,
              agentId: run.agentId,
              phase: run.phase,
              kind: run.kind,
              backgroundTaskId: run.backgroundTaskId,
              activeToolLabel: run.phase === "tool" ? existing?.activeToolLabel : undefined,
              startedAt: run.startedAt || existing?.startedAt || Date.now(),
            };
          }
          return nextMap;
        });
      }
      return true;
    } catch (err) {
      console.warn("[DynamicIsland] loadBundle failed:", err);
      return false;
    } finally {
      bundleInFlightRef.current = false;
      if (bundlePendingRef.current && mountedRef.current && visibleRef.current && !document.hidden) {
        bundlePendingRef.current = false;
        void loadBundle();
      } else {
        bundlePendingRef.current = false;
      }
    }
  }, []);

  const loadQuotas = useCallback(async (force = false) => {
    try {
      const [providerList, quotaList] = await Promise.all([
        workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list"),
        workspaceRpc<RuntimeQuotaSnapshot[]>("runtime_quota_status", { force }),
      ]);
      if (!mountedRef.current) return true;
      if (Array.isArray(providerList)) setProviders(providerList);
      if (Array.isArray(quotaList)) setQuotas(quotaList);
      return true;
    } catch (err) {
      console.warn("[DynamicIsland] loadQuotas failed:", err);
      return false;
    }
  }, []);

  const loadPluginSnapshot = useCallback(async (refreshPlugins = false) => {
    try {
      const snap = await workspaceRpc<PluginIslandSnapshotResponse>(
        refreshPlugins ? "plugin_island_refresh" : "plugin_island_snapshot",
        {},
      );
      if (!mountedRef.current || !snap) return true;
      setPluginSnap(snap);
      return true;
    } catch (err) {
      console.warn("[DynamicIsland] loadPluginSnapshot failed:", err);
      return false;
    }
  }, []);

  const hydrateAllWithRetry = useCallback((refreshPlugins = true) => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    void Promise.all([
      loadBundle(),
      loadQuotas(false),
      loadPluginSnapshot(refreshPlugins),
    ]).then(([okBundle, okQuotas, okPlugins]) => {
      if (!mountedRef.current) return;
      if (okBundle && okQuotas && okPlugins) {
        retryAttemptsRef.current = 0;
        return;
      }
      if (retryAttemptsRef.current < 5 && visibleRef.current) {
        retryAttemptsRef.current += 1;
        const delayMs = Math.min(8_000, 1_500 * retryAttemptsRef.current);
        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = null;
          if (mountedRef.current && visibleRef.current) {
            hydrateAllWithRetry(true);
          }
        }, delayMs);
      }
    });
  }, [loadBundle, loadPluginSnapshot, loadQuotas]);

  const scheduleBundleSync = useCallback((immediate = false, minIntervalMs = 450) => {
    if (!visibleRef.current || document.hidden) return;
    if (immediate) {
      if (bundleThrottleRef.current !== null) {
        window.clearTimeout(bundleThrottleRef.current);
        bundleThrottleRef.current = null;
      }
      void loadBundle();
      return;
    }
    const elapsed = Date.now() - lastBundleFetchRef.current;
    if (elapsed >= minIntervalMs && bundleThrottleRef.current === null) {
      void loadBundle();
      return;
    }
    if (bundleThrottleRef.current === null) {
      bundleThrottleRef.current = window.setTimeout(() => {
        bundleThrottleRef.current = null;
        if (visibleRef.current && !document.hidden) void loadBundle();
      }, Math.max(120, minIntervalMs - elapsed));
    }
  }, [loadBundle]);

  const handleAgentSnapshot = useCallback((snapshot: Snapshot) => {
    if (!snapshot || !Array.isArray(snapshot.runs)) return;
    const channelId = snapshot.channelId || "default";
    let changedImmediate = false;
    setLiveRunsMap((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const run of snapshot.runs) {
        if (run.status === "running") {
          const runningTool = run.tools?.find((t) => t.status === "running");
          const effectivePhase: RunPhase = runningTool || run.phase === "tool"
            ? "tool"
            : run.phase === "answer"
              ? "answer"
              : "thinking";
          const cur = next[run.id];
          if (!cur) changedImmediate = true;
          if (!cur || cur.phase !== effectivePhase || cur.activeToolLabel !== (runningTool?.label || runningTool?.name)) {
            next[run.id] = {
              id: run.id,
              channelId: run.channelId || channelId,
              agentId: run.agentId,
              phase: effectivePhase,
              kind: run.backgroundTaskId ? "task" : "chat",
              backgroundTaskId: run.backgroundTaskId,
              activeToolLabel: runningTool ? (runningTool.label || runningTool.name) : undefined,
              startedAt: cur?.startedAt ?? run.createdAt ?? Date.now(),
            };
            changed = true;
          }
        } else if (next[run.id]) {
          delete next[run.id];
          changed = true;
          changedImmediate = true;
        }
      }
      return changed ? next : prev;
    });
    scheduleBundleSync(changedImmediate, changedImmediate ? 250 : 2_000);
  }, [scheduleBundleSync]);

  const handleRefreshAll = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        loadBundle(),
        loadQuotas(true),
        loadPluginSnapshot(true),
      ]);
      if (mountedRef.current) {
        showToast(tr("额度与插件状态已刷新", "Quotas & widgets refreshed"), 1800);
      }
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [loadBundle, loadPluginSnapshot, loadQuotas, refreshing, showToast, tr]);

  const persistLayout = useCallback(async (nextLayout: DynamicIslandLayoutConfig, notice?: string) => {
    const normalized = normalizeDynamicIslandLayout(nextLayout);
    const nextSettings: DynamicIslandSettingsRecord = {
      ...settingsRef.current,
      layout: normalized,
    };
    setSettings(nextSettings);
    settingsRef.current = nextSettings;
    if (!isTauri()) return;
    try {
      const saved = await invoke<DynamicIslandSettingsRecord>("dynamic_island_save_settings", {
        settings: nextSettings,
      });
      if (mountedRef.current && saved) {
        setSettings({
          ...defaultDynamicIslandSettings(),
          ...saved,
          layout: normalizeDynamicIslandLayout(saved.layout),
        });
      }
      if (notice) showToast(notice, 1600);
    } catch { /* ignore */ }
  }, [showToast]);

  const handleHoverPresence = useCallback((inside: boolean) => {
    if (hoveredRef.current === inside) return;
    hoveredRef.current = inside;
    clearHoverTimers();
    if (inside) {
      if (!expandedRef.current && settingsRef.current.hoverToExpand) {
        hoverExpandTimerRef.current = window.setTimeout(() => {
          hoverExpandTimerRef.current = null;
          if (hoveredRef.current) setExpanded(true);
        }, settingsRef.current.hoverDelayMs);
      }
    } else if (expandedRef.current && !pinnedRef.current && !editModeRef.current) {
      hoverCollapseTimerRef.current = window.setTimeout(() => {
        hoverCollapseTimerRef.current = null;
        if (!hoveredRef.current && !pinnedRef.current && !editModeRef.current) {
          setExpanded(false);
        }
      }, 300);
    }
  }, [clearHoverTimers]);

  // Initial load + Tauri event subscriptions
  useEffect(() => {
    mountedRef.current = true;
    retryAttemptsRef.current = 0;
    void loadSettingsAndMetrics();
    hydrateAllWithRetry(true);

    const unlisteners: UnlistenFn[] = [];
    if (isTauri()) {
      void Promise.all([
        listen<DynamicIslandSettingsRecord>("dynamic-island-config", (event) => {
          if (!mountedRef.current || !event.payload) return;
          setSettings({
            ...defaultDynamicIslandSettings(),
            ...event.payload,
            layout: normalizeDynamicIslandLayout(event.payload.layout),
          });
          void invoke<IslandScreenMetrics>("dynamic_island_metrics")
            .then((m) => { if (mountedRef.current && m) setMetrics(m); })
            .catch(() => {});
        }),
        listen<{ visible: boolean }>("dynamic-island-state", (event) => {
          if (!mountedRef.current) return;
          const vis = Boolean(event.payload?.visible);
          visibleRef.current = vis;
          if (vis) {
            retryAttemptsRef.current = 0;
            void loadSettingsAndMetrics();
            hydrateAllWithRetry(true);
          } else {
            clearHoverTimers();
            hoveredRef.current = false;
            passivePointerRef.current = { inside: false, x: -1, y: -1 };
            setPassiveHoverElement(null);
            syncPointerCursor(false);
            setExpanded(false);
            setPinned(false);
            setEditMode(false);
          }
        }),
        listen<{ inside: boolean }>("dynamic-island-hover", (event) => {
          if (!mountedRef.current || !event.payload) return;
          const inside = Boolean(event.payload.inside);
          if (!inside) {
            passivePointerRef.current = { inside: false, x: -1, y: -1 };
            setPassiveHoverElement(null);
            syncPointerCursor(false);
          }
          handleHoverPresence(inside);
        }),
        listen<{ inside: boolean; x: number; y: number }>("dynamic-island-pointer", (event) => {
          if (!mountedRef.current || !event.payload) return;
          const inside = Boolean(event.payload.inside);
          if (!inside) {
            passivePointerRef.current = { inside: false, x: -1, y: -1 };
            setPassiveHoverElement(null);
            syncPointerCursor(false);
            return;
          }
          passivePointerRef.current = {
            inside: true,
            x: Number(event.payload.x),
            y: Number(event.payload.y),
          };
          schedulePassiveHoverSync();
        }),
        listen("dynamic-island-click-expand", () => {
          if (!mountedRef.current || expandedRef.current) return;
          clearHoverTimers();
          setExpanded(true);
          setPinned(true);
        }),
        listen("dynamic-island-outside-click", () => {
          if (!mountedRef.current) return;
          if (expandedRef.current) {
            clearHoverTimers();
            setEditMode(false);
            setExpanded(false);
            setPinned(false);
          }
        }),
        listen<DesktopPetNotificationPayload>("dynamic-island-notify", (event) => {
          if (!mountedRef.current || !event.payload) return;
          const converted = convertSystemNotificationToIslandAlert(event.payload);
          setSystemAlerts((prev) => [converted, ...prev.filter((a) => a.id !== converted.id)].slice(0, 8));
          scheduleBundleSync(true);
        }),
        listen<DesktopPetDismissCriteria>("dynamic-island-dismiss", (event) => {
          if (!mountedRef.current || !event.payload) return;
          const c = event.payload;
          setSystemAlerts((prev) => prev.filter((alert) => {
            if (c.approvalId && alert.approvalId === c.approvalId) return false;
            if (c.taskId && alert.target?.taskId === c.taskId) return false;
            if (c.channelId && alert.target?.channelId === c.channelId) return false;
            if (c.ids?.some((id) => alert.id === id || alert.id === `sys:${id}`)) return false;
            return true;
          }));
        }),
        listen<Snapshot>("agent-event", (event) => {
          if (mountedRef.current && event.payload) handleAgentSnapshot(event.payload);
        }),
        listen<PluginRuntimeEvent>("plugin-event", (event) => {
          if (!mountedRef.current || !event.payload) return;
          if (event.payload.event === "island.snapshot_changed" || event.payload.event.startsWith("island.")) {
            void loadPluginSnapshot(false);
          }
        }),
      ]).then((list) => {
        if (mountedRef.current) unlisteners.push(...list);
        else list.forEach((fn) => fn());
      });
    }

    const periodicRefresh = window.setInterval(() => {
      if (!visibleRef.current || document.hidden) return;
      void loadQuotas(false);
      if (expandedRef.current) {
        void loadBundle();
        void loadPluginSnapshot(false);
      }
    }, 30_000);

    return () => {
      mountedRef.current = false;
      clearHoverTimers();
      window.clearInterval(periodicRefresh);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (bundleThrottleRef.current !== null) window.clearTimeout(bundleThrottleRef.current);
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      if (passiveHoverRafRef.current !== 0) {
        window.cancelAnimationFrame(passiveHoverRafRef.current);
        passiveHoverRafRef.current = 0;
      }
      setPassiveHoverElement(null);
      syncPointerCursor(false);
      unlisteners.forEach((fn) => fn());
    };
  }, [clearHoverTimers, handleAgentSnapshot, handleHoverPresence, hydrateAllWithRetry, loadBundle, loadPluginSnapshot, loadQuotas, loadSettingsAndMetrics, scheduleBundleSync, schedulePassiveHoverSync, setPassiveHoverElement, syncPointerCursor]);

  // Defer background refresh until AFTER the 360ms spring animation settles so zero frame drops occur!
  useEffect(() => {
    schedulePassiveHoverSync();
    if (!expanded) return;
    const hoverSettleTimer = window.setTimeout(() => {
      if (mountedRef.current) schedulePassiveHoverSync();
    }, 380);
    const timer = window.setTimeout(() => {
      if (!mountedRef.current || !expandedRef.current) return;
      void loadBundle();
      void loadQuotas(false);
      void loadPluginSnapshot(true);
    }, 420);
    return () => {
      window.clearTimeout(hoverSettleTimer);
      window.clearTimeout(timer);
    };
  }, [editMode, expanded, loadBundle, loadPluginSnapshot, loadQuotas, schedulePassiveHoverSync]);

  // Auto-prune expired system alerts
  useEffect(() => {
    if (systemAlerts.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setSystemAlerts((prev) => prev.filter((a) => a.createdAt + a.durationMs > now));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [systemAlerts.length]);

  // Tick elapsed timer while expanded with live activity
  const liveRuns = useMemo(() => Object.values(liveRunsMap).sort((a, b) => a.startedAt - b.startedAt), [liveRunsMap]);
  const activeMatters = useMemo(() => (bundle?.matters ?? []).filter(isActiveMatter), [bundle?.matters]);
  const pendingApprovals = bundle?.approvals ?? [];
  const urgentInbox = useMemo(
    () => (bundle?.inbox ?? []).filter((i) => i.status === "pending" && isActionableUrgentInboxItem(i)),
    [bundle?.inbox],
  );
  const activeDirectAsyncCount = useMemo(
    () => (bundle?.activeAsyncCommands ?? []).filter((c) => !c.rootTaskId && c.wakeOnComplete).length,
    [bundle?.activeAsyncCommands],
  );
  const totalLiveProgress = liveRuns.filter((r) => r.kind === "chat").length + activeMatters.length + activeDirectAsyncCount;
  const urgentCount = Math.max(pendingApprovals.length, urgentInbox.length);

  useEffect(() => {
    if (!expanded || (liveRuns.length === 0 && activeMatters.length === 0)) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeMatters.length, expanded, liveRuns.length]);

  // Escape & window blur handling
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (editModeRef.current) {
        e.preventDefault();
        setEditMode(false);
      } else if (expandedRef.current) {
        e.preventDefault();
        setExpanded(false);
        setPinned(false);
      }
    };
    const onBlur = () => {
      if (expandedRef.current && !editModeRef.current && !hoveredRef.current) {
        setExpanded(false);
        setPinned(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const agentsById = useMemo(
    () => new Map((bundle?.agents ?? []).map((a) => [a.id, a])),
    [bundle?.agents],
  );

  const quotaRings = useMemo(
    () => summarizeRuntimeQuotaRings(providers, quotas, 6),
    [providers, quotas],
  );

  const allWidgets = useMemo<UnifiedIslandWidget[]>(() => {
    const builtins = buildBuiltinIslandWidgets({
      liveProgressCount: totalLiveProgress,
      urgentCount,
      topQuotaRing: quotaRings[0],
    });
    const pluginWidgets = (pluginSnap.widgets ?? []).map(adaptPluginIslandWidget);
    return [...builtins, ...pluginWidgets];
  }, [pluginSnap.widgets, quotaRings, totalLiveProgress, urgentCount]);

  const reconciled = useMemo(
    () => reconcileIslandLayout(settings.layout, allWidgets, editMode),
    [allWidgets, editMode, settings.layout],
  );

  const activeAlerts = useMemo<IslandUnifiedAlert[]>(() => {
    const now = Date.now();
    const dismissedSet = new Set(dismissedPluginAlertIds);
    const pluginAlerts = (pluginSnap.alerts ?? [])
      .filter((a) => !dismissedSet.has(`plg:${a.id}`) && a.createdAt + (a.durationMs ?? 8_000) > now)
      .map(convertPluginAlertToIslandAlert);
    const validSysAlerts = systemAlerts.filter((a) => a.createdAt + a.durationMs > now);
    return [...validSysAlerts, ...pluginAlerts];
  }, [dismissedPluginAlertIds, pluginSnap.alerts, systemAlerts]);

  const compactPresentation = useMemo(
    () => resolveCompactPresentation(reconciled.config, allWidgets, activeAlerts),
    [activeAlerts, allWidgets, reconciled.config],
  );

  const windowMode: IslandWindowMode = expanded
    ? "expanded"
    : (settings.alertsEnabled && compactPresentation.peekAlert ? "peek" : "collapsed");

  const stageGeom = useMemo(
    () => resolveIslandStageGeometry({
      mode: windowMode,
      metrics,
      expandedWidth: settings.expandedWidth,
      expandedContentHeight: expandedMeasuredHeight,
      leftIndicatorCount: compactPresentation.left.length,
      rightIndicatorCount: compactPresentation.right.length,
    }),
    [
      compactPresentation.left.length,
      compactPresentation.right.length,
      expandedMeasuredHeight,
      metrics,
      settings.expandedWidth,
      windowMode,
    ],
  );

  // Measure expanded content height continuously on the fixed-width inner container (already known BEFORE frame 1!)
  useEffect(() => {
    const node = expandedBoxRef.current;
    if (!node) return;
    const updateHeight = () => {
      const target = Math.ceil(node.scrollHeight);
      if (target >= 120) {
        setExpandedMeasuredHeight((prev) => (Math.abs(prev - target) > 2 ? target : prev));
      }
    };
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(node);
    return () => observer.disconnect();
  }, [editMode, reconciled.items.length, pendingApprovals.length, liveRuns.length, activeMatters.length, settings.expandedWidth]);

  // Fixed transparent stage window: ONLY resizes when stage dimensions or display preference change (NEVER on expand/collapse!)
  useEffect(() => {
    if (!isTauri()) return;
    const sig = `${stageGeom.stageWidth}:${stageGeom.stageHeight}:${settings.followCursorDisplay ? 1 : 0}`;
    if (sig === lastStageSigRef.current) return;
    lastStageSigRef.current = sig;
    void invoke<IslandScreenMetrics>("dynamic_island_resize", {
      width: stageGeom.stageWidth,
      height: stageGeom.stageHeight,
      topOffset: 0,
    })
      .then((nextMetrics) => {
        if (mountedRef.current && nextMetrics) {
          setMetrics((prev) => (
            prev.hasNotch === nextMetrics.hasNotch
            && Math.abs(prev.notchWidth - nextMetrics.notchWidth) < 1
            && Math.abs(prev.notchHeight - nextMetrics.notchHeight) < 1
            && Math.abs(prev.menuBarHeight - nextMetrics.menuBarHeight) < 1
            && Math.abs(prev.screenWidth - nextMetrics.screenWidth) < 1
              ? prev
              : nextMetrics
          ));
        }
      })
      .catch(() => {});
  }, [settings.followCursorDisplay, stageGeom.stageHeight, stageGeom.stageWidth]);

  // Zero-cost native mouse hit-rect sync: keeps transparent surroundings 100% click-through at all times
  useEffect(() => {
    if (!isTauri()) return;
    const { x, y, width, height } = stageGeom.hitRect;
    const sig = `${Math.round(x)}:${Math.round(y)}:${Math.round(width)}:${Math.round(height)}:${expanded ? 1 : 0}`;
    if (sig === lastHitRectSigRef.current) return;
    lastHitRectSigRef.current = sig;
    void invoke("dynamic_island_set_hit_rect", {
      x,
      y,
      width,
      height,
      expanded,
    }).catch(() => {});
  }, [expanded, stageGeom.hitRect]);

  const dismissAlert = useCallback((alert: IslandUnifiedAlert) => {
    if (alert.source === "system") {
      setSystemAlerts((prev) => prev.filter((a) => a.id !== alert.id));
    } else {
      setDismissedPluginAlertIds((prev) => [...prev.slice(-40), alert.id]);
    }
  }, []);

  const openWorkspaceTarget = useCallback((target?: Record<string, unknown>) => {
    if (!isTauri()) return;
    void invoke("agent_workspace_open", { target: target ?? null }).catch(() => {});
    setExpanded(false);
    setPinned(false);
  }, []);

  const openQuickDispatch = useCallback(() => {
    if (!isTauri()) return;
    void invoke("dynamic_island_open_launcher").catch(() => {});
    setExpanded(false);
    setPinned(false);
  }, []);

  const handleResolveApproval = useCallback(async (approval: ApprovalRequest, optionId: string) => {
    setResolvingApprovalId(approval.id);
    try {
      await workspaceRpc("approval_resolve", { approvalId: approval.id, optionId });
      setSystemAlerts((prev) => prev.filter((a) => a.approvalId !== approval.id));
      if (isTauri()) {
        void invoke("desktop_pet_dismiss_bubbles", { criteria: { approvalId: approval.id } }).catch(() => {});
      }
      showToast(tr("审批已提交", "Decision submitted"), 1600);
      scheduleBundleSync(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : tr("提交审批失败", "Approval failed"), 2400);
    } finally {
      if (mountedRef.current) setResolvingApprovalId(null);
    }
  }, [scheduleBundleSync, showToast, tr]);

  const executePluginAction = useCallback(async (
    pluginSlug: string,
    widgetId: string,
    action: IslandActionDescriptor,
  ) => {
    if (action.kind === "open_workspace") {
      openWorkspaceTarget(action.target);
      return;
    }
    if (action.kind === "open_panel") {
      openWorkspaceTarget({
        section: "tasks",
        pluginSlug: action.pluginSlug || pluginSlug,
        panelId: action.panelId,
        ...(action.payload ? { payload: action.payload } : {}),
      });
      return;
    }
    if (action.kind === "open_url") {
      if (isTauri()) void invoke("agent_open_link", { url: action.url }).catch(() => {});
      else window.open(action.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (action.kind === "copy") {
      await copyTextToClipboard(action.text);
      showToast(tr("已复制到剪贴板", "Copied to clipboard"), 1500);
      return;
    }
    if (action.kind === "reveal_path") {
      if (isTauri()) {
        void invoke("agent_open_org_dir", { path: action.path }).catch(() => {});
      }
      return;
    }
    if (action.kind === "rpc") {
      try {
        const res = await workspaceRpc<{ result: unknown; snapshot: PluginIslandSnapshotResponse }>("plugin_island_action", {
          pluginSlug,
          widgetId,
          rpcMethod: action.method,
          params: action.params ?? {},
        });
        if (mountedRef.current && res?.snapshot) {
          setPluginSnap(res.snapshot);
        }
        showToast(tr("已执行插件操作", "Action executed"), 1400);
      } catch (err) {
        showToast(err instanceof Error ? err.message : tr("操作失败", "Action failed"), 2200);
      }
    }
  }, [openWorkspaceTarget, showToast, tr]);

  // Layout editor handlers
  const handleMoveWidget = useCallback((fromKey: string, toKey: string) => {
    const nextOrder = reorderIslandWidgets(reconciled.config.order, fromKey, toKey);
    void persistLayout({ ...reconciled.config, order: nextOrder });
  }, [persistLayout, reconciled.config]);

  const handleStepWidget = useCallback((key: string, delta: -1 | 1) => {
    const idx = reconciled.config.order.indexOf(key);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= reconciled.config.order.length) return;
    const nextOrder = [...reconciled.config.order];
    const [item] = nextOrder.splice(idx, 1);
    nextOrder.splice(targetIdx, 0, item!);
    void persistLayout({ ...reconciled.config, order: nextOrder });
  }, [persistLayout, reconciled.config]);

  const handleToggleSpan = useCallback((item: ReconciledIslandWidgetItem) => {
    if (item.widget.supportedSpans.length < 2) return;
    const nextSpan = item.span === "full" ? "half" : "full";
    void persistLayout({
      ...reconciled.config,
      spans: { ...reconciled.config.spans, [item.widget.key]: nextSpan },
    });
  }, [persistLayout, reconciled.config]);

  const handleToggleHidden = useCallback((key: string) => {
    const set = new Set(reconciled.config.hidden);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    void persistLayout({ ...reconciled.config, hidden: [...set] });
  }, [persistLayout, reconciled.config]);

  const handleToggleOnlyWhenActive = useCallback((key: string) => {
    const set = new Set(reconciled.config.onlyWhenActive);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    void persistLayout({ ...reconciled.config, onlyWhenActive: [...set] });
  }, [persistLayout, reconciled.config]);

  const handleToggleWingPin = useCallback((key: string, side: "left" | "right") => {
    const currently = reconciled.config.compactLeft.includes(key)
      ? "left"
      : reconciled.config.compactRight.includes(key)
        ? "right"
        : null;
    const nextCfg = toggleCompactWingPin(reconciled.config, key, currently === side ? null : side);
    void persistLayout(nextCfg);
  }, [persistLayout, reconciled.config]);

  const handleResetLayout = useCallback(() => {
    void persistLayout(defaultDynamicIslandLayout(), tr("已重置默认布局", "Layout reset to default"));
  }, [persistLayout, tr]);

  const handleMouseEnterShell = () => {
    handleHoverPresence(true);
  };

  const handleMouseLeaveShell = () => {
    handleHoverPresence(false);
  };

  const renderQuotaRingsCard = (span: "half" | "full") => {
    if (quotaRings.length === 0) {
      return (
        <div className="di-empty-strip">
          <span>{tr("尚未配置执行引擎，点击前往设置接入", "No AI runtimes configured yet")}</span>
          <button
            type="button"
            className="di-mini-btn"
            onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "runtimes" })}
          >
            {tr("引擎设置", "Runtimes")}
          </button>
        </div>
      );
    }
    const visibleRings = span === "half" ? quotaRings.slice(0, 3) : quotaRings;
    return (
      <div className="di-quota-grid" data-span={span}>
        {visibleRings.map((ring: IslandQuotaRingSummary) => {
          const size = 44;
          const stroke = 2.6;
          const r = (size - stroke) / 2;
          const circ = 2 * Math.PI * r;
          const pct = ring.percent ?? 100;
          const offset = ring.percent !== undefined ? circ * (1 - pct / 100) : 0;
          return (
            <button
              key={ring.providerId}
              type="button"
              className="di-quota-item"
              title={ring.detail}
              onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "runtimes" })}
            >
              <span className="di-quota-ring-wrap">
                <svg className="di-quota-svg" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
                  <circle className="di-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} />
                  <circle
                    className="di-ring-arc"
                    data-tone={ring.percent !== undefined ? ring.tone : "neutral"}
                    cx={size / 2}
                    cy={size / 2}
                    r={r}
                    strokeWidth={stroke}
                    strokeDasharray={circ}
                    strokeDashoffset={offset}
                    transform={`rotate(-90 ${size / 2} ${size / 2})`}
                  />
                </svg>
                <span className="di-quota-icon">
                  <RuntimeEngineIcon provider={ring.provider} size={17} />
                </span>
              </span>
              <span className="di-quota-name">{ring.shortName}</span>
              <span className="di-quota-val" data-tone={ring.tone}>{ring.valueText}</span>
            </button>
          );
        })}
      </div>
    );
  };

  const renderPartnerActivityCard = () => {
    const hasActivity = pendingApprovals.length > 0 || liveRuns.length > 0 || activeMatters.length > 0;
    if (!hasActivity) {
      return (
        <div className="di-status-banner">
          {tr("所有伙伴待命中，悬停刘海随时查看额度与任务", "All partners standing by — hover the notch anytime for quotas & tasks")}
        </div>
      );
    }
    return (
      <div className="di-activity-stack">
        {pendingApprovals.slice(0, 2).map((approval) => {
          const opts = resolveApprovalDisplayOptions(approval);
          const busy = resolvingApprovalId === approval.id;
          return (
            <div key={approval.id} className="di-approval-row">
              <div className="di-approval-main" onClick={() => openWorkspaceTarget({ section: "inbox", approvalId: approval.id })}>
                <span className="di-dot" data-tone="warn" data-pulse="true" />
                <div className="di-approval-copy">
                  <div className="di-row-title">{formatApprovalDisplayTitle(approval)}</div>
                  {approval.summary && <div className="di-row-sub">{approval.summary}</div>}
                </div>
              </div>
              <div className="di-approval-actions">
                {opts.slice(0, 2).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={busy}
                    className="di-act-pill"
                    data-tone={opt.tone === "destructive" ? "danger" : opt.tone === "primary" ? "ok" : "neutral"}
                    onClick={() => void handleResolveApproval(approval, opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
        {liveRuns.slice(0, 2).map((run) => {
          const partner = run.agentId ? agentsById.get(run.agentId) : undefined;
          return (
            <button
              key={run.id}
              type="button"
              className="di-live-row"
              onClick={() => openWorkspaceTarget(run.backgroundTaskId ? { taskId: run.backgroundTaskId } : { section: "chat", channelId: run.channelId, agentId: run.agentId })}
            >
              <span className="di-dot" data-tone="accent" data-pulse="true" />
              <span className="di-row-title">{partner?.name ?? tr("Keyline 伙伴", "Partner")}</span>
              <span className="di-row-sub">
                {run.activeToolLabel || (run.phase === "answer" ? tr("回复中", "Replying") : tr("推进中", "Running"))}
              </span>
              <span className="di-row-meta">{formatElapsedCompact(run.startedAt, nowMs)}</span>
            </button>
          );
        })}
        {liveRuns.length === 0 && activeMatters.slice(0, 2).map((m) => (
          <button
            key={m.task.id}
            type="button"
            className="di-live-row"
            onClick={() => openWorkspaceTarget({ taskId: m.task.id })}
          >
            <span className="di-dot" data-tone="accent" data-pulse="true" />
            <span className="di-row-title">{m.task.title}</span>
            <span className="di-row-meta">{tr("推进中", "Active")}</span>
          </button>
        ))}
      </div>
    );
  };

  const renderQuickActionsCard = () => (
    <div className="di-quick-bar">
      <div className="di-quick-left">
        <button
          type="button"
          className="di-capsule-btn"
          onClick={() => openWorkspaceTarget({ section: "chat" })}
        >
          {tr("伙伴列表", "Partners")}
        </button>
        <button
          type="button"
          className="di-capsule-btn"
          disabled={refreshing}
          onClick={() => void handleRefreshAll()}
        >
          {refreshing ? tr("刷新中…", "Refreshing…") : tr("刷新额度", "Refresh")}
        </button>
      </div>
      <button
        type="button"
        className="di-capsule-btn di-capsule-accent"
        onClick={openQuickDispatch}
      >
        {tr("唤出闪派", "Quick Dispatch")}
      </button>
    </div>
  );

  const renderPluginTemplate = (
    pluginSlug: string,
    widgetId: string,
    payload: IslandExpandedTemplatePayload,
    footerActions?: IslandActionButton[],
  ) => {
    return (
      <div className="di-plugin-tpl">
        {payload.template === "ring-grid" && (
          <div className="di-plugin-rings">
            {payload.rings.map((ring) => (
              <button
                key={ring.id}
                type="button"
                className="di-quota-item"
                disabled={!ring.action}
                title={ring.detail}
                onClick={() => ring.action && void executePluginAction(pluginSlug, widgetId, ring.action)}
              >
                <span className="di-quota-ring-wrap">
                  <MiniProgressRing percent={ring.percent ?? 100} tone={ring.tone ?? "accent"} size={36} strokeWidth={2.5} />
                  <span className="di-quota-icon"><IslandGlyph icon={ring.icon} size={13} /></span>
                </span>
                <span className="di-quota-name">{ring.label}</span>
                <span className="di-quota-val" data-tone={ring.tone ?? "neutral"}>{ring.valueText}</span>
              </button>
            ))}
          </div>
        )}
        {payload.template === "metric-tiles" && (
          <div className="di-metric-tiles">
            {payload.tiles.map((tile) => (
              <button
                key={tile.id}
                type="button"
                className="di-metric-tile"
                data-tone={tile.tone ?? "neutral"}
                disabled={!tile.action}
                onClick={() => tile.action && void executePluginAction(pluginSlug, widgetId, tile.action)}
              >
                <span className="di-metric-label">{tile.label}</span>
                <span className="di-metric-value" data-tone={tile.tone ?? "neutral"}>{tile.value}</span>
                {tile.sublabel && <span className="di-metric-sub">{tile.sublabel}</span>}
              </button>
            ))}
          </div>
        )}
        {payload.template === "status-list" && (
          <div className="di-status-list">
            {payload.items.length === 0 ? (
              <div className="di-plugin-empty">{payload.emptyText || tr("暂无活跃项", "Nothing active")}</div>
            ) : (
              payload.items.slice(0, 4).map((item) => (
                <div key={item.id} className="di-status-item">
                  <span className="di-dot" data-tone={item.tone ?? "neutral"} />
                  <div className="di-status-copy">
                    <div className="di-row-title">{item.title}</div>
                    {item.subtitle && <div className="di-row-sub">{item.subtitle}</div>}
                  </div>
                  {item.badge && <span className="di-badge" data-tone={item.tone ?? "neutral"}>{item.badge}</span>}
                  {item.action && (
                    <button
                      type="button"
                      className="di-mini-btn"
                      onClick={() => void executePluginAction(pluginSlug, widgetId, item.action!)}
                    >
                      {item.actionLabel || tr("操作", "Run")}
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        )}
        {payload.template === "media-bar" && (
          <div className="di-media-bar">
            <div className="di-media-meta">
              <div className="di-row-title">{payload.title}</div>
              {payload.subtitle && <div className="di-row-sub">{payload.subtitle}</div>}
            </div>
            {payload.progress !== undefined && (
              <div className="di-media-track">
                <div className="di-media-fill" data-tone={payload.tone ?? "accent"} style={{ width: `${payload.progress}%` }} />
              </div>
            )}
            {payload.actions && payload.actions.length > 0 && (
              <div className="di-media-actions">
                {payload.actions.map((btn) => (
                  <button
                    key={btn.id}
                    type="button"
                    className="di-act-pill"
                    data-tone={btn.tone ?? "neutral"}
                    onClick={() => void executePluginAction(pluginSlug, widgetId, btn.action)}
                  >
                    {btn.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {footerActions && footerActions.length > 0 && (
          <div className="di-plugin-footer">
            {footerActions.map((btn) => (
              <button
                key={btn.id}
                type="button"
                className="di-mini-btn"
                data-tone={btn.tone ?? "neutral"}
                onClick={() => void executePluginAction(pluginSlug, widgetId, btn.action)}
              >
                {btn.label}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderWidgetBody = (item: ReconciledIslandWidgetItem) => {
    const w = item.widget;
    if (w.key === ISLAND_BUILTIN_KEYS.runtimeQuotas) return renderQuotaRingsCard(item.span);
    if (w.key === ISLAND_BUILTIN_KEYS.partnerActivity) return renderPartnerActivityCard();
    if (w.key === ISLAND_BUILTIN_KEYS.quickActions) return renderQuickActionsCard();

    if (w.source === "plugin" && w.pluginSlug) {
      if (w.expandedUi === "webview") {
        if (!expanded) {
          return <div className="di-webview-box" data-height={w.height} aria-hidden="true" />;
        }
        return (
          <IslandPluginWebviewFrame
            pluginSlug={w.pluginSlug}
            widgetId={w.widgetId}
            title={w.title}
            heightTier={w.height}
            data={w.expandedState?.ui === "webview" ? w.expandedState.data : undefined}
            onExecuteAction={executePluginAction}
          />
        );
      }
      if (w.expandedState?.ui === "a2ui") {
        return (
          <div className="di-a2ui-scope">
            <KeylineA2UIRenderer
              surface={w.expandedState.surface}
              inline
              onDataChange={() => {}}
              onUserAction={(action) => {
                void executePluginAction(w.pluginSlug!, w.widgetId, {
                  kind: "rpc",
                  method: "island.action",
                  params: { actionName: action.actionName, context: action.context },
                });
              }}
              onOpenLink={(href) => {
                void executePluginAction(w.pluginSlug!, w.widgetId, { kind: "open_url", url: href });
              }}
            />
          </div>
        );
      }
      if (w.expandedState?.ui === "template") {
        return renderPluginTemplate(
          w.pluginSlug,
          w.widgetId,
          w.expandedState.payload,
          w.expandedState.footerActions,
        );
      }
      return (
        <div className="di-plugin-empty">
          <span>{tr("等待插件「{name}」同步状态…", "Waiting for “{name}” state…", { name: w.title })}</span>
          <button
            type="button"
            className="di-mini-btn"
            onClick={() => void loadPluginSnapshot(true)}
          >
            {tr("刷新", "Refresh")}
          </button>
        </div>
      );
    }
    return null;
  };

  const visibleExpandedItems = reconciled.items.filter((item) => item.visibleInExpanded);
  const peekAlert = compactPresentation.peekAlert;
  const globalDotTone: IslandTone = urgentCount > 0 ? "warn" : totalLiveProgress > 0 ? "accent" : "ok";
  const notchSpacerPx = metrics.hasNotch ? Math.max(120, Math.round(metrics.notchWidth)) : 12;
  const expandedPanelWidth = Math.min(settings.expandedWidth, stageGeom.stageWidth - 112);

  const shellStyle = {
    width: `${stageGeom.shellWidth}px`,
    height: `${stageGeom.shellHeight}px`,
    "--di-notch-w": `${notchSpacerPx}px`,
    "--di-bar-h": `${stageGeom.barHeight}px`,
    "--di-expanded-w": `${expandedPanelWidth}px`,
    "--di-ear-r": windowMode === "expanded" ? "15px" : windowMode === "peek" ? "12px" : "10px",
  } as CSSProperties;

  const triggerExpandImmediately = () => {
    clearHoverTimers();
    setExpanded(true);
    setPinned(true);
  };

  return (
    <div
      className="di-root"
      data-mode={windowMode}
      data-has-notch={metrics.hasNotch ? "true" : "false"}
    >
      <div
        ref={shellRef}
        className="di-shell"
        data-mode={windowMode}
        data-tone={peekAlert?.tone ?? globalDotTone}
        data-editing={editMode ? "true" : undefined}
        style={shellStyle}
        onMouseEnter={handleMouseEnterShell}
        onMouseLeave={handleMouseLeaveShell}
      >
        {/* Smooth concave top-left & top-right ears seamlessly merging into top screen bezel */}
        <svg className="di-ear di-ear-left" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M0 0 H16 V16 A16 16 0 0 0 0 0 Z" />
        </svg>
        <svg className="di-ear di-ear-right" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M0 0 H16 A16 16 0 0 0 0 16 Z" />
        </svg>

        {/* Dedicated GPU-composited shadow layer (opacity 0 when collapsed -> zero shadow; unclipped in expanded) */}
        <div className="di-shadow-layer" aria-hidden="true" />

        <div className="di-shell-clip">
          {/* Layer 1: Collapsed status-bar pill */}
          <button
            type="button"
            className="di-layer-collapsed"
            aria-label={tr("展开 Keyline 灵动岛", "Expand Keyline Dynamic Island")}
            tabIndex={windowMode === "collapsed" ? 0 : -1}
            onMouseDown={(e) => {
              if (e.button !== 0 || windowMode !== "collapsed") return;
              e.preventDefault();
              triggerExpandImmediately();
            }}
            onClick={() => {
              if (!expandedRef.current) triggerExpandImmediately();
            }}
          >
            <span className="di-wing di-wing-left">
              {compactPresentation.left.map((ind) => (
                <CompactIndicatorPill key={ind.key} indicator={ind} />
              ))}
            </span>
            <span className="di-notch-gap" aria-hidden="true" />
            <span className="di-wing di-wing-right">
              {compactPresentation.right.map((ind) => (
                <CompactIndicatorPill key={ind.key} indicator={ind} />
              ))}
            </span>
          </button>

          {/* Layer 2: Peek Alert */}
          {peekAlert && (
            <div className="di-layer-peek" aria-hidden={windowMode !== "peek"}>
              {metrics.hasNotch && <div className="di-peek-notch-pad" aria-hidden="true" />}
              <div className="di-peek-row">
                <button
                  type="button"
                  className="di-peek-main"
                  onClick={() => {
                    if (peekAlert.source === "system") {
                      openWorkspaceTarget(peekAlert.target ?? (peekAlert.approvalId ? { section: "inbox", approvalId: peekAlert.approvalId } : { section: "inbox" }));
                      dismissAlert(peekAlert);
                    } else {
                      triggerExpandImmediately();
                    }
                  }}
                >
                  <span className="di-dot" data-tone={peekAlert.tone} data-pulse="true" />
                  <div className="di-peek-copy">
                    <div className="di-peek-title">
                      <span>{peekAlert.title}</span>
                      {compactPresentation.overflowAlertCount > 0 && (
                        <span className="di-overflow-pill">+{compactPresentation.overflowAlertCount}</span>
                      )}
                    </div>
                    {(peekAlert.subtitle || peekAlert.body) && (
                      <div className="di-peek-sub">{peekAlert.subtitle || peekAlert.body}</div>
                    )}
                  </div>
                </button>
                <div className="di-peek-actions">
                  {peekAlert.actions?.slice(0, 1).map((btn) => (
                    <button
                      key={btn.id}
                      type="button"
                      className="di-act-pill"
                      data-tone={btn.tone ?? "accent"}
                      onClick={() => {
                        if (peekAlert.pluginSlug && peekAlert.widgetId) {
                          void executePluginAction(peekAlert.pluginSlug, peekAlert.widgetId, btn.action);
                        }
                        dismissAlert(peekAlert);
                      }}
                    >
                      {btn.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="di-dismiss-btn"
                    aria-label={tr("关闭提醒", "Dismiss alert")}
                    onClick={() => dismissAlert(peekAlert)}
                  >
                    ×
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Layer 3: Fixed-width Expanded Panel (zero text/grid reflow during spring morph!) */}
          <div className="di-layer-expanded" aria-hidden={windowMode !== "expanded"}>
            <div ref={expandedBoxRef} className="di-expanded" data-has-notch={metrics.hasNotch ? "true" : "false"}>
              <header className="di-header">
                <div className="di-brand">
                  <span className="di-dot" data-tone={globalDotTone} data-pulse={totalLiveProgress > 0 || urgentCount > 0 ? "true" : undefined} />
                  <span className="di-brand-name">Keyline</span>
                </div>
                {metrics.hasNotch && <span className="di-header-notch-spacer" aria-hidden="true" />}
                <div className="di-header-actions">
                  <button
                    type="button"
                    className="di-hdr-btn"
                    onClick={() => openWorkspaceTarget()}
                  >
                    {tr("工作台", "Workspace")}
                  </button>
                  <button
                    type="button"
                    className="di-hdr-btn"
                    data-active={editMode ? "true" : undefined}
                    onClick={() => {
                      setEditMode((v) => !v);
                      setPinned(true);
                    }}
                  >
                    {editMode ? tr("完成", "Done") : tr("布局", "Layout")}
                  </button>
                  <button
                    type="button"
                    className="di-hdr-btn di-hdr-icon-btn"
                    aria-label={tr("灵动岛设置", "Dynamic Island Settings")}
                    title={tr("灵动岛设置", "Dynamic Island Settings")}
                    onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "dynamic-island" })}
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="2.2" />
                      <path d="M8 2.2v1.4m0 8.8v1.4M2.2 8h1.4m8.8 0h1.4M3.9 3.9l1 1m6.2 6.2 1 1M12.1 3.9l-1 1m-6.2 6.2-1 1" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="di-hdr-btn"
                    onClick={() => {
                      clearHoverTimers();
                      setEditMode(false);
                      setExpanded(false);
                      setPinned(false);
                    }}
                  >
                    {tr("收起", "Close")}
                  </button>
                </div>
              </header>

              {toast && <div className="di-toast-bar" role="status">{toast}</div>}

              {editMode && (
                <div className="di-edit-banner">
                  <span>{tr("拖动卡片可调换位置，支持切半宽/全宽、隐藏及固定到收起态左右翼", "Drag cards to reorder, toggle width/visibility, or pin to compact wings")}</span>
                  <div className="di-edit-banner-actions">
                    <button
                      type="button"
                      className="di-mini-btn"
                      onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "dynamic-island" })}
                    >
                      {tr("完整设置", "Settings")}
                    </button>
                    <button type="button" className="di-mini-btn" onClick={handleResetLayout}>
                      {tr("重置默认", "Reset")}
                    </button>
                  </div>
                </div>
              )}

              <div className="di-grid">
                {visibleExpandedItems.map((item, idx) => {
                  const w = item.widget;
                  const isBareBuiltin = !editMode && (
                    w.key === ISLAND_BUILTIN_KEYS.runtimeQuotas
                    || w.key === ISLAND_BUILTIN_KEYS.partnerActivity
                    || w.key === ISLAND_BUILTIN_KEYS.quickActions
                  );
                  const onDragStart = (e: DragEvent<HTMLDivElement>) => {
                    if (!editMode) return;
                    setDragKey(w.key);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", w.key);
                  };
                  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
                    if (!editMode || !dragKey || dragKey === w.key) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dragOverKey !== w.key) setDragOverKey(w.key);
                  };
                  const onDrop = (e: DragEvent<HTMLDivElement>) => {
                    if (!editMode) return;
                    e.preventDefault();
                    const sourceKey = dragKey || e.dataTransfer.getData("text/plain");
                    if (sourceKey && sourceKey !== w.key) {
                      handleMoveWidget(sourceKey, w.key);
                    }
                    setDragKey(null);
                    setDragOverKey(null);
                  };
                  const onDragEnd = () => {
                    setDragKey(null);
                    setDragOverKey(null);
                  };

                  return (
                    <div
                      key={w.key}
                      className="di-widget-card"
                      data-span={item.span}
                      data-bare={isBareBuiltin ? "true" : undefined}
                      data-hidden={item.hidden ? "true" : undefined}
                      data-inactive={item.onlyWhenActive && !w.active ? "true" : undefined}
                      data-dragging={dragKey === w.key ? "true" : undefined}
                      data-drag-over={dragOverKey === w.key ? "true" : undefined}
                      draggable={editMode}
                      onDragStart={onDragStart}
                      onDragOver={onDragOver}
                      onDrop={onDrop}
                      onDragEnd={onDragEnd}
                    >
                      {(editMode || w.source === "plugin") && (
                        <div className="di-widget-head">
                          <div className="di-widget-title-wrap">
                            {editMode && <span className="di-drag-handle" aria-hidden="true">⋮⋮</span>}
                            {w.pluginIconDataUrl ? (
                              <img className="di-plugin-icon" src={w.pluginIconDataUrl} alt="" />
                            ) : (
                              <span className="di-widget-glyph"><IslandGlyph icon={w.icon} size={12} /></span>
                            )}
                            <span className="di-widget-title">{w.title}</span>
                            {w.source === "plugin" && <span className="di-plugin-tag">{w.pluginName}</span>}
                          </div>
                          {editMode && (
                            <div className="di-widget-controls">
                              <button
                                type="button"
                                className="di-ctrl-chip"
                                disabled={idx === 0}
                                title={tr("上移", "Move up")}
                                onClick={() => handleStepWidget(w.key, -1)}
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                className="di-ctrl-chip"
                                disabled={idx === visibleExpandedItems.length - 1}
                                title={tr("下移", "Move down")}
                                onClick={() => handleStepWidget(w.key, 1)}
                              >
                                ↓
                              </button>
                              {w.supportedSpans.length > 1 && (
                                <button
                                  type="button"
                                  className="di-ctrl-chip"
                                  data-active={item.span === "full" ? "true" : undefined}
                                  onClick={() => handleToggleSpan(item)}
                                >
                                  {item.span === "full" ? tr("全宽", "Full") : tr("半宽", "Half")}
                                </button>
                              )}
                              {w.compactSpec && (
                                <>
                                  <button
                                    type="button"
                                    className="di-ctrl-chip"
                                    data-active={item.pinnedSide === "left" ? "true" : undefined}
                                    title={tr("固定到收起态左翼", "Pin to compact left wing")}
                                    onClick={() => handleToggleWingPin(w.key, "left")}
                                  >
                                    {tr("左翼", "L")}
                                  </button>
                                  <button
                                    type="button"
                                    className="di-ctrl-chip"
                                    data-active={item.pinnedSide === "right" ? "true" : undefined}
                                    title={tr("固定到收起态右翼", "Pin to compact right wing")}
                                    onClick={() => handleToggleWingPin(w.key, "right")}
                                  >
                                    {tr("右翼", "R")}
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                className="di-ctrl-chip"
                                data-active={item.onlyWhenActive ? "true" : undefined}
                                title={tr("仅在有活跃状态时显示", "Show only when active")}
                                onClick={() => handleToggleOnlyWhenActive(w.key)}
                              >
                                {item.onlyWhenActive ? tr("仅活跃", "Active") : tr("常驻", "Always")}
                              </button>
                              <button
                                type="button"
                                className="di-ctrl-chip"
                                data-danger={item.hidden ? "true" : undefined}
                                onClick={() => handleToggleHidden(w.key)}
                              >
                                {item.hidden ? tr("已隐藏", "Hidden") : tr("显示", "Shown")}
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                      {(!editMode || !item.hidden) && renderWidgetBody(item)}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
