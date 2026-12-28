import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { PluginIslandSnapshotResponse, PluginRuntimeEvent } from "../../packages/agent/plugins/types.ts";
import type {
  RuntimeAuthStateInfo,
  RuntimeProviderRecord,
  RuntimeQuotaSnapshot,
} from "../../packages/agent/protocol.ts";
import { Button, Switch } from "../../packages/ui/index.js";
import {
  DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH,
  DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH,
  adaptPluginIslandWidget,
  buildBuiltinIslandWidgets,
  clampIslandExpandedWidth,
  clampIslandHoverDelayMs,
  defaultDynamicIslandLayout,
  defaultDynamicIslandSettings,
  normalizeDynamicIslandLayout,
  normalizePinnedQuotaProviderId,
  reconcileIslandLayout,
  reorderIslandWidgets,
  summarizeRuntimeQuotaRings,
  toggleCompactWingPin,
  type DynamicIslandLayoutConfig,
  type DynamicIslandSettingsRecord,
  type ReconciledIslandWidgetItem,
  type UnifiedIslandWidget,
} from "../panels/dynamic-island-model";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { isMacPlatform } from "../shared/platform-copy";
import { SettingsInfoTip } from "./controls";
import "./dynamic-island-settings.css";

const HOVER_DELAY_PRESETS = [150, 220, 350] as const;
const WIDTH_PRESETS = [460, 520, 580] as const;

function ModuleGlyph({ icon, size = 14 }: { icon?: string; size?: number }) {
  switch (icon) {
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
    default:
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 9.4 6.1l3.9 1.4-3.9 1.4L8 12.8l-1.4-3.9-3.9-1.4 3.9-1.4L8 2.2Z" />
        </svg>
      );
  }
}

export function DynamicIslandSettings({
  onOpenNotifications,
  onOpenPlugins,
}: {
  onOpenNotifications?: () => void;
  onOpenPlugins?: () => void;
} = {}) {
  const { tr } = useI18n();
  const [settings, setSettings] = useState<DynamicIslandSettingsRecord>(() => defaultDynamicIslandSettings());
  const [visible, setVisible] = useState(false);
  const [busyToggle, setBusyToggle] = useState(false);
  const [pluginSnap, setPluginSnap] = useState<PluginIslandSnapshotResponse>({ widgets: [], alerts: [], updatedAt: 0 });
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [quotas, setQuotas] = useState<RuntimeQuotaSnapshot[]>([]);
  const [authStates, setAuthStates] = useState<RuntimeAuthStateInfo[]>([]);
  const showNotice = useNotice();
  const [error, setError] = useState("");
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const loadPluginWidgets = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const snap = await invoke<PluginIslandSnapshotResponse>("agent_workspace_rpc", {
        method: "plugin_island_snapshot",
        args: {},
      });
      if (mountedRef.current && snap) setPluginSnap(snap);
    } catch { /* ignore */ }
  }, []);

  const loadQuotaEngines = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const [providerList, quotaList, authList] = await Promise.all([
        invoke<RuntimeProviderRecord[]>("agent_workspace_rpc", { method: "runtime_providers_list", args: {} }),
        invoke<RuntimeQuotaSnapshot[]>("agent_workspace_rpc", { method: "runtime_quota_status", args: { force: false } }),
        invoke<RuntimeAuthStateInfo[]>("agent_workspace_rpc", { method: "runtime_auth_status", args: { force: false } }).catch(() => [] as RuntimeAuthStateInfo[]),
      ]);
      if (!mountedRef.current) return;
      if (Array.isArray(providerList)) setProviders(providerList);
      if (Array.isArray(quotaList)) setQuotas(quotaList);
      if (Array.isArray(authList)) setAuthStates(authList);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadPluginWidgets();
    void loadQuotaEngines();
    if (isTauri()) {
      void invoke<DynamicIslandSettingsRecord>("dynamic_island_settings")
        .then((loaded) => {
          if (!mountedRef.current || !loaded) return;
          setSettings({
            ...defaultDynamicIslandSettings(),
            ...loaded,
            pinnedQuotaProviderId: normalizePinnedQuotaProviderId(loaded.pinnedQuotaProviderId),
            layout: normalizeDynamicIslandLayout(loaded.layout),
          });
        })
        .catch(() => {});
      void invoke<boolean>("dynamic_island_is_visible")
        .then((v) => {
          if (mountedRef.current) setVisible(Boolean(v));
        })
        .catch(() => {});
    }

    const unlisteners: UnlistenFn[] = [];
    if (isTauri()) {
      void Promise.all([
        listen<{ visible: boolean }>("dynamic-island-state", (event) => {
          if (mountedRef.current) setVisible(Boolean(event.payload?.visible));
        }),
        listen<DynamicIslandSettingsRecord>("dynamic-island-config", (event) => {
          if (!mountedRef.current || !event.payload) return;
          setSettings({
            ...defaultDynamicIslandSettings(),
            ...event.payload,
            pinnedQuotaProviderId: normalizePinnedQuotaProviderId(event.payload.pinnedQuotaProviderId),
            layout: normalizeDynamicIslandLayout(event.payload.layout),
          });
        }),
        listen<PluginRuntimeEvent>("plugin-event", (event) => {
          if (mountedRef.current && event.payload?.event?.startsWith("island.")) {
            void loadPluginWidgets();
          }
        }),
      ]).then((list) => {
        if (mountedRef.current) unlisteners.push(...list);
        else list.forEach((fn) => fn());
      });
    }

    return () => {
      mountedRef.current = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [loadPluginWidgets, loadQuotaEngines]);

  const persist = useCallback(async (next: DynamicIslandSettingsRecord, notice?: string) => {
    const cleanPinnedId = normalizePinnedQuotaProviderId(next.pinnedQuotaProviderId);
    const normalized: DynamicIslandSettingsRecord = {
      ...next,
      hoverDelayMs: clampIslandHoverDelayMs(next.hoverDelayMs),
      expandedWidth: clampIslandExpandedWidth(next.expandedWidth),
      ...(cleanPinnedId ? { pinnedQuotaProviderId: cleanPinnedId } : {}),
      layout: normalizeDynamicIslandLayout(next.layout),
    };
    if (!cleanPinnedId) delete normalized.pinnedQuotaProviderId;
    setError("");
    setSettings(normalized);
    settingsRef.current = normalized;
    if (!isTauri()) return;
    try {
      const saved = await invoke<DynamicIslandSettingsRecord>("dynamic_island_save_settings", {
        settings: normalized,
      });
      if (!mountedRef.current) return;
      setSettings({
        ...defaultDynamicIslandSettings(),
        ...saved,
        pinnedQuotaProviderId: normalizePinnedQuotaProviderId(saved.pinnedQuotaProviderId),
        layout: normalizeDynamicIslandLayout(saved.layout),
      });
      showNotice(notice ?? tr("已同步到灵动岛", "Synced to Dynamic Island"));
    } catch (failure) {
      if (mountedRef.current) {
        setError(typeof failure === "string" ? failure : tr("保存灵动岛设置失败。", "Failed to save Dynamic Island settings."));
      }
    }
  }, [showNotice, tr]);

  const handleToggleVisible = async (nextVisible: boolean) => {
    if (busyToggle || !isTauri()) return;
    setBusyToggle(true);
    setError("");
    try {
      if (nextVisible) {
        await invoke("dynamic_island_show");
      } else {
        await invoke("dynamic_island_hide");
      }
      setVisible(nextVisible);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("切换灵动岛失败。", "Failed to toggle Dynamic Island."));
    } finally {
      setBusyToggle(false);
    }
  };

  const allWidgets = useMemo<UnifiedIslandWidget[]>(() => {
    const builtins = buildBuiltinIslandWidgets({ liveProgressCount: 0, urgentCount: 0 });
    const plugins = (pluginSnap.widgets ?? []).map(adaptPluginIslandWidget);
    return [...builtins, ...plugins];
  }, [pluginSnap.widgets]);

  const reconciled = useMemo(
    () => reconcileIslandLayout(settings.layout, allWidgets, true),
    [allWidgets, settings.layout],
  );

  const updateLayout = (nextLayout: DynamicIslandLayoutConfig, notice?: string) => {
    void persist({ ...settingsRef.current, layout: nextLayout }, notice ?? tr("布局已更新", "Layout updated"));
  };

  const handleReorder = (fromKey: string, toKey: string) => {
    const nextOrder = reorderIslandWidgets(reconciled.config.order, fromKey, toKey);
    updateLayout({ ...reconciled.config, order: nextOrder });
  };

  const handleSetSpan = (item: ReconciledIslandWidgetItem, span: "half" | "full") => {
    if (item.span === span || !item.widget.supportedSpans.includes(span)) return;
    updateLayout({
      ...reconciled.config,
      spans: { ...reconciled.config.spans, [item.widget.key]: span },
    });
  };

  const handleSetVisible = (key: string, shown: boolean) => {
    const set = new Set(reconciled.config.hidden);
    if (shown) set.delete(key);
    else set.add(key);
    updateLayout({ ...reconciled.config, hidden: [...set] });
  };

  const handleSetOnlyActive = (key: string, onlyWhenActive: boolean) => {
    const set = new Set(reconciled.config.onlyWhenActive);
    if (onlyWhenActive) set.add(key);
    else set.delete(key);
    updateLayout({ ...reconciled.config, onlyWhenActive: [...set] });
  };

  const handleSetWing = (key: string, side: "left" | "right" | null) => {
    updateLayout(toggleCompactWingPin(reconciled.config, key, side));
  };

  const quotaEngineChoices = useMemo(
    () => summarizeRuntimeQuotaRings(
      providers,
      quotas,
      Math.max(12, providers.length),
      authStates,
      settings.pinnedQuotaProviderId ? { preferredProviderIds: [settings.pinnedQuotaProviderId] } : {},
    ),
    [authStates, providers, quotas, settings.pinnedQuotaProviderId],
  );
  const pinnedQuotaId = normalizePinnedQuotaProviderId(settings.pinnedQuotaProviderId) ?? "";
  const pinnedMissingFromChoices = Boolean(
    pinnedQuotaId && !quotaEngineChoices.some((item) => item.providerId === pinnedQuotaId),
  );

  const pluginWidgetCount = pluginSnap.widgets?.length ?? 0;
  const visibleItems = reconciled.items.filter((i) => !i.hidden);
  const leftWingItems = visibleItems.filter((i) => i.pinnedSide === "left");
  const rightWingItems = visibleItems.filter((i) => i.pinnedSide === "right");

  const makeDragHandlers = (key: string) => ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      setDragKey(key);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", key);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!dragKey || dragKey === key) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (dragOverKey !== key) setDragOverKey(key);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      const sourceKey = dragKey || e.dataTransfer.getData("text/plain");
      if (sourceKey && sourceKey !== key) handleReorder(sourceKey, key);
      setDragKey(null);
      setDragOverKey(null);
    },
    onDragEnd: () => {
      setDragKey(null);
      setDragOverKey(null);
    },
  });

  return (
    <div className="di-settings">
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>{tr("常驻与交互", "Presence & Interaction")}</h3>
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-visible">{tr("显示灵动岛", "Show Dynamic Island")}</label>
              <SettingsInfoTip content={isMacPlatform()
                ? tr("贴合顶部刘海（或屏幕顶部居中）常驻展示全局额度、伙伴动态、提醒及插件扩展组件，与桌面宠物独立共存。", "Hugs the macOS notch (or top-center on non-notch displays) for live quotas, partner updates, alerts, and plugin widgets. Coexists independently with Desktop Pet.")
                : tr("贴合屏幕顶部居中常驻展示全局额度、伙伴动态、提醒及插件扩展组件，与桌面宠物独立共存。", "Hugs the top-center of your screen for live quotas, partner updates, alerts, and plugin widgets. Coexists independently with Desktop Pet.")} />
            </div>
            <div className="pp-set-control">
              <Switch
                id="dynamic-island-visible"
                checked={visible}
                disabled={busyToggle}
                aria-label={tr("显示灵动岛", "Show Dynamic Island")}
                onChange={(e) => { void handleToggleVisible(e.target.checked); }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <label className="pp-set-label" htmlFor="dynamic-island-startup">{tr("随 Keyline 启动自动显示", "Show automatically on Keyline launch")}</label>
            <div className="pp-set-control">
              <Switch
                id="dynamic-island-startup"
                checked={settings.showOnStartup}
                aria-label={tr("随 Keyline 启动自动显示", "Show automatically on Keyline launch")}
                onChange={(e) => void persist({ ...settings, showOnStartup: e.target.checked })}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-hover">{isMacPlatform() ? tr("悬停刘海自动展开", "Expand on notch hover") : tr("悬停灵动岛自动展开", "Expand on hover")}</label>
              <SettingsInfoTip content={isMacPlatform()
                ? tr("开启后将鼠标停留在灵动岛上片刻即自动展开，移出后平滑收起；关闭时需点击展开。", "Hovering briefly over the notch expands the panel automatically and collapses when leaving. Turn off to expand by click only.")
                : tr("开启后将鼠标停留在灵动岛上片刻即自动展开，移出后平滑收起；关闭时需点击展开。", "Hovering briefly over the Dynamic Island expands the panel automatically and collapses when leaving. Turn off to expand by click only.")} />
            </div>
            <div className="pp-set-control di-set-inline">
              {settings.hoverToExpand && (
                <div className="di-seg" role="group" aria-label={tr("悬停延迟", "Hover delay")}>
                  {HOVER_DELAY_PRESETS.map((ms) => (
                    <button
                      key={ms}
                      type="button"
                      className="di-seg-opt"
                      data-active={settings.hoverDelayMs === ms ? "true" : undefined}
                      onClick={() => void persist({ ...settings, hoverDelayMs: ms })}
                    >
                      {ms}ms
                    </button>
                  ))}
                </div>
              )}
              <Switch
                id="dynamic-island-hover"
                checked={settings.hoverToExpand}
                aria-label={isMacPlatform() ? tr("悬停刘海自动展开", "Expand on notch hover") : tr("悬停灵动岛自动展开", "Expand on hover")}
                onChange={(e) => void persist({ ...settings, hoverToExpand: e.target.checked })}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-follow-display">{tr("多屏时跟随鼠标所在显示器", "Follow cursor display on multi-monitor")}</label>
              <SettingsInfoTip content={isMacPlatform()
                ? tr("关闭时固定吸附在主屏（MacBook 内置刘海屏）；开启后鼠标跨屏移动时灵动岛会实时跟随到当前显示器顶部居中，并自动适配有无刘海。", "Pins to the primary/notch screen when off. When on, automatically follows your cursor across displays and adapts notch vs non-notch bar height.")
                : tr("关闭时固定吸附在主显示器顶部居中；开启后鼠标跨屏移动时灵动岛会实时跟随到当前显示器顶部居中。", "Pins to the primary display top-center when off. When on, automatically follows your cursor across displays.")} />
            </div>
            <div className="pp-set-control">
              <Switch
                id="dynamic-island-follow-display"
                checked={settings.followCursorDisplay}
                aria-label={tr("多屏时跟随鼠标所在显示器", "Follow cursor display on multi-monitor")}
                onChange={(e) => void persist({ ...settings, followCursorDisplay: e.target.checked })}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-width">{tr("展开态面板宽度", "Expanded panel width")}</label>
              <SettingsInfoTip content={tr("控制灵动岛展开后的 2 列网格面板宽度（{min}–{max} px）。", "Controls the 2-column expanded panel width ({min}–{max} px).", { min: DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH, max: DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH })} />
            </div>
            <div className="pp-set-control di-set-inline">
              <div className="di-seg" role="group" aria-label={tr("展开宽度预设", "Expanded width presets")}>
                {WIDTH_PRESETS.map((w) => (
                  <button
                    key={w}
                    type="button"
                    className="di-seg-opt"
                    data-active={settings.expandedWidth === w ? "true" : undefined}
                    onClick={() => void persist({ ...settings, expandedWidth: w })}
                  >
                    {w}
                  </button>
                ))}
              </div>
              <input
                id="dynamic-island-width"
                type="range"
                min={DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH}
                max={DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH}
                step={20}
                value={settings.expandedWidth}
                className="di-width-slider"
                onChange={(e) => void persist({ ...settings, expandedWidth: Number(e.target.value) })}
              />
              <span className="di-width-readout">{settings.expandedWidth}px</span>
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-quota-engine">{tr("收起态引擎额度", "Compact pill quota engine")}</label>
              <SettingsInfoTip content={tr(
                "默认自动跟随当前运行中或最近活跃的计量引擎（无近期记录时优先展示余量最低的已消耗引擎）；也可固定钉选某一个引擎，或在展开灵动岛后直接点引擎卡片上的图钉切换。",
                "Automatically tracks the currently running or most recently active metered engine (falling back to the lowest consumed quota). You can also pin a specific engine here or from the expanded island.",
              )} />
            </div>
            <div className="pp-set-control">
              <select
                id="dynamic-island-quota-engine"
                className="pp-select di-quota-select"
                value={pinnedQuotaId}
                onChange={(e) => {
                  const nextId = normalizePinnedQuotaProviderId(e.target.value);
                  const nextSettings: DynamicIslandSettingsRecord = {
                    ...settings,
                    ...(nextId ? { pinnedQuotaProviderId: nextId } : {}),
                  };
                  if (!nextId) delete nextSettings.pinnedQuotaProviderId;
                  const targetName = nextId
                    ? (quotaEngineChoices.find((c) => c.providerId === nextId)?.shortName ?? nextId)
                    : undefined;
                  void persist(
                    nextSettings,
                    targetName
                      ? tr("收起态已钉选「{name}」", "Pinned {name} to compact pill", { name: targetName })
                      : tr("已恢复自动跟随主力引擎", "Restored auto-follow active engine"),
                  );
                }}
              >
                <option value="">{tr("自动跟随主力引擎（推荐）", "Auto-follow active engine (Recommended)")}</option>
                {quotaEngineChoices.map((engine) => (
                  <option key={engine.providerId} value={engine.providerId}>
                    {`${engine.shortName} (${engine.valueText})`}
                  </option>
                ))}
                {pinnedMissingFromChoices && (
                  <option value={pinnedQuotaId}>
                    {tr("{id}（当前未就绪，已自动回退）", "{id} (unavailable, auto fallback)", { id: pinnedQuotaId })}
                  </option>
                )}
              </select>
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-copy">
              <span className="pp-set-label">{tr("灵动岛提醒", "Dynamic Island Alerts")}</span>
              <span className="pp-set-desc">
                {settings.alertsEnabled === false
                  ? tr("已关闭", "Off")
                  : visible
                    ? tr("已开启", "On")
                    : tr("已开启 · 灵动岛当前隐藏", "On · Dynamic Island hidden")}
              </span>
            </div>
            {onOpenNotifications && (
              <Button variant="text" size="small" onClick={onOpenNotifications}>
                {tr("管理提醒 →", "Manage Alerts →")}
              </Button>
            )}
          </div>
        </div>
        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </div>

      <div className="pp-set-section">
        <div className="di-layout-section-head">
          <div className="di-layout-head-copy">
            <h3>{tr("模块布局与插件扩展", "Module Layout & Plugins")}</h3>
            <p className="di-section-desc">
              {tr(
                "拖拽下方模块或预览块即可调换顺序；也可直接在灵动岛展开后点四宫格图标原地编排。",
                "Drag modules or preview blocks to reorder. You can also arrange widgets directly inside the expanded island.",
              )}
            </p>
          </div>
          <div className="di-head-actions">
            {onOpenPlugins && (
              <Button variant="glass" size="small" onClick={onOpenPlugins}>
                {tr("管理插件 ({count})", "Plugins ({count})", { count: pluginWidgetCount })}
              </Button>
            )}
            <Button
              variant="glass"
              size="small"
              onClick={() => updateLayout(defaultDynamicIslandLayout(), tr("已重置默认布局", "Reset to default layout"))}
            >
              {tr("重置默认", "Reset")}
            </Button>
          </div>
        </div>

        {/* Live WYSIWYG Dynamic Island Blueprint Preview */}
        <div className="di-blueprint-stage" aria-label={tr("灵动岛实时布局预览", "Dynamic Island live layout preview")}>
          <div className="di-bp-pill-row">
            <span className="di-bp-caption">{tr("收起态微标", "Compact Pill")}</span>
            <div className="di-bp-pill">
              <span className="di-bp-wing">
                {leftWingItems.length > 0
                  ? leftWingItems.map((i) => <span key={i.widget.key} className="di-bp-wing-chip">{i.widget.title}</span>)
                  : <span className="di-bp-wing-empty">{tr("左翼空闲", "Left empty")}</span>}
              </span>
              <span className="di-bp-camera" aria-hidden="true" />
              <span className="di-bp-wing di-bp-wing-right">
                {rightWingItems.length > 0
                  ? rightWingItems.map((i) => <span key={i.widget.key} className="di-bp-wing-chip">{i.widget.title}</span>)
                  : <span className="di-bp-wing-empty">{tr("右翼空闲", "Right empty")}</span>}
              </span>
            </div>
          </div>

          <div className="di-bp-grid">
            {visibleItems.map((item) => {
              const w = item.widget;
              return (
                <div
                  key={w.key}
                  className="di-bp-tile"
                  data-span={item.span}
                  data-dragging={dragKey === w.key ? "true" : undefined}
                  data-drag-over={dragOverKey === w.key ? "true" : undefined}
                  {...makeDragHandlers(w.key)}
                >
                  <span className="di-bp-tile-icon"><ModuleGlyph icon={w.icon} size={12} /></span>
                  <span className="di-bp-tile-title">{w.title}</span>
                  <span className="di-bp-tile-meta">
                    {item.span === "full" ? tr("2 列", "2 col") : tr("1 列", "1 col")}
                  </span>
                </div>
              );
            })}
            {visibleItems.length === 0 && (
              <div className="di-bp-empty">{tr("已隐藏全部模块，打开下方开关即可恢复", "All modules hidden — toggle switches below to restore")}</div>
            )}
          </div>
        </div>

        {/* macOS System Settings grouped module rows */}
        <div className="pp-set-card di-mod-card">
          {reconciled.items.map((item) => {
            const w = item.widget;
            const shown = !item.hidden;
            return (
              <div
                key={w.key}
                className="di-mod-row"
                data-hidden={item.hidden ? "true" : undefined}
                data-dragging={dragKey === w.key ? "true" : undefined}
                data-drag-over={dragOverKey === w.key ? "true" : undefined}
                {...makeDragHandlers(w.key)}
              >
                <div className="di-mod-top">
                  <div className="di-mod-lead">
                    <span className="di-mod-grip" title={tr("拖拽调整顺序", "Drag to reorder")} aria-hidden="true">
                      <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
                        <circle cx="3" cy="3" r="1.15" />
                        <circle cx="7" cy="3" r="1.15" />
                        <circle cx="3" cy="7" r="1.15" />
                        <circle cx="7" cy="7" r="1.15" />
                        <circle cx="3" cy="11" r="1.15" />
                        <circle cx="7" cy="11" r="1.15" />
                      </svg>
                    </span>
                    <span className="di-mod-icon" data-source={w.source}>
                      {w.pluginIconDataUrl ? (
                        <img src={w.pluginIconDataUrl} alt="" />
                      ) : (
                        <ModuleGlyph icon={w.icon} size={14} />
                      )}
                    </span>
                    <div className="di-mod-copy">
                      <div className="di-mod-title-line">
                        <span className="di-mod-title">{w.title}</span>
                        {w.source === "plugin" && (
                          <span className="di-mod-plugin-pill">{w.pluginName || w.pluginSlug}</span>
                        )}
                      </div>
                      {w.description && <div className="di-mod-desc">{w.description}</div>}
                    </div>
                  </div>
                  <div className="di-mod-switch">
                    <Switch
                      checked={shown}
                      aria-label={tr("显示「{name}」", "Show {name}", { name: w.title })}
                      onChange={(e) => handleSetVisible(w.key, e.target.checked)}
                    />
                  </div>
                </div>

                {shown && (
                  <div className="di-mod-controls">
                    {w.supportedSpans.length > 1 && (
                      <div className="di-mod-ctrl-group">
                        <span className="di-mod-ctrl-label">{tr("尺寸", "Size")}</span>
                        <div className="di-seg" role="group" aria-label={tr("模块尺寸", "Widget size")}>
                          <button
                            type="button"
                            className="di-seg-opt"
                            data-active={item.span === "half" ? "true" : undefined}
                            onClick={() => handleSetSpan(item, "half")}
                          >
                            {tr("半宽", "Half")}
                          </button>
                          <button
                            type="button"
                            className="di-seg-opt"
                            data-active={item.span === "full" ? "true" : undefined}
                            onClick={() => handleSetSpan(item, "full")}
                          >
                            {tr("全宽", "Full")}
                          </button>
                        </div>
                      </div>
                    )}

                    {w.compactSpec && (
                      <div className="di-mod-ctrl-group">
                        <span className="di-mod-ctrl-label">{tr("收起态", "Pill")}</span>
                        <div className="di-seg" role="group" aria-label={tr("收起态固定位置", "Compact pill wing")}>
                          <button
                            type="button"
                            className="di-seg-opt"
                            data-active={item.pinnedSide === null ? "true" : undefined}
                            onClick={() => handleSetWing(w.key, null)}
                          >
                            {tr("不固定", "Off")}
                          </button>
                          <button
                            type="button"
                            className="di-seg-opt"
                            data-active={item.pinnedSide === "left" ? "true" : undefined}
                            onClick={() => handleSetWing(w.key, "left")}
                          >
                            {tr("左翼", "Left")}
                          </button>
                          <button
                            type="button"
                            className="di-seg-opt"
                            data-active={item.pinnedSide === "right" ? "true" : undefined}
                            onClick={() => handleSetWing(w.key, "right")}
                          >
                            {tr("右翼", "Right")}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="di-mod-ctrl-group">
                      <span className="di-mod-ctrl-label">{tr("展示", "Show")}</span>
                      <div className="di-seg" role="group" aria-label={tr("展示时机", "Visibility timing")}>
                        <button
                          type="button"
                          className="di-seg-opt"
                          data-active={!item.onlyWhenActive ? "true" : undefined}
                          onClick={() => handleSetOnlyActive(w.key, false)}
                        >
                          {tr("常驻", "Always")}
                        </button>
                        <button
                          type="button"
                          className="di-seg-opt"
                          data-active={item.onlyWhenActive ? "true" : undefined}
                          onClick={() => handleSetOnlyActive(w.key, true)}
                        >
                          {tr("仅活跃", "Active")}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
