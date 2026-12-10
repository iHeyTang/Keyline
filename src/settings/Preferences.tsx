import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentProfile, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  QUICK_ACTION_ROUTE_SPECS,
  QUICK_ACTION_SCENARIOS,
  formatSurfaceLabels,
  type QuickActionRoutingConfig,
  type QuickActionScenario,
} from "../../packages/agent/quick-action-routing.ts";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import "./preferences.css";

export function errorMessage(error: unknown) {
  return typeof error === "string" ? error : "操作失败，请重试。";
}

interface ContextPermissionStatus {
  supported: boolean;
  configured: boolean;
  enabled: boolean;
  holdDurationMs: number;
  accessibility: boolean;
  inputMonitoring: boolean;
}

interface QuickActionRoutingSnapshot {
  orgId: string | null;
  orgName: string;
  routing: QuickActionRoutingConfig;
  resolvedDefaultAgentId: string | null;
  resolvedActionAgents: Record<string, string | null>;
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
}

function formatAgentRuntimeLabel(agent: AgentProfile, providersById: Map<string, RuntimeProviderRecord>): string {
  const provider = providersById.get(agent.runtimeProviderId);
  const overrideModel = typeof agent.runtimeOverride?.model === "string" ? agent.runtimeOverride.model.trim() : "";
  const providerModel = typeof provider?.config?.model === "string" ? provider.config.model.trim() : "";
  const model = overrideModel || providerModel;
  const engineName = provider?.name ?? (agent.runtimeProviderId === "builtin" ? "内置 AI 服务" : agent.runtimeProviderId);
  return model ? `${engineName} · ${model}` : engineName;
}

function ContextStatus({ active, children }: { active: boolean; children: string }) {
  return <span className="context-settings-status" data-active={active}>{children}</span>;
}

export function ContextPreferences({
  onOpenPermissions,
}: {
  onOpenPermissions?: () => void;
} = {}) {
  const [permissions, setPermissions] = useState<ContextPermissionStatus | null>(null);
  const [holdDraft, setHoldDraft] = useState<string>();
  const statusRevision = useRef(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const [routingSnap, setRoutingSnap] = useState<QuickActionRoutingSnapshot | null>(null);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routingNotice, setRoutingNotice] = useState("");
  const [routingError, setRoutingError] = useState("");
  const [scenarioFilter, setScenarioFilter] = useState<QuickActionScenario | "all">("all");
  const noticeTimerRef = useRef<number | null>(null);

  const loadRouting = useCallback(() => {
    void invoke<QuickActionRoutingSnapshot>("agent_workspace_rpc", {
      method: "quick_action_routing_get",
      args: {},
    }).then((snap) => {
      setRoutingSnap(snap);
      setRoutingError("");
    }).catch((failure: unknown) => {
      setRoutingError(errorMessage(failure));
    });
  }, []);

  useEffect(() => {
    let current = true;
    const refresh = () => {
      const revision = ++statusRevision.current;
      void invoke<ContextPermissionStatus>("context_permission_status").then((value) => {
        if (current && revision === statusRevision.current) { setPermissions(value); setError(""); }
      }).catch((failure: unknown) => {
        if (current && revision === statusRevision.current) setError(errorMessage(failure));
      });
      loadRouting();
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      current = false;
      window.removeEventListener("focus", refresh);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, [loadRouting]);

  const flashRoutingNotice = useCallback((message: string) => {
    setRoutingNotice(message);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      setRoutingNotice("");
      noticeTimerRef.current = null;
    }, 1800);
  }, []);

  const updateRouting = useCallback(async (patch: {
    defaultAgentId?: string | null;
    actionAgents?: Record<string, string | null>;
    resetActionOverrides?: boolean;
  }) => {
    setRoutingBusy(true);
    setRoutingError("");
    try {
      const updated = await invoke<QuickActionRoutingSnapshot>("agent_workspace_rpc", {
        method: "quick_action_routing_update",
        args: patch,
      });
      setRoutingSnap(updated);
      flashRoutingNotice("已保存");
    } catch (failure) {
      setRoutingError(errorMessage(failure));
    } finally {
      setRoutingBusy(false);
    }
  }, [flashRoutingNotice]);

  const providersById = useMemo(
    () => new Map((routingSnap?.providers ?? []).map((p) => [p.id, p])),
    [routingSnap?.providers],
  );
  const agents = routingSnap?.agents ?? [];
  const defaultAgentId = routingSnap?.routing.defaultAgentId ?? routingSnap?.resolvedDefaultAgentId ?? "";
  const defaultAgent = useMemo(
    () => agents.find((a) => a.id === defaultAgentId) ?? agents[0] ?? null,
    [agents, defaultAgentId],
  );
  const overrideEntries = useMemo(
    () => Object.entries(routingSnap?.routing.actionAgents ?? {}).filter(([, v]) => Boolean(v)),
    [routingSnap?.routing.actionAgents],
  );
  const overrideCount = overrideEntries.length;
  const visibleSpecs = useMemo(
    () => (scenarioFilter === "all"
      ? QUICK_ACTION_ROUTE_SPECS
      : QUICK_ACTION_ROUTE_SPECS.filter((s) => s.scenario === scenarioFilter)),
    [scenarioFilter],
  );
  const scenarioOverrideCount = useMemo(() => {
    const map = new Map<QuickActionScenario, number>();
    const assigned = routingSnap?.routing.actionAgents ?? {};
    for (const spec of QUICK_ACTION_ROUTE_SPECS) {
      if (assigned[spec.id]) {
        map.set(spec.scenario, (map.get(spec.scenario) ?? 0) + 1);
      }
    }
    return map;
  }, [routingSnap?.routing.actionAgents]);

  async function updateGesture(change: { enabled: boolean } | { holdDurationMs: number }) {
    setBusy(true);
    setError("");
    try {
      const command = "enabled" in change ? "set_context_enabled" : "set_context_hold_duration";
      const updated = await invoke<ContextPermissionStatus>(command, change);
      statusRevision.current++;
      setPermissions(updated);
      if ("holdDurationMs" in change) setHoldDraft(undefined);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const isMac = navigator.platform.toLowerCase().includes("mac");
  return (
    <section className="settings-page" aria-labelledby="context-settings-heading">
      <SettingsHeading
        id="context-settings-heading"
        title="随境面板与快捷承接"
        description="为随境面板、截屏浮条与闪派快答指定承接智能体，直接使用该智能体绑定的执行引擎与模型。"
      />

      <SettingsGroup
        title="智能体承接"
        actions={
          <div className="settings-inline-controls">
            {routingNotice && <span className="settings-saved" role="status">{routingNotice}</span>}
            {routingSnap && (
              <span className="context-routing-org-badge" title="当前生效组织">
                {routingSnap.orgName}
              </span>
            )}
          </div>
        }
      >
        {routingSnap ? (
          agents.length > 0 ? (
            <SettingsRow
              label="默认承接智能体"
              htmlFor="context-default-agent"
              tooltip="新建组织后会自动绑定第一个创建的智能体；随境面板、截屏浮条与闪派快答默认由该智能体承接执行。"
              description={
                defaultAgent
                  ? `当前引擎：${formatAgentRuntimeLabel(defaultAgent, providersById)}`
                  : "未选择智能体"
              }
            >
              <SettingsSelect
                id="context-default-agent"
                disabled={routingBusy}
                value={defaultAgent?.id ?? ""}
                selectedLabel={defaultAgent?.name ?? "选择智能体"}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (nextId) void updateRouting({ defaultAgentId: nextId });
                }}
              >
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}（{formatAgentRuntimeLabel(agent, providersById)}）
                  </option>
                ))}
              </SettingsSelect>
            </SettingsRow>
          ) : (
            <SettingsRow
              label="默认承接智能体"
              description="当前组织尚未创建智能体。前往指挥台创建第一个智能体后，将自动设为默认承接。"
            >
              <ContextStatus active={false}>待创建</ContextStatus>
            </SettingsRow>
          )
        ) : !routingError ? (
          <SettingsRow label="默认承接智能体">
            <span className="context-settings-status">读取中…</span>
          </SettingsRow>
        ) : null}
      </SettingsGroup>

      {routingSnap && agents.length > 0 && (
        <SettingsGroup
          title="按场景与快捷操作单独指定"
          className="context-routing-matrix"
          actions={
            <div className="settings-inline-controls">
              {overrideCount > 0 && (
                <>
                  <span className="context-settings-status">已单独指定 {overrideCount} 项</span>
                  <Button
                    variant="text"
                    disabled={routingBusy}
                    onClick={() => { void updateRouting({ resetActionOverrides: true }); }}
                  >
                    全部跟随默认
                  </Button>
                </>
              )}
            </div>
          }
        >
          <div className="context-routing-tabs" role="tablist" aria-label="快捷操作场景筛选">
            <button
              type="button"
              role="tab"
              aria-selected={scenarioFilter === "all"}
              className="context-routing-tab"
              onClick={() => setScenarioFilter("all")}
            >
              全部
              <span className="context-routing-tab-count">{QUICK_ACTION_ROUTE_SPECS.length}</span>
            </button>
            {QUICK_ACTION_SCENARIOS.map((sc) => {
              const customCount = scenarioOverrideCount.get(sc.id) ?? 0;
              return (
                <button
                  key={sc.id}
                  type="button"
                  role="tab"
                  aria-selected={scenarioFilter === sc.id}
                  className="context-routing-tab"
                  title={sc.description}
                  onClick={() => setScenarioFilter(sc.id)}
                >
                  {sc.label}
                  {customCount > 0 && (
                    <span className="context-routing-tab-dot" title={`已自定义 ${customCount} 项`}>
                      {customCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {visibleSpecs.map((spec) => {
            const explicitId = routingSnap.routing.actionAgents[spec.id] ?? "";
            const assignedAgent = explicitId ? agents.find((a) => a.id === explicitId) : null;
            const followLabel = defaultAgent ? `跟随默认（${defaultAgent.name}）` : "跟随默认";
            return (
              <SettingsRow
                key={spec.id}
                label={spec.label}
                htmlFor={`context-route-${spec.id}`}
                description={`${formatSurfaceLabels(spec.surfaces)} · ${spec.description}`}
                className="context-routing-action-row"
              >
                <SettingsSelect
                  id={`context-route-${spec.id}`}
                  disabled={routingBusy}
                  value={explicitId}
                  selectedLabel={assignedAgent ? assignedAgent.name : followLabel}
                  onChange={(event) => {
                    const val = event.target.value;
                    void updateRouting({
                      actionAgents: { [spec.id]: val ? val : null },
                    });
                  }}
                >
                  <option value="">{followLabel}</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}（{formatAgentRuntimeLabel(agent, providersById)}）
                    </option>
                  ))}
                </SettingsSelect>
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}
      {routingError && <p className="settings-error keyline-error-text" role="alert">{routingError}</p>}

      {permissions ? (
        <>
          <SettingsGroup title="唤出手势">
            <SettingsRow label="启用右键长按" htmlFor="context-enabled"
              tooltip="按住鼠标右键，打开与所在应用、区域或所选文字相关的操作。">
              <SettingsSwitch id="context-enabled" disabled={busy || !permissions.supported}
                checked={permissions.configured} onChange={(event) => { void updateGesture({ enabled: event.target.checked }); }} />
            </SettingsRow>
            <SettingsRow label="长按时长" htmlFor="context-hold-duration"
              tooltip="按住右键多久后打开面板（支持 120–1500 毫秒，默认 200 毫秒）。">
              <form className="settings-inline-controls" onSubmit={(event) => {
                event.preventDefault();
                if (!busy && holdDraft !== undefined) {
                  const clamped = Math.min(1500, Math.max(120, Math.round(Number(holdDraft))));
                  void updateGesture({ holdDurationMs: clamped });
                }
              }}>
                {[150, 200, 350].map((presetMs) => (
                  <Button
                    key={presetMs}
                    variant={permissions.holdDurationMs === presetMs && holdDraft === undefined ? "filled" : "capsule"}
                    size="small"
                    type="button"
                    disabled={busy || !permissions.supported}
                    onClick={() => {
                      setHoldDraft(undefined);
                      void updateGesture({ holdDurationMs: presetMs });
                    }}
                  >
                    {presetMs}ms
                  </Button>
                ))}
                <SettingsInput id="context-hold-duration" type="number" min={120} max={1500} step={10} required
                  aria-describedby="context-hold-unit" className="context-hold-input"
                  disabled={busy || !permissions.supported} value={holdDraft ?? permissions.holdDurationMs}
                  onChange={(event) => {
                    const value = event.target.value;
                    setHoldDraft(value === String(permissions.holdDurationMs) ? undefined : value);
                  }} />
                <span className="context-settings-status" id="context-hold-unit">毫秒</span>
                {holdDraft !== undefined && (
                  <Button variant="capsule" type="submit" disabled={busy}>保存</Button>
                )}
              </form>
            </SettingsRow>
            <SettingsRow label="手势状态">
              <ContextStatus active={permissions.enabled}>{permissions.supported
                ? permissions.enabled ? "已就绪" : permissions.configured ? "未就绪" : "已关闭"
                : "当前平台不可用"}</ContextStatus>
            </SettingsRow>
          </SettingsGroup>
          {isMac && (
            <SettingsGroup title="所需系统权限">
              <SettingsRow
                label="辅助功能与输入监控"
                tooltip="随境面板需要辅助功能（读取选区）和输入监控（右键长按手势）；所有权限可在「系统权限」中统一管理。"
              >
                <div className="settings-inline-controls">
                  <ContextStatus active={permissions.accessibility && permissions.inputMonitoring}>
                    {permissions.accessibility && permissions.inputMonitoring
                      ? "已就绪"
                      : !permissions.accessibility && !permissions.inputMonitoring
                        ? "均未授权"
                        : !permissions.accessibility
                          ? "缺少辅助功能"
                          : "缺少输入监控"}
                  </ContextStatus>
                  {onOpenPermissions ? (
                    <Button variant="capsule" onClick={onOpenPermissions}>
                      管理权限
                    </Button>
                  ) : (!permissions.accessibility || !permissions.inputMonitoring) ? (
                    <Button variant="capsule" onClick={() => {
                      void invoke("open_context_permissions").catch((failure: unknown) => { setError(errorMessage(failure)); });
                    }}>
                      前往设置 ↗
                    </Button>
                  ) : null}
                </div>
              </SettingsRow>
            </SettingsGroup>
          )}
        </>
      ) : !error && <p className="settings-note" role="status">正在读取手势状态…</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
