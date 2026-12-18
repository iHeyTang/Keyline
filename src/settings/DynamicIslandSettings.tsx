import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginIslandSnapshotResponse, PluginRuntimeEvent } from "../../packages/agent/plugins/types.ts";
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
  reconcileIslandLayout,
  toggleCompactWingPin,
  type DynamicIslandLayoutConfig,
  type DynamicIslandSettingsRecord,
  type ReconciledIslandWidgetItem,
  type UnifiedIslandWidget,
} from "../panels/dynamic-island-model";
import { useI18n } from "../shared/i18n";
import { SettingsInfoTip } from "./controls";
import "./dynamic-island-settings.css";

const HOVER_DELAY_PRESETS = [150, 220, 350] as const;
const WIDTH_PRESETS = [460, 520, 580] as const;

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
  const [statusNotice, setStatusNotice] = useState("");
  const [error, setError] = useState("");
  const mountedRef = useRef(true);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const noticeTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((message: string, durationMs = 1800) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setStatusNotice(message);
    if (message) {
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setStatusNotice((curr) => (curr === message ? "" : curr));
      }, durationMs);
    }
  }, []);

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

  useEffect(() => {
    mountedRef.current = true;
    void loadPluginWidgets();
    if (isTauri()) {
      void invoke<DynamicIslandSettingsRecord>("dynamic_island_settings")
        .then((loaded) => {
          if (!mountedRef.current || !loaded) return;
          setSettings({
            ...defaultDynamicIslandSettings(),
            ...loaded,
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
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      unlisteners.forEach((fn) => fn());
    };
  }, [loadPluginWidgets]);

  const persist = useCallback(async (next: DynamicIslandSettingsRecord, notice?: string) => {
    const normalized: DynamicIslandSettingsRecord = {
      ...next,
      hoverDelayMs: clampIslandHoverDelayMs(next.hoverDelayMs),
      expandedWidth: clampIslandExpandedWidth(next.expandedWidth),
      layout: normalizeDynamicIslandLayout(next.layout),
    };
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

  const handleStep = (key: string, delta: -1 | 1) => {
    const order = [...reconciled.config.order];
    const idx = order.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= order.length) return;
    const [item] = order.splice(idx, 1);
    order.splice(target, 0, item!);
    updateLayout({ ...reconciled.config, order });
  };

  const handleToggleSpan = (item: ReconciledIslandWidgetItem) => {
    if (item.widget.supportedSpans.length < 2) return;
    const nextSpan = item.span === "full" ? "half" : "full";
    updateLayout({
      ...reconciled.config,
      spans: { ...reconciled.config.spans, [item.widget.key]: nextSpan },
    });
  };

  const handleToggleHidden = (key: string) => {
    const set = new Set(reconciled.config.hidden);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    updateLayout({ ...reconciled.config, hidden: [...set] });
  };

  const handleToggleOnlyActive = (key: string) => {
    const set = new Set(reconciled.config.onlyWhenActive);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    updateLayout({ ...reconciled.config, onlyWhenActive: [...set] });
  };

  const handleToggleWing = (key: string, side: "left" | "right") => {
    const current = reconciled.config.compactLeft.includes(key)
      ? "left"
      : reconciled.config.compactRight.includes(key)
        ? "right"
        : null;
    updateLayout(toggleCompactWingPin(reconciled.config, key, current === side ? null : side));
  };

  const pluginWidgetCount = pluginSnap.widgets?.length ?? 0;

  return (
    <div className="di-settings">
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>{tr("常驻与交互", "Presence & Interaction")}</h3>
          {statusNotice && <span className="pp-set-hint">{statusNotice}</span>}
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-visible">{tr("显示灵动岛", "Show Dynamic Island")}</label>
              <SettingsInfoTip content={tr("贴合顶部刘海（或屏幕顶部居中）常驻展示全局额度、伙伴动态、提醒及插件扩展组件，与桌面宠物独立共存。", "Hugs the macOS notch (or top-center on non-notch displays) for live quotas, partner updates, alerts, and plugin widgets. Coexists independently with Desktop Pet.")} />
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
              <label className="pp-set-label" htmlFor="dynamic-island-hover">{tr("悬停刘海自动展开", "Expand on notch hover")}</label>
              <SettingsInfoTip content={tr("开启后将鼠标停留在灵动岛上片刻即自动展开，移出后平滑收起；关闭时需点击展开。", "Hovering briefly over the notch expands the panel automatically and collapses when leaving. Turn off to expand by click only.")} />
            </div>
            <div className="pp-set-control di-set-inline">
              {settings.hoverToExpand && (
                <div className="di-chip-group" role="group" aria-label={tr("悬停延迟", "Hover delay")}>
                  {HOVER_DELAY_PRESETS.map((ms) => (
                    <button
                      key={ms}
                      type="button"
                      className="pp-mofli-chip"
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
                aria-label={tr("悬停刘海自动展开", "Expand on notch hover")}
                onChange={(e) => void persist({ ...settings, hoverToExpand: e.target.checked })}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-alerts">{tr("在灵动岛弹出提醒", "Show alerts in Dynamic Island")}</label>
              <SettingsInfoTip content={tr("开启后待拍板审批、任务完成和插件提醒会从灵动岛轻盈滑出；与桌宠同时开启时可在「通知与提醒」设置主次路由。", "Approvals, completions, and plugin alerts slide out from the island. Configure priority between Island and Desktop Pet in Notifications.")} />
            </div>
            <div className="pp-set-control di-set-inline">
              {onOpenNotifications && (
                <Button variant="text" size="small" onClick={onOpenNotifications}>
                  {tr("提醒路由 →", "Alert Routing →")}
                </Button>
              )}
              <Switch
                id="dynamic-island-alerts"
                checked={settings.alertsEnabled}
                aria-label={tr("在灵动岛弹出提醒", "Show alerts in Dynamic Island")}
                onChange={(e) => void persist({ ...settings, alertsEnabled: e.target.checked })}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="dynamic-island-follow-display">{tr("多屏时跟随鼠标所在显示器", "Follow cursor display on multi-monitor")}</label>
              <SettingsInfoTip content={tr("关闭时固定吸附在主屏（MacBook 内置刘海屏）；开启后鼠标跨屏移动时灵动岛会实时跟随到当前显示器顶部居中，并自动适配有无刘海。", "Pins to the primary/notch screen when off. When on, automatically follows your cursor across displays and adapts notch vs non-notch bar height.")} />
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
              <div className="di-chip-group" role="group" aria-label={tr("展开宽度预设", "Expanded width presets")}>
                {WIDTH_PRESETS.map((w) => (
                  <button
                    key={w}
                    type="button"
                    className="pp-mofli-chip"
                    data-active={settings.expandedWidth === w ? "true" : undefined}
                    onClick={() => void persist({ ...settings, expandedWidth: w })}
                  >
                    {w}px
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
        </div>
        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </div>

      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <div>
            <h3>{tr("模块布局与插件扩展", "Module Layout & Plugin Widgets")}</h3>
            <p className="di-section-desc">
              {tr(
                "本体内置模块与已注册的插件组件共用 2 列网格布局；你也可以直接在灵动岛展开后点「布局」原地拖拽排序。收起态左右翼每侧最多固定 2 个微标。",
                "Built-in modules and plugin widgets share one 2-column grid. You can also drag-reorder directly inside the expanded island via “Layout”. Compact wings hold up to 2 indicators per side.",
              )}
            </p>
          </div>
          <div className="di-set-inline">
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
              {tr("重置默认", "Reset Default")}
            </Button>
          </div>
        </div>

        <div className="di-layout-list">
          {reconciled.items.map((item, idx) => {
            const w = item.widget;
            return (
              <div
                key={w.key}
                className="di-layout-row"
                data-hidden={item.hidden ? "true" : undefined}
              >
                <div className="di-layout-meta">
                  <div className="di-layout-title-line">
                    <span className="di-layout-title">{w.title}</span>
                    <span className="di-layout-badge" data-source={w.source}>
                      {w.source === "builtin" ? tr("本体内置", "Built-in") : (w.pluginName || w.pluginSlug)}
                    </span>
                    {w.expandedUi && (
                      <span className="di-layout-badge">
                        {w.expandedUi === "template" ? tr("声明式卡片", "Template") : w.expandedUi === "a2ui" ? "A2UI" : "WebView"}
                      </span>
                    )}
                  </div>
                  {w.description && <div className="di-layout-sub">{w.description}</div>}
                </div>

                <div className="di-layout-actions">
                  <button
                    type="button"
                    className="pp-mofli-chip"
                    disabled={idx === 0}
                    title={tr("上移", "Move up")}
                    onClick={() => handleStep(w.key, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="pp-mofli-chip"
                    disabled={idx === reconciled.items.length - 1}
                    title={tr("下移", "Move down")}
                    onClick={() => handleStep(w.key, 1)}
                  >
                    ↓
                  </button>
                  {w.supportedSpans.length > 1 && (
                    <button
                      type="button"
                      className="pp-mofli-chip"
                      data-active={item.span === "full" ? "true" : undefined}
                      onClick={() => handleToggleSpan(item)}
                    >
                      {item.span === "full" ? tr("全宽 (2列)", "Full (2 col)") : tr("半宽 (1列)", "Half (1 col)")}
                    </button>
                  )}
                  {w.compactSpec && (
                    <>
                      <button
                        type="button"
                        className="pp-mofli-chip"
                        data-active={item.pinnedSide === "left" ? "true" : undefined}
                        onClick={() => handleToggleWing(w.key, "left")}
                      >
                        {tr("收起·左翼", "Left Wing")}
                      </button>
                      <button
                        type="button"
                        className="pp-mofli-chip"
                        data-active={item.pinnedSide === "right" ? "true" : undefined}
                        onClick={() => handleToggleWing(w.key, "right")}
                      >
                        {tr("收起·右翼", "Right Wing")}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="pp-mofli-chip"
                    data-active={item.onlyWhenActive ? "true" : undefined}
                    onClick={() => handleToggleOnlyActive(w.key)}
                  >
                    {item.onlyWhenActive ? tr("仅活跃显示", "Active Only") : tr("常驻展开", "Always")}
                  </button>
                  <button
                    type="button"
                    className="pp-mofli-chip"
                    data-active={!item.hidden ? "true" : undefined}
                    onClick={() => handleToggleHidden(w.key)}
                  >
                    {item.hidden ? tr("已隐藏", "Hidden") : tr("已显示", "Shown")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
