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
  BackgroundTask,
  DecisionOption,
  InboxItem,
  LiveRunSummary,
  MatterSummary,
  RunPhase,
  RuntimeAuthStateInfo,
  RuntimeProviderRecord,
  RuntimeQuotaSnapshot,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import { KeylineA2UIRenderer } from "../a2ui/KeylineA2UIRenderer";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { formatApprovalDisplayTitle, isRejectApprovalOption } from "../shared/approval-presentation";
import { getLocale, subscribeLocale, tr as i18nTr, useI18n } from "../shared/i18n";
import { isActionableUrgentInboxItem } from "../shared/matter-disposition";
import { reconcileValue } from "../shared/structural-share";
import { getActiveThemeBridgePayload, subscribeThemeRuntime } from "../shared/theme-runtime";
import {
  buildApprovalNotificationTarget,
  resolveApprovalDisplayOptions,
  type DesktopPetDismissCriteria,
  type DesktopPetNotificationPayload,
} from "./desktop-pet-bubble";
import {
  ISLAND_BUILTIN_KEYS,
  ISLAND_STAGE_MARGIN_X,
  adaptPluginIslandWidget,
  buildBuiltinIslandWidgets,
  convertPluginAlertToIslandAlert,
  convertSystemNotificationToIslandAlert,
  defaultDynamicIslandLayout,
  defaultDynamicIslandSettings,
  estimateCompactWingWidth,
  formatIslandElapsedCompact,
  normalizeDynamicIslandLayout,
  normalizePinnedQuotaProviderId,
  orderQuotaRingsForIsland,
  reconcileIslandLayout,
  reorderIslandWidgets,
  resolveCompactPillSyncPayload,
  resolveCompactPresentation,
  resolveCompactQuotaFocus,
  resolveIslandStageGeometry,
  shouldAutoExpandOnHover,
  summarizeRuntimeQuotaRings,
  toggleCompactWingPin,
  type DynamicIslandLayoutConfig,
  type DynamicIslandSettingsRecord,
  type IslandLiveQuotaSignal,
  type IslandQuotaRingSummary,
  type IslandRecentUsageSignal,
  type IslandScreenMetrics,
  type IslandUnifiedAlert,
  type IslandWindowMode,
  type ReconciledIslandWidgetItem,
  type ResolvedCompactIndicator,
  type UnifiedIslandWidget,
} from "./dynamic-island-model";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon, rasterizeRuntimeEngineIconPngBase64 } from "./RuntimeEngineIcon";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";
import "./dynamic-island.css";

interface GlobalIslandBundle {
  channels?: { id: string; name?: string; title?: string; parentTaskId?: string }[];
  sideChatChannels?: { id: string; title?: string; parentTaskId?: string }[];
  agents: AgentProfile[];
  matters: MatterSummary[];
  allTasks?: BackgroundTask[];
  inbox: InboxItem[];
  approvals: ApprovalRequest[];
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: { jobId: string; rootTaskId?: string; wakeOnComplete: boolean }[];
  activeAsyncSubagents?: {
    jobId: string;
    providerName: string;
    title: string;
    agentId: string;
    channelId: string;
    rootTaskId?: string;
    startedAt: number;
    wakeOnComplete: boolean;
  }[];
}

interface TrackedLiveRun {
  id: string;
  channelId: string;
  agentId?: string;
  runtimeProviderId?: string;
  runtimeModel?: string;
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

function PinGlyph({ filled = false, size = 11 }: { filled?: boolean; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5.5 2.5h5l-.8 3.6 2.1 2.1v1.3H4.2V8.2l2.1-2.1L5.5 2.5Z" />
      <path d="M8 9.5v4.3" />
    </svg>
  );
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
  const visualPct = clamped > 0 ? Math.max(8, clamped) : 0;
  const offset = circumference * (1 - visualPct / 100);
  return (
    <svg className="di-mini-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle
        className="di-ring-track"
        data-tone={tone}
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

function CompactIndicatorPill({
  indicator,
  barHeight = 24,
}: {
  indicator: ResolvedCompactIndicator;
  barHeight?: number;
}) {
  const tone = indicator.tone;
  const engineIconSize = barHeight >= 30 ? 13.5 : 12.5;
  if (indicator.kind === "ring" && indicator.percent !== undefined) {
    return (
      <span
        className={indicator.runtimeProvider ? "di-compact-chip di-compact-chip-engine" : "di-compact-chip"}
        data-tone={tone}
        title={indicator.tooltip}
      >
        {indicator.runtimeProvider && (
          <RuntimeEngineIcon
            provider={indicator.runtimeProvider}
            size={engineIconSize}
            className="di-compact-engine-icon"
          />
        )}
        <MiniProgressRing percent={indicator.percent} tone={tone} size={12} strokeWidth={1.85} />
        {!indicator.runtimeProvider && indicator.label && <span className="di-compact-label">{indicator.label}</span>}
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
      <span
        className={indicator.runtimeProvider ? "di-compact-chip di-compact-chip-engine" : "di-compact-chip"}
        data-tone={tone}
        title={indicator.tooltip}
      >
        {indicator.runtimeProvider ? (
          <RuntimeEngineIcon
            provider={indicator.runtimeProvider}
            size={engineIconSize}
            className="di-compact-engine-icon"
          />
        ) : (
          indicator.icon && <IslandGlyph icon={indicator.icon} size={11.5} />
        )}
        {!indicator.runtimeProvider && indicator.label && <span className="di-compact-label">{indicator.label}</span>}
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
    <span
      className="di-compact-chip"
      data-tone={tone}
      data-idle={!indicator.value ? "true" : undefined}
      title={indicator.tooltip}
    >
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
  const useNativeShell = useMemo(
    () => isTauri() && /mac/i.test(navigator.platform || navigator.userAgent),
    [],
  );
  const [settings, setSettings] = useState<DynamicIslandSettingsRecord>(() => defaultDynamicIslandSettings());
  const [metrics, setMetrics] = useState<IslandScreenMetrics>(DEFAULT_METRICS);
  const [bundle, setBundle] = useState<GlobalIslandBundle | null>(null);
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [quotas, setQuotas] = useState<RuntimeQuotaSnapshot[]>([]);
  const [authStates, setAuthStates] = useState<RuntimeAuthStateInfo[]>([]);
  const [pluginSnap, setPluginSnap] = useState<PluginIslandSnapshotResponse>({ widgets: [], alerts: [], updatedAt: 0 });
  const [liveRunsMap, setLiveRunsMap] = useState<Record<string, TrackedLiveRun>>({});
  const [recentRuntimeSignals, setRecentRuntimeSignals] = useState<Record<string, IslandRecentUsageSignal>>({});
  const [systemAlerts, setSystemAlerts] = useState<IslandUnifiedAlert[]>([]);
  const [dismissedPluginAlertIds, setDismissedPluginAlertIds] = useState<string[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [visualMode, setVisualMode] = useState<IslandWindowMode>("collapsed");
  const [pinned, setPinned] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [expandedMeasuredHeight, setExpandedMeasuredHeight] = useState(280);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const visibleRef = useRef(true);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const visualModeRef = useRef<IslandWindowMode>(visualMode);
  visualModeRef.current = visualMode;
  const peekAlertActiveRef = useRef(false);
  const stageActiveRef = useRef(true);
  const isMorphingRef = useRef(false);
  const morphSettleTimerRef = useRef<number | null>(null);
  const lastMorphSigRef = useRef("");
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const hoveredRef = useRef(false);
  const hoverExpandTimerRef = useRef<number | null>(null);
  const hoverCollapseTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const bundleThrottleRef = useRef<number | null>(null);
  const quotaRefreshTimerRef = useRef<number | null>(null);
  const bundleInFlightRef = useRef(false);
  const bundlePendingRef = useRef(false);
  const lastBundleFetchRef = useRef(0);
  const lastStageSigRef = useRef("");
  const lastPillSyncSigRef = useRef("");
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
    if (!pt.inside || pt.x < 0 || pt.y < 0 || !visibleRef.current || visualModeRef.current === "collapsed" || isMorphingRef.current) {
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

  const showToast = useCallback((text: string, durationMs = 2000, tone: "ok" | "error" = "ok") => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setToast({ text, tone });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast((curr) => (curr?.text === text ? null : curr));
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
          pinnedQuotaProviderId: normalizePinnedQuotaProviderId(loadedSettings.pinnedQuotaProviderId),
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
        hud: true,
        includeAllTasks: true,
      });
      if (!mountedRef.current || !next) return;
      setBundle((prev) => (prev ? reconcileValue(prev, next) : next));
      if (Array.isArray(next.liveRuns)) {
        const observedSignals: IslandRecentUsageSignal[] = [];
        const now = Date.now();
        setLiveRunsMap((prev) => {
          const nextMap: Record<string, TrackedLiveRun> = {};
          for (const run of next.liveRuns!) {
            const existing = prev[run.id];
            const runtimeProviderId = run.runtimeProviderId ?? existing?.runtimeProviderId;
            const runtimeModel = run.runtimeModel ?? existing?.runtimeModel;
            if (runtimeProviderId) {
              observedSignals.push({
                providerId: runtimeProviderId,
                ...(runtimeModel ? { model: runtimeModel } : {}),
                at: now,
              });
            }
            nextMap[run.id] = {
              id: run.id,
              channelId: run.channelId,
              agentId: run.agentId,
              ...(runtimeProviderId ? { runtimeProviderId } : {}),
              ...(runtimeModel ? { runtimeModel } : {}),
              phase: run.phase,
              kind: run.kind,
              backgroundTaskId: run.backgroundTaskId,
              activeToolLabel: run.phase === "tool" ? existing?.activeToolLabel : undefined,
              startedAt: run.startedAt || existing?.startedAt || now,
            };
          }
          return nextMap;
        });
        if (observedSignals.length > 0) {
          setRecentRuntimeSignals((prev) => {
            const updated = { ...prev };
            for (const sig of observedSignals) {
              updated[sig.providerId] = {
                providerId: sig.providerId,
                model: sig.model ?? prev[sig.providerId]?.model,
                at: Math.max(sig.at, prev[sig.providerId]?.at ?? 0),
              };
            }
            return updated;
          });
        }
      }
      return true;
    } catch (err) {
      console.warn("[DynamicIsland] loadBundle failed:", err);
      return false;
    } finally {
      bundleInFlightRef.current = false;
      if (bundlePendingRef.current && mountedRef.current && visibleRef.current) {
        bundlePendingRef.current = false;
        void loadBundle();
      } else {
        bundlePendingRef.current = false;
      }
    }
  }, []);

  const loadQuotas = useCallback(async (force = false) => {
    try {
      const [providerList, quotaList, authList] = await Promise.all([
        workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list"),
        workspaceRpc<RuntimeQuotaSnapshot[]>("runtime_quota_status", { force }),
        workspaceRpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { force }).catch(() => [] as RuntimeAuthStateInfo[]),
      ]);
      if (!mountedRef.current) return true;
      if (Array.isArray(providerList)) setProviders(providerList);
      if (Array.isArray(quotaList)) setQuotas(quotaList);
      if (Array.isArray(authList)) setAuthStates(authList);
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
    if (!visibleRef.current) return;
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
        if (visibleRef.current) void loadBundle();
      }, Math.max(120, minIntervalMs - elapsed));
    }
  }, [loadBundle]);

  const scheduleQuotaSync = useCallback((delayMs = 600) => {
    if (!visibleRef.current || quotaRefreshTimerRef.current !== null) return;
    quotaRefreshTimerRef.current = window.setTimeout(() => {
      quotaRefreshTimerRef.current = null;
      if (mountedRef.current && visibleRef.current) {
        void loadQuotas(false);
      }
    }, delayMs);
  }, [loadQuotas]);

  const handleAgentSnapshot = useCallback((snapshot: Snapshot) => {
    if (!snapshot || !Array.isArray(snapshot.runs)) return;
    const channelId = snapshot.channelId || "default";
    let changedImmediate = false;
    let anyFinished = false;
    const observedSignals: IslandRecentUsageSignal[] = [];
    const now = Date.now();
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
          const runtimeProviderId = run.runtimeProviderId ?? cur?.runtimeProviderId;
          const runtimeModel = run.runtimeModel ?? run.usage?.model ?? cur?.runtimeModel;
          if (runtimeProviderId) {
            observedSignals.push({
              providerId: runtimeProviderId,
              ...(runtimeModel ? { model: runtimeModel } : {}),
              at: now,
            });
          }
          if (!cur) changedImmediate = true;
          if (
            !cur
            || cur.phase !== effectivePhase
            || cur.activeToolLabel !== (runningTool?.label || runningTool?.name)
            || cur.runtimeProviderId !== runtimeProviderId
            || cur.runtimeModel !== runtimeModel
          ) {
            next[run.id] = {
              id: run.id,
              channelId: run.channelId || channelId,
              agentId: run.agentId,
              ...(runtimeProviderId ? { runtimeProviderId } : {}),
              ...(runtimeModel ? { runtimeModel } : {}),
              phase: effectivePhase,
              kind: run.backgroundTaskId ? "task" : "chat",
              backgroundTaskId: run.backgroundTaskId,
              activeToolLabel: runningTool ? (runningTool.label || runningTool.name) : undefined,
              startedAt: cur?.startedAt ?? run.createdAt ?? now,
            };
            changed = true;
          }
        } else if (next[run.id]) {
          const prevRun = next[run.id]!;
          const finishedProviderId = run.runtimeProviderId ?? prevRun.runtimeProviderId;
          const finishedModel = run.runtimeModel ?? run.usage?.model ?? prevRun.runtimeModel;
          if (finishedProviderId) {
            observedSignals.push({
              providerId: finishedProviderId,
              ...(finishedModel ? { model: finishedModel } : {}),
              at: now,
            });
          }
          delete next[run.id];
          changed = true;
          changedImmediate = true;
          anyFinished = true;
        }
      }
      return changed ? next : prev;
    });
    if (observedSignals.length > 0) {
      setRecentRuntimeSignals((prev) => {
        const updated = { ...prev };
        for (const sig of observedSignals) {
          updated[sig.providerId] = {
            providerId: sig.providerId,
            model: sig.model ?? prev[sig.providerId]?.model,
            at: Math.max(sig.at, prev[sig.providerId]?.at ?? 0),
          };
        }
        return updated;
      });
    }
    if (anyFinished) {
      scheduleQuotaSync(650);
    }
    scheduleBundleSync(changedImmediate, changedImmediate ? 400 : 2_500);
  }, [scheduleBundleSync, scheduleQuotaSync]);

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
          pinnedQuotaProviderId: normalizePinnedQuotaProviderId(saved.pinnedQuotaProviderId),
          layout: normalizeDynamicIslandLayout(saved.layout),
        });
      }
      if (notice) showToast(notice, 1600);
    } catch { /* ignore */ }
  }, [showToast]);

  const persistPinnedQuotaProvider = useCallback(async (nextProviderId: string | undefined, notice: string) => {
    const cleanId = normalizePinnedQuotaProviderId(nextProviderId);
    const nextSettings: DynamicIslandSettingsRecord = {
      ...settingsRef.current,
      ...(cleanId ? { pinnedQuotaProviderId: cleanId } : {}),
    };
    if (!cleanId) delete nextSettings.pinnedQuotaProviderId;
    setSettings(nextSettings);
    settingsRef.current = nextSettings;
    if (!isTauri()) {
      showToast(notice, 1600);
      return;
    }
    try {
      const saved = await invoke<DynamicIslandSettingsRecord>("dynamic_island_save_settings", {
        settings: nextSettings,
      });
      if (mountedRef.current && saved) {
        setSettings({
          ...defaultDynamicIslandSettings(),
          ...saved,
          pinnedQuotaProviderId: normalizePinnedQuotaProviderId(saved.pinnedQuotaProviderId),
          layout: normalizeDynamicIslandLayout(saved.layout),
        });
      }
      showToast(notice, 1600);
    } catch {
      showToast(tr("保存钉选设置失败", "Failed to save pin setting"), 2000, "error");
    }
  }, [showToast, tr]);

  const handleHoverPresence = useCallback((inside: boolean) => {
    if (hoveredRef.current === inside) return;
    hoveredRef.current = inside;
    clearHoverTimers();
    if (inside) {
      // Never hijack an active Peek alert into the full expanded dashboard on hover;
      // hovering a Peek alert keeps it calmly open so the user can read or act on it.
      if (shouldAutoExpandOnHover({
        expanded: expandedRef.current,
        hoverToExpand: settingsRef.current.hoverToExpand,
        peekAlertActive: peekAlertActiveRef.current,
      })) {
        hoverExpandTimerRef.current = window.setTimeout(() => {
          hoverExpandTimerRef.current = null;
          if (hoveredRef.current && !peekAlertActiveRef.current) setExpanded(true);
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
            pinnedQuotaProviderId: normalizePinnedQuotaProviderId(event.payload.pinnedQuotaProviderId),
            layout: normalizeDynamicIslandLayout(event.payload.layout),
          });
          void invoke<IslandScreenMetrics>("dynamic_island_metrics")
            .then((m) => { if (mountedRef.current && m) setMetrics(m); })
            .catch(() => {});
        }),
        listen<IslandScreenMetrics>("dynamic-island-metrics", (event) => {
          if (!mountedRef.current || !event.payload) return;
          const nextMetrics = event.payload;
          setMetrics((prev) => (
            prev.scale === nextMetrics.scale && prev.hasNotch === nextMetrics.hasNotch
            && Math.abs(prev.notchWidth - nextMetrics.notchWidth) < 1
            && Math.abs(prev.notchHeight - nextMetrics.notchHeight) < 1
            && Math.abs(prev.menuBarHeight - nextMetrics.menuBarHeight) < 1
            && Math.abs(prev.screenWidth - nextMetrics.screenWidth) < 1
            && Math.abs(prev.screenHeight - nextMetrics.screenHeight) < 1
              ? prev
              : nextMetrics
          ));
        }),
        listen<{ visible: boolean }>("dynamic-island-state", (event) => {
          if (!mountedRef.current) return;
          const vis = Boolean(event.payload?.visible);
          visibleRef.current = vis;
          if (vis) {
            retryAttemptsRef.current = 0;
            lastPillSyncSigRef.current = "";
            lastMorphSigRef.current = "";
            void loadSettingsAndMetrics();
            hydrateAllWithRetry(true);
          } else {
            clearHoverTimers();
            if (morphSettleTimerRef.current !== null) {
              window.clearTimeout(morphSettleTimerRef.current);
              morphSettleTimerRef.current = null;
            }
            isMorphingRef.current = false;
            stageActiveRef.current = false;
            lastMorphSigRef.current = "";
            setVisualMode("collapsed");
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
        listen("dynamic-island-hover-expand", () => {
          if (!mountedRef.current || expandedRef.current || peekAlertActiveRef.current) return;
          clearHoverTimers();
          hoveredRef.current = true;
          stageActiveRef.current = true;
          setExpanded(true);
        }),
        listen("dynamic-island-click-expand", () => {
          if (!mountedRef.current || expandedRef.current) return;
          clearHoverTimers();
          stageActiveRef.current = true;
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
      if (!visibleRef.current) return;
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
      if (quotaRefreshTimerRef.current !== null) window.clearTimeout(quotaRefreshTimerRef.current);
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      if (morphSettleTimerRef.current !== null) window.clearTimeout(morphSettleTimerRef.current);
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

  // Auto-prune expired system alerts (paused while user hovers an active Peek alert!)
  useEffect(() => {
    if (systemAlerts.length === 0) return;
    const timer = window.setInterval(() => {
      if (hoveredRef.current && peekAlertActiveRef.current) {
        setSystemAlerts((prev) => prev.map((a) => ({ ...a, durationMs: a.durationMs + 1000 })));
        return;
      }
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
    () => (bundle?.activeAsyncCommands ?? []).filter((c) => !c.rootTaskId && c.wakeOnComplete).length
      + (bundle?.activeAsyncSubagents ?? []).filter((s) => !s.rootTaskId && s.wakeOnComplete).length,
    [bundle?.activeAsyncCommands, bundle?.activeAsyncSubagents],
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

  const tasksById = useMemo(
    () => new Map((bundle?.allTasks ?? []).map((t) => [t.id, t])),
    [bundle?.allTasks],
  );

  const mattersByTaskId = useMemo(
    () => new Map((bundle?.matters ?? []).map((m) => [m.task.id, m])),
    [bundle?.matters],
  );

  const mattersByChannelId = useMemo(() => {
    const map = new Map<string, MatterSummary>();
    for (const m of bundle?.matters ?? []) {
      if (m.task.channelId) map.set(m.task.channelId, m);
    }
    return map;
  }, [bundle?.matters]);

  const channelsById = useMemo(
    () => new Map((bundle?.channels ?? []).map((c) => [c.id, c])),
    [bundle?.channels],
  );
  const sideChatChannelsById = useMemo(
    () => new Map((bundle?.sideChatChannels ?? []).map((c) => [c.id, c])),
    [bundle?.sideChatChannels],
  );

  const activeActivityCards = useMemo(() => {
    type RosterMember = { agent: AgentProfile; active: boolean };
    type ActivityCard = {
      id: string;
      title: string;
      roster: RosterMember[];
      overflowCount: number;
      statusLabel: string;
      startedAt?: number;
      target: Record<string, unknown>;
    };

    const resolveMatterForRun = (run: TrackedLiveRun): MatterSummary | undefined => {
      if (run.backgroundTaskId) {
        const direct = mattersByTaskId.get(run.backgroundTaskId);
        if (direct) return direct;
        const task = tasksById.get(run.backgroundTaskId);
        if (task?.rootTaskId) {
          const byRoot = mattersByTaskId.get(task.rootTaskId);
          if (byRoot) return byRoot;
        }
        if (task?.parentTaskId) {
          const byParent = mattersByTaskId.get(task.parentTaskId);
          if (byParent) return byParent;
        }
      }
      const sideChat = sideChatChannelsById.get(run.channelId);
      if (sideChat?.parentTaskId) {
        const bySideChat = mattersByTaskId.get(sideChat.parentTaskId);
        if (bySideChat) return bySideChat;
      }
      return mattersByChannelId.get(run.channelId);
    };

    const runsByMatterId = new Map<string, TrackedLiveRun[]>();
    const directChatRuns: TrackedLiveRun[] = [];
    for (const run of liveRuns) {
      const m = resolveMatterForRun(run);
      if (m) {
        const list = runsByMatterId.get(m.task.id);
        if (list) list.push(run);
        else runsByMatterId.set(m.task.id, [run]);
      } else {
        directChatRuns.push(run);
      }
    }

    const cards: ActivityCard[] = [];
    const includedMatterIds = new Set<string>();

    const pushMatterCard = (matter: MatterSummary, runs: TrackedLiveRun[]) => {
      if (includedMatterIds.has(matter.task.id)) return;
      includedMatterIds.add(matter.task.id);

      const activeAgentIds = new Set(
        runs.map((r) => r.agentId).filter((id): id is string => Boolean(id)),
      );
      const memberIds: string[] = [];
      const addId = (id?: string) => {
        if (id && !memberIds.includes(id) && agentsById.has(id)) memberIds.push(id);
      };
      for (const r of runs) addId(r.agentId);
      addId(matter.ownerAgentId);
      for (const cid of matter.collaboratorIds ?? []) addId(cid);

      const allMembers: RosterMember[] = memberIds.map((id) => ({
        agent: agentsById.get(id)!,
        active: activeAgentIds.has(id) || (activeAgentIds.size === 0 && id === matter.ownerAgentId),
      }));
      const visibleRoster = allMembers.slice(0, 4);
      const overflowCount = Math.max(0, allMembers.length - visibleRoster.length);
      const workingMembers = allMembers.filter((m) => activeAgentIds.has(m.agent.id));
      const leadAgent = workingMembers[0]?.agent ?? allMembers[0]?.agent;
      const extraWorking = Math.max(0, workingMembers.length - 1);

      const activeWakeSubagents = (matter.activeAsyncSubagents ?? []).filter((s) => s.wakeOnComplete);
      let statusLabel: string;
      if (workingMembers.length > 0 && leadAgent) {
        statusLabel = extraWorking > 0
          ? tr("{name} 工作中 +{extra}", "{name} working +{extra}", { name: leadAgent.name, extra: extraWorking })
          : tr("{name} 工作中", "{name} working", { name: leadAgent.name });
      } else if (activeWakeSubagents.length === 1) {
        statusLabel = tr("{engine} 子代理执行中", "{engine} sub-agent", { engine: activeWakeSubagents[0]!.providerName });
      } else if (activeWakeSubagents.length > 1) {
        statusLabel = tr("{count} 个子代理执行中", "{count} sub-agents", { count: activeWakeSubagents.length });
      } else if (leadAgent) {
        statusLabel = tr("{name} 推进中", "{name} active", { name: leadAgent.name });
      } else {
        statusLabel = tr("任务推进中", "Task active");
      }

      const asyncStarts = [
        ...(matter.activeAsyncCommands ?? []).map((c) => c.startedAt),
        ...(matter.activeAsyncSubagents ?? []).map((s) => s.startedAt),
      ].filter((t): t is number => Number.isFinite(t) && t > 0);
      const earliestStart = runs.length > 0
        ? Math.min(...runs.map((r) => r.startedAt))
        : asyncStarts.length > 0
          ? Math.min(...asyncStarts)
          : (Number.isFinite(matter.task.updatedAt) && matter.task.updatedAt > 0
            ? matter.task.updatedAt
            : (Number.isFinite(matter.task.createdAt) && matter.task.createdAt > 0
              ? matter.task.createdAt
              : undefined));

      cards.push({
        id: `matter:${matter.task.id}`,
        title: matter.task.title,
        roster: visibleRoster,
        overflowCount,
        statusLabel,
        startedAt: earliestStart,
        target: { taskId: matter.task.id },
      });
    };

    // Prioritize matters with actively running agents first, then other active matters
    for (const [matterId, runs] of runsByMatterId.entries()) {
      const matter = mattersByTaskId.get(matterId);
      if (matter) pushMatterCard(matter, runs);
    }
    for (const matter of activeMatters) {
      pushMatterCard(matter, runsByMatterId.get(matter.task.id) ?? []);
    }
    for (const run of directChatRuns) {
      const partner = run.agentId ? agentsById.get(run.agentId) : undefined;
      const channel = channelsById.get(run.channelId);
      const channelTitle = channel?.name?.trim() && channel.id !== "default" ? channel.name.trim() : undefined;
      const title = channelTitle || partner?.name || tr("实时对话", "Active Chat");
      const phaseWord = run.phase === "answer"
        ? tr("回复中", "replying")
        : run.phase === "tool"
          ? tr("调用工具中", "running tool")
          : tr("工作中", "working");
      const statusLabel = partner
        ? `${partner.name} ${phaseWord}`
        : (run.activeToolLabel || phaseWord);
      cards.push({
        id: `run:${run.id}`,
        title,
        roster: partner ? [{ agent: partner, active: true }] : [],
        overflowCount: 0,
        statusLabel,
        startedAt: run.startedAt,
        target: run.backgroundTaskId
          ? { taskId: run.backgroundTaskId }
          : { section: "chat", channelId: run.channelId, agentId: run.agentId },
      });
    }
    const directChatRunChannels = new Set(directChatRuns.map((r) => r.channelId));
    for (const sub of bundle?.activeAsyncSubagents ?? []) {
      if (sub.rootTaskId || !sub.wakeOnComplete || directChatRunChannels.has(sub.channelId)) continue;
      const partner = sub.agentId ? agentsById.get(sub.agentId) : undefined;
      const channel = channelsById.get(sub.channelId);
      const channelTitle = channel?.name?.trim() && channel.id !== "default" ? channel.name.trim() : undefined;
      cards.push({
        id: `subagent:${sub.jobId}`,
        title: sub.title || channelTitle || partner?.name || tr("异步子代理", "Async Sub-agent"),
        roster: partner ? [{ agent: partner, active: true }] : [],
        overflowCount: 0,
        statusLabel: tr("{engine} 子代理执行中", "{engine} sub-agent", { engine: sub.providerName }),
        startedAt: sub.startedAt,
        target: { section: "chat", channelId: sub.channelId, agentId: sub.agentId },
      });
    }

    return cards;
  }, [activeMatters, agentsById, bundle?.activeAsyncSubagents, channelsById, liveRuns, mattersByChannelId, mattersByTaskId, tasksById, tr]);

  const effectiveLiveCount = Math.max(activeActivityCards.length, totalLiveProgress);

  const liveQuotaSignals = useMemo<IslandLiveQuotaSignal[]>(() => {
    const signals: IslandLiveQuotaSignal[] = [];
    for (const run of liveRuns) {
      const providerId = run.runtimeProviderId
        || (run.agentId ? agentsById.get(run.agentId)?.runtimeProviderId : undefined);
      if (!providerId) continue;
      signals.push({
        providerId,
        ...(run.runtimeModel ? { model: run.runtimeModel } : {}),
        startedAt: run.startedAt,
      });
    }
    for (const matter of activeMatters) {
      const owner = agentsById.get(matter.ownerAgentId);
      const providerId = matter.task.runtimeProviderId || owner?.runtimeProviderId;
      if (!providerId) continue;
      signals.push({
        providerId,
        startedAt: matter.task.updatedAt || matter.task.createdAt || 0,
      });
    }
    return signals;
  }, [activeMatters, agentsById, liveRuns]);

  const activeModelsByProvider = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    const providerById = new Map(providers.map((p) => [p.id, p]));
    const recordModel = (providerId: string | undefined, model: string | undefined) => {
      if (!providerId || !model?.trim()) return;
      if (!map[providerId]) map[providerId] = model.trim();
      const preset = providerById.get(providerId)?.preset?.toLowerCase();
      if (preset && !map[`preset:${preset}`]) {
        map[`preset:${preset}`] = model.trim();
      }
    };
    const sortedLive = [...liveQuotaSignals].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    for (const sig of sortedLive) {
      recordModel(sig.providerId, sig.model);
    }
    const sortedRecent = Object.values(recentRuntimeSignals).sort((a, b) => b.at - a.at);
    for (const sig of sortedRecent) {
      recordModel(sig.providerId, sig.model);
    }
    return map;
  }, [liveQuotaSignals, providers, recentRuntimeSignals]);

  const preferredQuotaProviderIds = useMemo(() => {
    const out: string[] = [];
    const pinnedId = normalizePinnedQuotaProviderId(settings.pinnedQuotaProviderId);
    if (pinnedId) out.push(pinnedId);
    for (const sig of liveQuotaSignals) {
      if (sig.providerId) out.push(sig.providerId);
    }
    return out;
  }, [liveQuotaSignals, settings.pinnedQuotaProviderId]);

  const quotaRings = useMemo(
    () => summarizeRuntimeQuotaRings(providers, quotas, Math.max(12, providers.length), authStates, {
      preferredProviderIds: preferredQuotaProviderIds,
      activeModelsByProvider,
    }),
    [activeModelsByProvider, authStates, preferredQuotaProviderIds, providers, quotas],
  );

  const agentProviderIds = useMemo(
    () => (bundle?.agents ?? [])
      .filter((a) => !a.archived && Boolean(a.runtimeProviderId))
      .map((a) => a.runtimeProviderId),
    [bundle?.agents],
  );

  const quotaFocus = useMemo(
    () => resolveCompactQuotaFocus({
      rings: quotaRings,
      pinnedQuotaProviderId: settings.pinnedQuotaProviderId,
      liveSignals: liveQuotaSignals,
      recentSignals: Object.values(recentRuntimeSignals),
      agentProviderIds,
      providers,
    }),
    [agentProviderIds, liveQuotaSignals, providers, quotaRings, recentRuntimeSignals, settings.pinnedQuotaProviderId],
  );

  const orderedQuotaRings = useMemo(
    () => orderQuotaRingsForIsland(quotaRings, quotaFocus),
    [quotaFocus, quotaRings],
  );

  const allWidgets = useMemo<UnifiedIslandWidget[]>(() => {
    const builtins = buildBuiltinIslandWidgets({
      liveProgressCount: effectiveLiveCount,
      urgentCount,
      quotaFocus,
    });
    const pluginWidgets = (pluginSnap.widgets ?? []).map(adaptPluginIslandWidget);
    return [...builtins, ...pluginWidgets];
  }, [effectiveLiveCount, pluginSnap.widgets, quotaFocus, urgentCount]);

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

  const desiredMode: IslandWindowMode = expanded
    ? "expanded"
    : (settings.alertsEnabled && compactPresentation.peekAlert ? "peek" : "collapsed");

  peekAlertActiveRef.current = Boolean(settings.alertsEnabled && compactPresentation.peekAlert && !expanded);

  const windowMode: IslandWindowMode = visualMode;

  const leftWingMinWidth = useMemo(
    () => estimateCompactWingWidth(compactPresentation.left),
    [compactPresentation.left],
  );
  const rightWingMinWidth = useMemo(
    () => estimateCompactWingWidth(compactPresentation.right),
    [compactPresentation.right],
  );

  const stageGeom = useMemo(
    () => resolveIslandStageGeometry({
      mode: windowMode,
      stageSurface: "expanded",
      metrics,
      expandedWidth: settings.expandedWidth,
      expandedContentHeight: expandedMeasuredHeight,
      leftIndicatorCount: compactPresentation.left.length,
      rightIndicatorCount: compactPresentation.right.length,
      leftWingMinWidth,
      rightWingMinWidth,
    }),
    [
      compactPresentation.left.length,
      compactPresentation.right.length,
      expandedMeasuredHeight,
      leftWingMinWidth,
      metrics,
      rightWingMinWidth,
      settings.expandedWidth,
      windowMode,
    ],
  );

  const applyStageMetrics = useCallback((nextMetrics?: IslandScreenMetrics | null) => {
    if (!mountedRef.current || !nextMetrics) return;
    setMetrics((prev) => (
      prev.scale === nextMetrics.scale && prev.hasNotch === nextMetrics.hasNotch
      && Math.abs(prev.notchWidth - nextMetrics.notchWidth) < 1
      && Math.abs(prev.notchHeight - nextMetrics.notchHeight) < 1
      && Math.abs(prev.menuBarHeight - nextMetrics.menuBarHeight) < 1
      && Math.abs(prev.screenWidth - nextMetrics.screenWidth) < 1
      && Math.abs(prev.screenHeight - nextMetrics.screenHeight) < 1
        ? prev
        : nextMetrics
    ));
  }, []);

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
  }, [editMode, reconciled.items.length, pendingApprovals.length, activeActivityCards.length, quotaRings.length, settings.expandedWidth, toast]);

  const expandedPanelWidth = Math.min(settings.expandedWidth, stageGeom.expandedStageWidth - ISLAND_STAGE_MARGIN_X * 2);
  const clampedExpandedHeight = Math.max(
    176,
    Math.min(Math.round(expandedMeasuredHeight), stageGeom.expandedStageHeight - 76),
  );

  const primaryRightIndicator = compactPresentation.right[0];
  const primaryRightBrand = primaryRightIndicator?.runtimeBrand ?? "";
  const primaryRightProvider = primaryRightIndicator?.runtimeProvider;
  const [pillRightIcon, setPillRightIcon] = useState<{ key: string; pngBase64: string } | null>(null);

  useEffect(() => {
    if (!useNativeShell || !primaryRightProvider || !primaryRightBrand) {
      setPillRightIcon(null);
      return;
    }
    let cancelled = false;
    void rasterizeRuntimeEngineIconPngBase64(primaryRightProvider, 64).then((pngBase64) => {
      if (cancelled) return;
      setPillRightIcon((prev) => {
        if (!pngBase64) return null;
        if (prev && prev.key === primaryRightBrand && prev.pngBase64 === pngBase64) return prev;
        return { key: primaryRightBrand, pngBase64 };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [primaryRightBrand, primaryRightProvider, useNativeShell]);

  // Keep native AppKit CoreGraphics rest pill + remembered expanded size continuously synced in real time
  useEffect(() => {
    if (!isTauri()) return;
    const payload = resolveCompactPillSyncPayload({
      presentation: compactPresentation,
      collapsedShellWidth: stageGeom.collapsedShellWidth,
      barHeight: stageGeom.barHeight,
    });
    const activeRightIconKey = payload.rightIconKey && pillRightIcon?.key === payload.rightIconKey
      ? payload.rightIconKey
      : "";
    const activeRightIconPngBase64 = activeRightIconKey ? (pillRightIcon?.pngBase64 ?? "") : "";
    const sig = `${payload.pillWidth}:${payload.barHeight}:${expandedPanelWidth}:${clampedExpandedHeight}:${payload.leftTone}:${payload.leftText}:${payload.rightTone}:${activeRightIconKey}:${payload.rightLabel}:${payload.rightText}:${payload.rightPercent}`;
    if (sig === lastPillSyncSigRef.current) return;
    lastPillSyncSigRef.current = sig;
    void invoke("dynamic_island_sync_pill", {
      pillWidth: payload.pillWidth,
      barHeight: payload.barHeight,
      expandedWidth: expandedPanelWidth,
      expandedHeight: clampedExpandedHeight,
      leftTone: payload.leftTone,
      leftText: payload.leftText,
      rightTone: payload.rightTone,
      rightIconKey: activeRightIconKey,
      rightIconPngBase64: activeRightIconPngBase64,
      rightLabel: payload.rightLabel,
      rightText: payload.rightText,
      rightPercent: payload.rightPercent,
    }).catch(() => {});
  }, [clampedExpandedHeight, compactPresentation, expandedPanelWidth, pillRightIcon, stageGeom.barHeight, stageGeom.collapsedShellWidth]);

  // Native 120Hz GPU CoreAnimation spring morph (macOS) + GPU-only WebView content cross-fade!
  // Zero CSS width/height/border-radius/box-shadow transitions -> zero layout stutter & zero harsh pop!
  useEffect(() => {
    const prevMode = visualModeRef.current;
    setVisualMode(desiredMode);

    if (!isTauri()) return;
    if (morphSettleTimerRef.current !== null) {
      window.clearTimeout(morphSettleTimerRef.current);
      morphSettleTimerRef.current = null;
    }

    const modeCode = desiredMode === "expanded" ? 2 : desiredMode === "peek" ? 1 : 0;
    const targetW = desiredMode === "expanded"
      ? expandedPanelWidth
      : desiredMode === "peek"
        ? stageGeom.peekShellWidth
        : stageGeom.collapsedShellWidth;
    const targetH = desiredMode === "expanded"
      ? clampedExpandedHeight
      : desiredMode === "peek"
        ? stageGeom.peekShellHeight
        : stageGeom.barHeight;
    const earRadius = desiredMode === "expanded" ? 15 : desiredMode === "peek" ? 12 : 10;
    const bottomRadius = desiredMode === "expanded" ? 28 : desiredMode === "peek" ? 22 : 13;
    const animated = modeCode > 0 || prevMode !== "collapsed";
    const sig = `${modeCode}:${Math.round(targetW)}:${Math.round(targetH)}:${earRadius}:${bottomRadius}:${animated ? 1 : 0}`;
    if (sig === lastMorphSigRef.current) return;
    lastMorphSigRef.current = sig;

    if (modeCode > 0) {
      stageActiveRef.current = true;
      if (prevMode !== desiredMode) {
        isMorphingRef.current = true;
        morphSettleTimerRef.current = window.setTimeout(() => {
          morphSettleTimerRef.current = null;
          isMorphingRef.current = false;
          if (mountedRef.current) schedulePassiveHoverSync();
        }, 220);
      }
    } else {
      isMorphingRef.current = false;
      stageActiveRef.current = false;
    }

    void invoke("dynamic_island_morph_stage", {
      mode: modeCode,
      width: targetW,
      height: targetH,
      earRadius,
      bottomRadius,
      animated,
    }).catch(() => {});
  }, [
    clampedExpandedHeight,
    desiredMode,
    expandedPanelWidth,
    schedulePassiveHoverSync,
    stageGeom.barHeight,
    stageGeom.collapsedShellWidth,
    stageGeom.peekShellHeight,
    stageGeom.peekShellWidth,
  ]);

  const syncStage = useCallback(() => invoke<IslandScreenMetrics>("dynamic_island_resize", {
    width: stageGeom.expandedStageWidth,
    height: stageGeom.expandedStageHeight,
    topOffset: 0,
  }).then(applyStageMetrics), [applyStageMetrics, stageGeom.expandedStageHeight, stageGeom.expandedStageWidth]);

  useEffect(() => {
    if (!isTauri()) return;
    const sig = [stageGeom.expandedStageWidth, stageGeom.expandedStageHeight, settings.followCursorDisplay].join(":");
    if (sig === lastStageSigRef.current) return;
    lastStageSigRef.current = sig;
    void syncStage().catch(() => { lastStageSigRef.current = ""; });
  }, [settings.followCursorDisplay, stageGeom.expandedStageHeight, stageGeom.expandedStageWidth, syncStage]);

  // Windows has no native hover monitor. Check the display only while the pill
  // is visible and idle. Native placement skips unchanged positions and sizes.
  useEffect(() => {
    if (!isTauri() || !/^Win/i.test(navigator.platform) || !settings.followCursorDisplay || windowMode !== "collapsed") return;
    let syncing = false;
    const timer = window.setInterval(() => {
      if (!visibleRef.current || hoveredRef.current || syncing) return;
      syncing = true;
      void syncStage().catch(() => {}).finally(() => { syncing = false; });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [settings.followCursorDisplay, syncStage, windowMode]);

  // Zero-cost native mouse hit-rect sync: keeps transparent surroundings 100% click-through at all times
  useEffect(() => {
    if (!isTauri()) return;
    const { x, y, width, height } = stageGeom.hitRect;
    const isExpandedActive = desiredMode === "expanded" || windowMode === "expanded";
    const sig = `${metrics.scale}:${Math.round(x)}:${Math.round(y)}:${Math.round(width)}:${Math.round(height)}:${isExpandedActive ? 1 : 0}`;
    if (sig === lastHitRectSigRef.current) return;
    lastHitRectSigRef.current = sig;
    void invoke("dynamic_island_set_hit_rect", {
      x,
      y,
      width,
      height,
      expanded: isExpandedActive,
    }).catch(() => {});
  }, [desiredMode, metrics.scale, stageGeom.hitRect, windowMode]);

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

  const handleResolveApproval = useCallback(async (approval: ApprovalRequest, option: DecisionOption) => {
    if (approval.actionKind === "secret_input") {
      openWorkspaceTarget({ section: "inbox", approvalId: approval.id });
      return;
    }
    const rejectOpt = isRejectApprovalOption(option);
    const status: "approved" | "rejected" = rejectOpt ? "rejected" : "approved";
    setResolvingApprovalId(approval.id);
    try {
      await workspaceRpc("approval_resolve", {
        approvalId: approval.id,
        status,
        chosenOptionId: option.id,
      });
      setSystemAlerts((prev) => prev.filter((a) => a.approvalId !== approval.id));
      if (isTauri()) {
        void invoke("desktop_pet_dismiss_bubbles", { criteria: { approvalId: approval.id } }).catch(() => {});
      }
      await loadBundle();
      if (mountedRef.current) {
        showToast(
          status === "approved"
            ? tr("已批准执行", "Approved")
            : tr("已拒绝该请求", "Rejected"),
          1600,
          "ok",
        );
      }
    } catch (err) {
      const msg = typeof err === "string"
        ? err
        : err instanceof Error
          ? err.message
          : tr("提交审批失败", "Approval failed");
      showToast(msg || tr("提交审批失败", "Approval failed"), 2600, "error");
    } finally {
      if (mountedRef.current) setResolvingApprovalId(null);
    }
  }, [loadBundle, openWorkspaceTarget, showToast, tr]);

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

  const handleTogglePinQuota = useCallback((engine: IslandQuotaRingSummary) => {
    const currentPinned = normalizePinnedQuotaProviderId(settingsRef.current.pinnedQuotaProviderId);
    const isCurrentlyPinned = currentPinned === engine.providerId
      || (quotaFocus.pinned && quotaFocus.ring?.providerId === engine.providerId);
    if (isCurrentlyPinned) {
      void persistPinnedQuotaProvider(
        undefined,
        tr("已恢复自动跟随主力引擎", "Restored auto-follow active engine"),
      );
    } else {
      void persistPinnedQuotaProvider(
        engine.providerId,
        tr("顶栏已钉选「{name}」", "Pinned {name} to pill", { name: engine.shortName }),
      );
    }
  }, [persistPinnedQuotaProvider, quotaFocus.pinned, quotaFocus.ring?.providerId, tr]);

  const renderQuotaRingsCard = (span: "half" | "full") => {
    if (orderedQuotaRings.length === 0) {
      return (
        <div className="di-apple-card di-empty-strip">
          <span>{tr("尚未配置执行引擎，前往设置接入", "No AI runtimes configured yet")}</span>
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

    const visibleEngines = span === "half" ? orderedQuotaRings.slice(0, 3) : orderedQuotaRings.slice(0, 6);
    const cols = span === "half" || visibleEngines.length <= 1 ? 1 : 2;
    const focusedProviderId = quotaFocus.ring?.providerId;

    return (
      <div className="di-quota-board">
        <div className="di-qb-grid" data-cols={cols}>
          {visibleEngines.map((engine: IslandQuotaRingSummary) => {
            const hasPct = engine.percent !== undefined;
            const groups = engine.groups ?? [];
            const isMultiPool = hasPct && groups.length > 1;
            const singleGroupWindows = hasPct && !isMultiPool ? (groups[0]?.windows ?? []) : [];
            const pct = engine.percent ?? 0;
            const singleBarWidth = pct > 0 ? Math.max(5, Math.min(100, pct)) : 0;
            const isFocused = focusedProviderId === engine.providerId;
            const isPinned = isFocused && quotaFocus.pinned;
            const tileTitle = isFocused && quotaFocus.reasonLabel
              ? `${engine.detail} · ${quotaFocus.reasonLabel}`
              : engine.detail;

            return (
              <div
                key={engine.providerId}
                role="button"
                tabIndex={0}
                className="di-qb-tile"
                data-tone={engine.tone}
                data-kind={hasPct ? "metered" : "status"}
                data-pill-focus={isFocused ? "true" : undefined}
                data-pinned={isPinned ? "true" : undefined}
                title={tileTitle}
                onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "runtimes" })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openWorkspaceTarget({ section: "settings", settingsPage: "runtimes" });
                  }
                }}
              >
                <div className="di-qb-head">
                  <span className="di-qb-engine">
                    <RuntimeEngineIcon provider={engine.provider} size={15} />
                    <span className="di-qb-name">{engine.shortName}</span>
                    {isFocused && !isPinned && (
                      <span
                        className="di-qb-focus-dot"
                        title={quotaFocus.reasonLabel || tr("当前显示在收起态顶栏", "Shown in compact pill")}
                      />
                    )}
                  </span>
                  <span className="di-qb-head-right">
                    <button
                      type="button"
                      className="di-qb-pin-btn"
                      data-pinned={isPinned ? "true" : undefined}
                      aria-pressed={isPinned}
                      aria-label={isPinned
                        ? tr("取消钉选「{name}」", "Unpin {name}", { name: engine.shortName })
                        : tr("钉选「{name}」到收起态顶栏", "Pin {name} to compact pill", { name: engine.shortName })}
                      title={isPinned
                        ? tr("已钉选到顶栏 · 点击恢复自动跟随", "Pinned to pill · Click to auto-follow")
                        : tr("钉选到收起态顶栏", "Pin to compact pill")}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleTogglePinQuota(engine);
                      }}
                    >
                      <PinGlyph filled={isPinned} size={11} />
                    </button>
                    {hasPct ? (
                      <span className="di-qb-pct" data-tone={engine.tone}>
                        {engine.valueText}
                      </span>
                    ) : (
                      <span className="di-qb-status-state" data-tone={engine.tone}>
                        <span className="di-dot di-qb-status-dot" data-tone={engine.tone} />
                        <span>{engine.valueText}</span>
                      </span>
                    )}
                  </span>
                </div>

                {!hasPct ? (
                  <>
                    <div className="di-qb-stats">
                      {(engine.stats ?? []).map((st) => (
                        <div key={st.label} className="di-qb-stat">
                          <span className="di-qb-stat-val">{st.value}</span>
                          <span className="di-qb-stat-lbl">{st.label}</span>
                        </div>
                      ))}
                    </div>
                    <div className="di-qb-foot-row">
                      <span className="di-qb-caption">{engine.caption || tr("引擎已连接", "Connected")}</span>
                      {engine.metaRight && <span className="di-qb-meta-right">{engine.metaRight}</span>}
                    </div>
                  </>
                ) : isMultiPool ? (
                  <div className="di-qb-pools">
                    {groups.slice(0, 2).map((grp, gi) => {
                      const poolW = grp.effectivePercent > 0 ? Math.max(5, Math.min(100, grp.effectivePercent)) : 0;
                      return (
                        <div key={grp.label ?? gi} className="di-qb-pool">
                          <div className="di-qb-pool-top">
                            <span className="di-qb-pool-name">{grp.label}</span>
                            <span className="di-qb-pool-wins">
                              {grp.windows.map((w, wi) => (
                                <span key={`${w.label}-${wi}`} className="di-qb-win-chip">
                                  <span className="di-qb-win-lbl">{w.label}</span>
                                  <span className="di-qb-win-val" data-tone={w.tone}>{w.valueText}</span>
                                </span>
                              ))}
                            </span>
                          </div>
                          <div className="di-qb-bar">
                            <span
                              className="di-qb-bar-fill"
                              data-tone={grp.tone}
                              style={{ width: `${poolW}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : singleGroupWindows.length > 1 ? (
                  <div className="di-qb-pools">
                    {singleGroupWindows.slice(0, 2).map((w, wi) => {
                      const winW = w.percent > 0 ? Math.max(5, Math.min(100, w.percent)) : 0;
                      return (
                        <div key={`${w.label}-${wi}`} className="di-qb-pool">
                          <div className="di-qb-pool-top">
                            <span className="di-qb-pool-name">
                              {tr("{win} 窗口", "{win} window", { win: w.label })}
                            </span>
                            <span className="di-qb-win-val" data-tone={w.tone}>{w.valueText}</span>
                          </div>
                          <div className="di-qb-bar">
                            <span
                              className="di-qb-bar-fill"
                              data-tone={w.tone}
                              style={{ width: `${winW}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <>
                    <div className="di-qb-bar-wrap">
                      <div className="di-qb-bar di-qb-bar-lg">
                        <span
                          className="di-qb-bar-fill"
                          data-tone={engine.tone}
                          style={{ width: `${singleBarWidth}%` }}
                        />
                      </div>
                    </div>
                    <div className="di-qb-foot-row">
                      <span className="di-qb-caption">
                        {singleGroupWindows[0]?.label
                          ? tr("{win} 窗口剩余", "{win} window remaining", { win: singleGroupWindows[0].label })
                          : tr("当前周期剩余", "Current cycle remaining")}
                      </span>
                      {engine.metaRight && <span className="di-qb-meta-right">{engine.metaRight}</span>}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const renderPartnerActivityCard = () => {
    const hasActivity = pendingApprovals.length > 0 || activeActivityCards.length > 0;
    if (!hasActivity) {
      return (
        <div className="di-apple-card di-idle-bar">
          <span className="di-idle-left">
            <span className="di-dot" data-tone="ok" />
            <span>{tr("所有伙伴待命中", "All partners standing by")}</span>
          </span>
          <span className="di-idle-hint">{tr("悬停随时查看额度与任务", "Hover anytime for status")}</span>
        </div>
      );
    }
    return (
      <div className="di-apple-card di-activity-card">
        {pendingApprovals.slice(0, 2).map((approval) => {
          const opts = resolveApprovalDisplayOptions(approval);
          const busy = resolvingApprovalId === approval.id;
          const isProjectDisambiguation = Boolean(
            (approval.detail as Record<string, unknown> | undefined)?.projectAssignDisambiguation,
          );
          const visibleOpts = (() => {
            if (opts.length <= 3 && (isProjectDisambiguation || opts.length === 3)) {
              return opts;
            }
            if (isProjectDisambiguation && opts.length > 3) {
              const noneOpt = opts.find((o) => o.id === "project:none");
              const lead = opts.filter((o) => o.id !== "project:none").slice(0, 2);
              return noneOpt ? [...lead, noneOpt] : opts.slice(0, 3);
            }
            return opts.slice(0, 2);
          })();
          const hasOverflowOpts = opts.length > visibleOpts.length;
          const multiWrap = visibleOpts.length > 2 || hasOverflowOpts;
          return (
            <div key={approval.id} className="di-approval-row">
              <button
                type="button"
                className="di-approval-main"
                onClick={() => openWorkspaceTarget(buildApprovalNotificationTarget(approval, sideChatChannelsById))}
              >
                <span className="di-dot di-approval-dot" data-tone="danger" data-pulse="true" />
                <span className="di-row-title">{formatApprovalDisplayTitle(approval)}</span>
                <span className="di-approval-tag">{tr("待确认", "Review")}</span>
              </button>
              <div
                className="di-approval-foot"
                style={multiWrap ? { flexWrap: "wrap", rowGap: 6 } : undefined}
              >
                <span className="di-row-sub">
                  {approval.summary || tr("等待你的审批决策", "Waiting for your decision")}
                </span>
                <div
                  className="di-approval-actions"
                  style={multiWrap ? { flexWrap: "wrap", justifyContent: "flex-end" } : undefined}
                >
                  {visibleOpts.length > 0 ? (
                    <>
                      {visibleOpts.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          className="di-act-pill"
                          data-tone={isRejectApprovalOption(opt) ? "danger" : opt.tone === "primary" ? "ok" : "neutral"}
                          onClick={() => void handleResolveApproval(approval, opt)}
                        >
                          {opt.label}
                        </button>
                      ))}
                      {hasOverflowOpts && (
                        <button
                          type="button"
                          className="di-act-pill"
                          data-tone="accent"
                          onClick={() => openWorkspaceTarget(buildApprovalNotificationTarget(approval, sideChatChannelsById))}
                        >
                          {tr("查看详情 →", "Review →")}
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      className="di-act-pill"
                      data-tone="accent"
                      onClick={() => openWorkspaceTarget(buildApprovalNotificationTarget(approval, sideChatChannelsById))}
                    >
                      {approval.actionKind === "secret_input"
                        ? tr("前往录入 →", "Enter →")
                        : tr("查看详情 →", "Review →")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {activeActivityCards.slice(0, 3).map((card) => (
          <button
            key={card.id}
            type="button"
            className="di-live-row"
            onClick={() => openWorkspaceTarget(card.target)}
          >
            <div className="di-live-top">
              <span className="di-row-title">{card.title}</span>
              <span className="di-live-meta">
                {card.startedAt !== undefined && (
                  <span className="di-row-meta">{formatIslandElapsedCompact(card.startedAt, nowMs)}</span>
                )}
                <span className="di-live-wave" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </span>
            </div>
            <div className="di-live-status-row">
              <span className="di-status-pill">
                {card.roster.length > 0 && (
                  <span className="di-roster-stack" aria-hidden="true">
                    {card.roster.map((m) => (
                      <span
                        key={m.agent.id}
                        className="di-roster-avatar"
                        data-active={m.active ? "true" : undefined}
                      >
                        <PartnerAvatar agent={m.agent} size="xs" animated={m.active} scene={m.active ? "tooling" : "idle"} />
                      </span>
                    ))}
                    {card.overflowCount > 0 && (
                      <span className="di-roster-overflow">+{card.overflowCount}</span>
                    )}
                  </span>
                )}
                <span className="di-status-pill-label">{card.statusLabel}</span>
              </span>
            </div>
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
          <IslandGlyph icon="users" size={12.5} />
          <span>{tr("伙伴与通道", "Partners")}</span>
        </button>
        <button
          type="button"
          className="di-capsule-btn"
          disabled={refreshing}
          onClick={() => void handleRefreshAll()}
        >
          <svg
            className={refreshing ? "di-spin" : undefined}
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5" />
            <path d="M13.2 2.8v2.5h-2.5" />
          </svg>
          <span>{refreshing ? tr("刷新中", "Syncing") : tr("刷新额度", "Refresh")}</span>
        </button>
      </div>
      <button
        type="button"
        className="di-capsule-btn di-capsule-primary"
        onClick={openQuickDispatch}
      >
        <IslandGlyph icon="bolt" size={12.5} />
        <span>{tr("唤出闪派", "Quick Dispatch")}</span>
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

  const visibleExpandedItems = editMode
    ? reconciled.items.filter((item) => !item.hidden)
    : reconciled.items.filter((item) => item.visibleInExpanded);
  const hiddenEditItems = editMode
    ? reconciled.items.filter((item) => item.hidden)
    : [];
  const peekAlert = compactPresentation.peekAlert;
  const peekApproval = useMemo(
    () => (peekAlert?.approvalId ? pendingApprovals.find((a) => a.id === peekAlert.approvalId) : undefined),
    [peekAlert?.approvalId, pendingApprovals],
  );
  const peekApprovalPrimaryOpt = useMemo(() => {
    if (!peekApproval) return undefined;
    const opts = resolveApprovalDisplayOptions(peekApproval);
    return opts.find((o) => o.tone === "primary") ?? opts[0];
  }, [peekApproval]);
  const globalDotTone: IslandTone = urgentCount > 0 ? "danger" : effectiveLiveCount > 0 ? "accent" : "ok";
  const notchSpacerPx = metrics.hasNotch ? Math.max(120, Math.round(metrics.notchWidth)) : 12;

  const shellStyle = {
    width: `${stageGeom.shellWidth}px`,
    height: `${stageGeom.shellHeight}px`,
    "--di-notch-w": `${notchSpacerPx}px`,
    "--di-bar-h": `${stageGeom.barHeight}px`,
    "--di-expanded-w": `${expandedPanelWidth}px`,
    "--di-peek-w": `${stageGeom.peekShellWidth}px`,
    "--di-peek-h": `${stageGeom.peekShellHeight}px`,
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
      data-native-shell={useNativeShell ? "true" : undefined}
    >
      <div
        ref={shellRef}
        className="di-shell"
        data-mode={windowMode}
        data-tone={peekAlert?.tone ?? globalDotTone}
        data-editing={editMode ? "true" : undefined}
        data-native-shell={useNativeShell ? "true" : undefined}
        style={shellStyle}
        onMouseEnter={handleMouseEnterShell}
        onMouseLeave={handleMouseLeaveShell}
      >
        {!useNativeShell && (
          <>
            {/* Smooth concave top-left & top-right ears seamlessly merging into top screen bezel */}
            <svg className="di-ear di-ear-left" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M0 0 H16 V16 A16 16 0 0 0 0 0 Z" />
            </svg>
            <svg className="di-ear di-ear-right" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M0 0 H16 A16 16 0 0 0 0 16 Z" />
            </svg>

            {/* Dedicated GPU-composited shadow layer (opacity 0 when collapsed -> zero shadow; unclipped in expanded) */}
            <div className="di-shadow-layer" aria-hidden="true" />
          </>
        )}

        <div className="di-shell-clip">
          {/* Layer 1: Collapsed status-bar pill (non-macOS fallback; macOS renders natively at 120Hz) */}
          {!useNativeShell && (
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
                  <CompactIndicatorPill key={ind.key} indicator={ind} barHeight={stageGeom.barHeight} />
                ))}
              </span>
              <span className="di-notch-gap" aria-hidden="true" />
              <span className="di-wing di-wing-right">
                {compactPresentation.right.map((ind) => (
                  <CompactIndicatorPill key={ind.key} indicator={ind} barHeight={stageGeom.barHeight} />
                ))}
              </span>
            </button>
          )}

          {/* Layer 2: Peek Alert */}
          {peekAlert && (
            <div
              className="di-layer-peek"
              data-has-notch={metrics.hasNotch ? "true" : "false"}
              aria-hidden={windowMode !== "peek"}
            >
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
                  <span className="di-dot" data-tone={peekAlert.approvalId ? "danger" : peekAlert.tone} data-pulse="true" />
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
                {(peekApproval && peekApprovalPrimaryOpt) || (!peekApproval && peekAlert.actions && peekAlert.actions.length > 0) ? (
                  <div className="di-peek-actions">
                    {peekApproval && peekApprovalPrimaryOpt && (
                      <button
                        type="button"
                        disabled={resolvingApprovalId === peekApproval.id}
                        className="di-act-pill"
                        data-tone={isRejectApprovalOption(peekApprovalPrimaryOpt) ? "danger" : "ok"}
                        onClick={() => void handleResolveApproval(peekApproval, peekApprovalPrimaryOpt)}
                      >
                        {peekApprovalPrimaryOpt.label}
                      </button>
                    )}
                    {!peekApproval && peekAlert.actions?.slice(0, 1).map((btn) => (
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
                  </div>
                ) : null}
              </div>
            </div>
          )}

          {/* Layer 3: Fixed-width Expanded Panel (zero text/grid reflow during spring morph!) */}
          <div className="di-layer-expanded" aria-hidden={windowMode !== "expanded"}>
            <div ref={expandedBoxRef} className="di-expanded" data-has-notch={metrics.hasNotch ? "true" : "false"}>
              <header className="di-header">
                <div className="di-brand">
                  <span className="di-dot" data-tone={editMode ? "accent" : globalDotTone} data-pulse={!editMode && (effectiveLiveCount > 0 || urgentCount > 0) ? "true" : undefined} />
                  <span className="di-brand-name">
                    {editMode ? tr("编辑布局", "Edit Layout") : "Keyline"}
                  </span>
                  {!editMode && (urgentCount > 0 ? (
                    <span className="di-brand-pill" data-tone="warn">
                      {tr("{count} 待拍板", "{count} due", { count: urgentCount })}
                    </span>
                  ) : effectiveLiveCount > 0 ? (
                    <span className="di-brand-pill" data-tone="accent">
                      {tr("{count} 进行中", "{count} active", { count: effectiveLiveCount })}
                    </span>
                  ) : null)}
                </div>
                {metrics.hasNotch && <span className="di-header-notch-spacer" aria-hidden="true" />}
                <div className="di-header-actions">
                  {editMode ? (
                    <>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-text-btn"
                        onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "dynamic-island" })}
                      >
                        {tr("设置", "Settings")}
                      </button>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-text-btn"
                        onClick={handleResetLayout}
                      >
                        {tr("重置", "Reset")}
                      </button>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-done-btn"
                        onClick={() => setEditMode(false)}
                      >
                        {tr("完成", "Done")}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-text-btn"
                        onClick={() => openWorkspaceTarget()}
                      >
                        <span>{tr("工作台", "Workspace")}</span>
                        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M5 11 11 5M6.5 5H11v4.5" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-icon-btn"
                        aria-label={tr("调整布局", "Edit Layout")}
                        title={tr("调整布局", "Edit Layout")}
                        onClick={() => {
                          setEditMode(true);
                          setPinned(true);
                        }}
                      >
                        <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1.2" />
                          <rect x="9" y="2.2" width="4.8" height="4.8" rx="1.2" />
                          <rect x="2.2" y="9" width="4.8" height="4.8" rx="1.2" />
                          <rect x="9" y="9" width="4.8" height="4.8" rx="1.2" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-icon-btn"
                        aria-label={tr("灵动岛设置", "Dynamic Island Settings")}
                        title={tr("灵动岛设置", "Dynamic Island Settings")}
                        onClick={() => openWorkspaceTarget({ section: "settings", settingsPage: "dynamic-island" })}
                      >
                        <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M6.65 2.05h2.7l.38 1.42c.38.13.73.33 1.05.58l1.4-.46 1.35 2.34-1.02.98c.05.35.08.72.08 1.09s-.03.74-.08 1.09l1.02.98-1.35 2.34-1.4-.46c-.32.25-.67.45-1.05.58l-.38 1.42h-2.7l-.38-1.42a4.6 4.6 0 0 1-1.05-.58l-1.4.46-1.35-2.34 1.02-.98A5.7 5.7 0 0 1 3.41 8c0-.37.03-.74.08-1.09l-1.02-.98 1.35-2.34 1.4.46c.32-.25.67-.45 1.05-.58l.38-1.42Z" />
                          <circle cx="8" cy="8" r="2.05" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="di-hdr-btn di-hdr-icon-btn"
                        aria-label={tr("收起灵动岛", "Collapse Dynamic Island")}
                        title={tr("收起", "Collapse")}
                        onClick={() => {
                          clearHoverTimers();
                          setEditMode(false);
                          setExpanded(false);
                          setPinned(false);
                        }}
                      >
                        <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M4.2 9.8 8 6l3.8 3.8" />
                        </svg>
                      </button>
                    </>
                  )}
                </div>
              </header>

              {toast && (
                <div className="di-toast-bar" data-tone={toast.tone} role="status">
                  {toast.text}
                </div>
              )}

              {editMode && (
                <div className="di-wing-preview-wrap">
                  <div className="di-wing-preview-pill">
                    <span className="di-wing-preview-side">
                      {compactPresentation.left.map((ind) => (
                        <CompactIndicatorPill key={ind.key} indicator={ind} />
                      ))}
                    </span>
                    <span className="di-wing-preview-camera" aria-hidden="true" />
                    <span className="di-wing-preview-side di-wing-preview-right">
                      {compactPresentation.right.map((ind) => (
                        <CompactIndicatorPill key={ind.key} indicator={ind} />
                      ))}
                    </span>
                  </div>
                  <span className="di-wing-preview-hint">
                    {tr("拖卡片排序 · 右下角切尺寸 · 左上角隐藏", "Drag to reorder · Corner to resize · Minus to hide")}
                  </span>
                </div>
              )}

              <div className="di-grid" data-editing={editMode ? "true" : undefined}>
                {visibleExpandedItems.map((item) => {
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
                      data-editing-card={editMode ? "true" : undefined}
                      data-inactive={item.onlyWhenActive && !w.active ? "true" : undefined}
                      data-dragging={dragKey === w.key ? "true" : undefined}
                      data-drag-over={dragOverKey === w.key ? "true" : undefined}
                      draggable={editMode}
                      onDragStart={onDragStart}
                      onDragOver={onDragOver}
                      onDrop={onDrop}
                      onDragEnd={onDragEnd}
                    >
                      {/* iOS 18 Control Center floating top-left remove badge */}
                      {editMode && (
                        <button
                          type="button"
                          className="di-card-remove-btn"
                          aria-label={tr("隐藏「{name}」", "Hide {name}", { name: w.title })}
                          title={tr("隐藏此组件", "Hide widget")}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleHidden(w.key);
                          }}
                        >
                          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                            <path d="M2.5 6h7" />
                          </svg>
                        </button>
                      )}

                      {(editMode || w.source === "plugin") && (
                        <div className="di-widget-head">
                          <div className="di-widget-title-wrap">
                            {w.pluginIconDataUrl ? (
                              <img className="di-plugin-icon" src={w.pluginIconDataUrl} alt="" />
                            ) : (
                              <span className="di-widget-glyph"><IslandGlyph icon={w.icon} size={12} /></span>
                            )}
                            <span className="di-widget-title">{w.title}</span>
                            {w.source === "plugin" && <span className="di-plugin-tag">{w.pluginName}</span>}
                          </div>
                          {editMode && (
                            <div className="di-edit-micro-bar">
                              {w.compactSpec && (
                                <span className="di-wing-seg" role="group" aria-label={tr("收起态左右翼", "Compact wings")}>
                                  <button
                                    type="button"
                                    className="di-seg-btn"
                                    data-active={item.pinnedSide === "left" ? "true" : undefined}
                                    title={tr("固定到收起态左翼", "Pin to compact left wing")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleToggleWingPin(w.key, "left");
                                    }}
                                  >
                                    {tr("左翼", "L")}
                                  </button>
                                  <button
                                    type="button"
                                    className="di-seg-btn"
                                    data-active={item.pinnedSide === "right" ? "true" : undefined}
                                    title={tr("固定到收起态右翼", "Pin to compact right wing")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleToggleWingPin(w.key, "right");
                                    }}
                                  >
                                    {tr("右翼", "R")}
                                  </button>
                                </span>
                              )}
                              <button
                                type="button"
                                className="di-seg-btn di-seg-solo"
                                data-active={item.onlyWhenActive ? "true" : undefined}
                                title={tr("切换常驻显示 / 仅活跃时显示", "Toggle Always vs Active-only")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleOnlyWhenActive(w.key);
                                }}
                              >
                                {item.onlyWhenActive ? tr("仅活跃", "Active") : tr("常驻", "Always")}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      <div className={editMode ? "di-card-body-editing" : undefined}>
                        {renderWidgetBody(item)}
                      </div>

                      {/* iOS 18 Control Center curved bottom-right corner resize handle */}
                      {editMode && w.supportedSpans.length > 1 && (
                        <button
                          type="button"
                          className="di-card-resize-handle"
                          data-span={item.span}
                          aria-label={item.span === "full" ? tr("缩为半宽（1列）", "Resize to half width") : tr("扩为全宽（2列）", "Resize to full width")}
                          title={item.span === "full" ? tr("缩为半宽（1列）", "Resize to half width (1 col)") : tr("扩为全宽（2列）", "Resize to full width (2 col)")}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleSpan(item);
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                            <path d="M12.5 5.5v3a4 4 0 0 1-4 4h-3" />
                          </svg>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Apple Widget Gallery style tray for hidden widgets */}
              {editMode && hiddenEditItems.length > 0 && (
                <div className="di-hidden-shelf">
                  <span className="di-hidden-shelf-label">{tr("点击添加回灵动岛", "Add back to island")}</span>
                  <div className="di-hidden-shelf-list">
                    {hiddenEditItems.map((item) => (
                      <button
                        key={item.widget.key}
                        type="button"
                        className="di-hidden-add-chip"
                        onClick={() => handleToggleHidden(item.widget.key)}
                      >
                        <span className="di-hidden-add-plus">+</span>
                        <span>{item.widget.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
