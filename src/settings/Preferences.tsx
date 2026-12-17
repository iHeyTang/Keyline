import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfile,
  QuickAction,
  RuntimeProviderRecord,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import type { QuickActionRoutingConfig } from "../../packages/agent/quick-action-routing.ts";
import { Button } from "../../packages/ui/index.js";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { isQuickActionVisibleInFlash } from "../shared/context-quick-actions";
import {
  formatShortcutAcceptsLabel,
  formatShortcutExtensionsChip,
} from "../panels/automation-view-model";
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { tr as trCurrent, useI18n } from "../shared/i18n";
import "./preferences.css";

export function errorMessage(error: unknown) {
  return typeof error === "string" ? error : trCurrent("操作失败，请重试。", "Action failed. Please try again.");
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

type LauncherBinding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface LauncherShortcutSnapshot {
  binding: LauncherBinding;
  ready: boolean;
  fallback?: string | null;
}

interface ScreenshotShortcutSnapshot {
  enabled: boolean;
  accelerator: string;
  ready: boolean;
}

const KEY_SYMBOLS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

function acceleratorKeys(accelerator: string, isMac: boolean): string[] {
  return accelerator.split("+").map((piece) => {
    if (piece === "Super") return isMac ? "Command" : "Windows";
    if (piece === "Alt" && isMac) return "Option";
    if (piece === "Ctrl" && isMac) return "Control";
    if (piece === "Space") return trCurrent("空格", "Space");
    return KEY_SYMBOLS[piece] ?? piece.replace(/^(?:Key([A-Z])|Digit([0-9]))$/, "$1$2");
  });
}

function formatAgentRuntimeLabel(agent: AgentProfile, providersById: Map<string, RuntimeProviderRecord>): string {
  const provider = providersById.get(agent.runtimeProviderId);
  const overrideModel = typeof agent.runtimeOverride?.model === "string" ? agent.runtimeOverride.model.trim() : "";
  const providerModel = typeof provider?.config?.model === "string" ? provider.config.model.trim() : "";
  const model = overrideModel || providerModel;
  const engineName = provider?.name
    ?? (agent.runtimeProviderId === "builtin" ? trCurrent("内置 AI 服务", "Built-in AI Service") : agent.runtimeProviderId);
  return model ? `${engineName} · ${model}` : engineName;
}

function ContextStatus({ active, children }: { active: boolean; children: string }) {
  return <span className="context-settings-status" data-active={active}>{children}</span>;
}

export function ContextPreferences({
  onOpenPermissions,
  onOpenShortcuts,
  onOpenShortcutKeys,
  onContentVisibilityChanged,
}: {
  onOpenPermissions?: () => void;
  onOpenShortcuts?: () => void;
  onOpenShortcutKeys?: () => void;
  onContentVisibilityChanged?: () => void;
} = {}) {
  const { tr } = useI18n();
  const [permissions, setPermissions] = useState<ContextPermissionStatus | null>(null);
  const [holdDraft, setHoldDraft] = useState<string>();
  const statusRevision = useRef(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const [routingSnap, setRoutingSnap] = useState<QuickActionRoutingSnapshot | null>(null);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routingNotice, setRoutingNotice] = useState("");
  const [routingError, setRoutingError] = useState("");
  const noticeTimerRef = useRef<number | null>(null);

  const [contentTab, setContentTab] = useState<"shortcuts" | "tools">("shortcuts");
  const [quickActions, setQuickActions] = useState<QuickAction[]>([]);
  const [tools, setTools] = useState<ToolRegistryRecord[]>([]);
  const [contentLoaded, setContentLoaded] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [contentError, setContentError] = useState("");

  const [launcherShortcut, setLauncherShortcut] = useState<LauncherShortcutSnapshot | null>(null);
  const [shotShortcut, setShotShortcut] = useState<ScreenshotShortcutSnapshot | null>(null);

  const loadRoutingAndContent = useCallback(() => {
    void invoke<QuickActionRoutingSnapshot>("agent_workspace_rpc", {
      method: "quick_action_routing_get",
      args: {},
    }).then((snap) => {
      setRoutingSnap(snap);
      setRoutingError("");
    }).catch((failure: unknown) => {
      setRoutingError(errorMessage(failure));
    });

    void Promise.all([
      invoke<QuickAction[]>("agent_workspace_rpc", { method: "quick_actions_list", args: {} }).catch(() => null),
      invoke<ToolRegistryRecord[]>("agent_workspace_rpc", { method: "tools_list", args: {} }).catch(() => null),
      invoke<LauncherShortcutSnapshot>("launcher_shortcut_settings").catch(() => null),
      invoke<ScreenshotShortcutSnapshot>("screenshot_shortcut_settings").catch(() => null),
    ]).then(([qaList, toolList, launcherSnap, shotSnap]) => {
      if (Array.isArray(qaList)) setQuickActions(qaList);
      if (Array.isArray(toolList)) setTools(toolList);
      if (launcherSnap) setLauncherShortcut(launcherSnap);
      if (shotSnap) setShotShortcut(shotSnap);
      setContentLoaded(true);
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
      loadRoutingAndContent();
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      current = false;
      window.removeEventListener("focus", refresh);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, [loadRoutingAndContent]);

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
      flashRoutingNotice(tr("已保存", "Saved"));
    } catch (failure) {
      setRoutingError(errorMessage(failure));
    } finally {
      setRoutingBusy(false);
    }
  }, [flashRoutingNotice, tr]);

  const providersById = useMemo(
    () => new Map((routingSnap?.providers ?? []).map((p) => [p.id, p])),
    [routingSnap?.providers],
  );
  const agents = routingSnap?.agents ?? [];
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const defaultAgentId = routingSnap?.routing.defaultAgentId ?? routingSnap?.resolvedDefaultAgentId ?? "";
  const defaultAgent = useMemo(
    () => agents.find((a) => a.id === defaultAgentId) ?? agents[0] ?? null,
    [agents, defaultAgentId],
  );

  const promptShortcuts = useMemo(
    () => quickActions.filter((qa) => qa.kind === "agent_prompt" && Boolean(qa.promptTemplate?.trim())),
    [quickActions],
  );
  const enabledTools = useMemo(
    () => tools.filter((tool) => tool.enabled),
    [tools],
  );
  const visibleShortcutCount = useMemo(
    () => promptShortcuts.filter((qa) => isQuickActionVisibleInFlash(qa)).length,
    [promptShortcuts],
  );
  const visibleToolCount = useMemo(
    () => enabledTools.filter((tool) => tool.showInLauncher).length,
    [enabledTools],
  );

  const handleToggleShortcutVisibility = useCallback(async (qa: QuickAction, nextVisible: boolean) => {
    setTogglingId(qa.id);
    setContentError("");
    setQuickActions((prev) => prev.map((item) => (
      item.id === qa.id ? { ...item, showInContext: nextVisible, showInLauncher: nextVisible } : item
    )));
    try {
      const saved = await invoke<QuickAction>("agent_workspace_rpc", {
        method: "quick_action_upsert",
        args: {
          id: qa.id,
          title: qa.title,
          description: qa.description,
          kind: qa.kind,
          ...(qa.slashSlug ? { slashSlug: qa.slashSlug } : {}),
          ...(qa.defaultMode ? { defaultMode: qa.defaultMode } : {}),
          ...(qa.agentId ? { agentId: qa.agentId } : {}),
          ...(qa.channelId ? { channelId: qa.channelId } : {}),
          ...(qa.promptTemplate ? { promptTemplate: qa.promptTemplate } : {}),
          autoSend: qa.autoSend,
          ...(qa.extensionId ? { extensionId: qa.extensionId } : {}),
          openInWindow: qa.openInWindow,
          ...(qa.transform ? { transform: qa.transform } : {}),
          showInLauncher: nextVisible,
          showInContext: nextVisible,
          acceptsInput: qa.acceptsInput,
          ...(qa.acceptExtensions ? { acceptExtensions: qa.acceptExtensions } : {}),
          pinned: qa.pinned,
          sortOrder: qa.sortOrder,
        },
      });
      setQuickActions((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
      onContentVisibilityChanged?.();
    } catch (failure) {
      setQuickActions((prev) => prev.map((item) => (item.id === qa.id ? qa : item)));
      setContentError(errorMessage(failure));
    } finally {
      setTogglingId((curr) => (curr === qa.id ? null : curr));
    }
  }, [onContentVisibilityChanged]);

  const handleToggleToolVisibility = useCallback(async (tool: ToolRegistryRecord, nextVisible: boolean) => {
    setTogglingId(tool.id);
    setContentError("");
    setTools((prev) => prev.map((item) => (
      item.id === tool.id ? { ...item, showInLauncher: nextVisible } : item
    )));
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_launcher",
        args: { id: tool.id, showInLauncher: nextVisible },
      });
      onContentVisibilityChanged?.();
    } catch (failure) {
      setTools((prev) => prev.map((item) => (item.id === tool.id ? tool : item)));
      setContentError(errorMessage(failure));
    } finally {
      setTogglingId((curr) => (curr === tool.id ? null : curr));
    }
  }, [onContentVisibilityChanged]);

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
        title={tr("闪派", "Quick Dispatch")}
        description={tr(
          "随时随地不离开当前窗口呼出 Keyline，包含右键闪派、截屏闪派与浮窗闪派三种形态。",
          "Summon Keyline from anywhere without leaving your current window—via Right-Click Dispatch, Screenshot Dispatch, or Launcher Dispatch.",
        )}
      />

      <SettingsGroup
        title={tr("默认承接", "Default Routing")}
        actions={
          <div className="settings-inline-controls">
            {routingNotice && <span className="settings-saved" role="status">{routingNotice}</span>}
            {routingSnap && (
              <span className="context-routing-org-badge" title={tr("当前生效组织", "Active organization")}>
                {routingSnap.orgName}
              </span>
            )}
          </div>
        }
      >
        {routingSnap ? (
          agents.length > 0 ? (
            <SettingsRow
              label={tr("默认承接伙伴", "Default Partner")}
              htmlFor="context-default-agent"
              tooltip={tr(
                "右键闪派、截屏闪派与浮窗闪派默认由该伙伴承接执行，并直接使用该伙伴绑定的引擎与模型。",
                "Right-Click Dispatch, Screenshot Dispatch, and Launcher Dispatch are handled by this Partner by default, using its bound runtime and model.",
              )}
              description={
                defaultAgent
                  ? tr("当前引擎：{runtime}", "Current runtime: {runtime}", {
                    runtime: formatAgentRuntimeLabel(defaultAgent, providersById),
                  })
                  : tr("未选择伙伴", "No Partner selected")
              }
            >
              <SettingsSelect
                id="context-default-agent"
                disabled={routingBusy}
                value={defaultAgent?.id ?? ""}
                selectedLabel={defaultAgent?.name ?? tr("选择伙伴", "Select Partner")}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (nextId) void updateRouting({ defaultAgentId: nextId });
                }}
              >
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {tr("{name}（{runtime}）", "{name} ({runtime})", {
                      name: agent.name,
                      runtime: formatAgentRuntimeLabel(agent, providersById),
                    })}
                  </option>
                ))}
              </SettingsSelect>
            </SettingsRow>
          ) : (
            <SettingsRow
              label={tr("默认承接伙伴", "Default Partner")}
              description={tr(
                "当前组织尚未创建伙伴。创建第一位伙伴后，将自动设为默认承接。",
                "No Partners have been created in the current organization yet. The first Partner you create will become the default.",
              )}
            >
              <ContextStatus active={false}>{tr("待创建", "Not Created")}</ContextStatus>
            </SettingsRow>
          )
        ) : !routingError ? (
          <SettingsRow label={tr("默认承接伙伴", "Default Partner")}>
            <span className="context-settings-status">{tr("读取中…", "Loading…")}</span>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      {routingError && <p className="settings-error keyline-error-text" role="alert">{routingError}</p>}

      <SettingsGroup
        title={tr("闪派中显示的内容", "Shown in Quick Dispatch")}
        actions={onOpenShortcuts ? (
          <Button variant="text" size="small" onClick={onOpenShortcuts}>
            {tr("管理指令与提示词 →", "Manage Actions & Prompts →")}
          </Button>
        ) : undefined}
      >
        <div className="context-routing-tabs" role="tablist" aria-label={tr("闪派内容分类", "Quick Dispatch content categories")}>
          <button
            type="button"
            role="tab"
            className="context-routing-tab"
            aria-selected={contentTab === "shortcuts"}
            onClick={() => setContentTab("shortcuts")}
          >
            <span>{tr("快捷指令", "Quick Actions")}</span>
            <span className="context-routing-tab-count">
              {visibleShortcutCount}/{promptShortcuts.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            className="context-routing-tab"
            aria-selected={contentTab === "tools"}
            onClick={() => setContentTab("tools")}
          >
            <span>{tr("小工具", "Micro-Tools")}</span>
            <span className="context-routing-tab-count">
              {visibleToolCount}/{enabledTools.length}
            </span>
          </button>
        </div>

        {!contentLoaded ? (
          <SettingsRow label={tr("读取中…", "Loading…")}>
            <span className="context-settings-status">{tr("正在加载", "Loading")}</span>
          </SettingsRow>
        ) : contentTab === "shortcuts" ? (
          promptShortcuts.length === 0 ? (
            <div className="flash-content-empty">
              {tr("暂无快捷指令，可在「工具 → 快捷指令」中新建。", "No Quick Actions yet. Create one in Tools → Quick Actions.")}
            </div>
          ) : (
            promptShortcuts.map((qa) => {
              const visible = isQuickActionVisibleInFlash(qa);
              const typeLabel = formatShortcutAcceptsLabel(qa.acceptsInput);
              const extChip = qa.acceptsInput === "file" ? formatShortcutExtensionsChip(qa.acceptExtensions) : "";
              const boundAgent = qa.agentId ? agentsById.get(qa.agentId) : undefined;
              const metaParts = [typeLabel, extChip, boundAgent?.name].filter(Boolean);
              return (
                <SettingsRow
                  key={qa.id}
                  label={qa.title}
                  description={metaParts.join(" · ")}
                >
                  <SettingsSwitch
                    checked={visible}
                    disabled={togglingId === qa.id}
                    aria-label={tr("在闪派中显示 {title}", "Show {title} in Quick Dispatch", { title: qa.title })}
                    onChange={(event) => { void handleToggleShortcutVisibility(qa, event.target.checked); }}
                  />
                </SettingsRow>
              );
            })
          )
        ) : (
          enabledTools.length === 0 ? (
            <div className="flash-content-empty">{tr("暂无已启用的小工具。", "No enabled Micro-Tools.")}</div>
          ) : (
            enabledTools.map((tool) => (
              <SettingsRow
                key={tool.id}
                label={tool.title}
                description={tool.description?.trim() || (tool.sourceKind === "builtin" ? tr("内置小工具", "Built-in Micro-Tool") : tr("自定义小工具", "Custom Micro-Tool"))}
              >
                <SettingsSwitch
                  checked={tool.showInLauncher}
                  disabled={togglingId === tool.id}
                  aria-label={tr("在闪派中显示 {title}", "Show {title} in Quick Dispatch", { title: tool.title })}
                  onChange={(event) => { void handleToggleToolVisibility(tool, event.target.checked); }}
                />
              </SettingsRow>
            ))
          )
        )}
      </SettingsGroup>
      {contentError && <p className="settings-error keyline-error-text" role="alert">{contentError}</p>}

      <SettingsGroup title={tr("三种闪派形态", "Quick Dispatch Modes")}>
        <SettingsRow
          label={tr("浮窗闪派", "Launcher Dispatch")}
          description={tr(
            "全局快捷键呼出闪派浮窗，随时快问快答或调用指令与小工具。",
            "Use a global hotkey to summon the Launcher for quick questions, Quick Actions, and Micro-Tools.",
          )}
        >
          <div className="settings-inline-controls flash-mode-keys">
            {launcherShortcut && (
              launcherShortcut.fallback ? (
                <ShortcutKeys keys={acceleratorKeys(launcherShortcut.fallback, isMac)} />
              ) : launcherShortcut.binding.kind === "doubleCommand" ? (
                <span className="settings-inline-controls shortcut-settings-gesture">
                  {tr("双击", "Double-press")} <ShortcutKeys keys={["Command"]} />
                </span>
              ) : (
                <ShortcutKeys keys={acceleratorKeys(launcherShortcut.binding.accelerator, isMac)} />
              )
            )}
            {onOpenShortcutKeys && (
              <Button variant="capsule" size="small" onClick={onOpenShortcutKeys}>
                {tr("修改", "Edit")}
              </Button>
            )}
          </div>
        </SettingsRow>

        <SettingsRow
          label={tr("截屏闪派", "Screenshot Dispatch")}
          description={tr(
            "框选屏幕任意区域，在截图旁直接识字、翻译、解释界面或追问。",
            "Select any area of your screen to run OCR, translate, explain UI, or ask follow-up questions right beside the capture.",
          )}
        >
          <div className="settings-inline-controls flash-mode-keys">
            {shotShortcut ? (
              shotShortcut.enabled ? (
                <ShortcutKeys keys={acceleratorKeys(shotShortcut.accelerator, isMac)} />
              ) : (
                <ContextStatus active={false}>{tr("已关闭", "Off")}</ContextStatus>
              )
            ) : null}
            {onOpenShortcutKeys && (
              <Button variant="capsule" size="small" onClick={onOpenShortcutKeys}>
                {tr("修改", "Edit")}
              </Button>
            )}
          </div>
        </SettingsRow>

        {permissions ? (
          <>
            <SettingsRow
              label={tr("右键闪派", "Right-Click Dispatch")}
              htmlFor="context-enabled"
              description={tr(
                "在任意应用选中文本、图片、文件或文件夹后，长按鼠标右键唤出闪派菜单。",
                "Select text, images, files, or folders in any app, then press and hold the right mouse button to open the Quick Dispatch menu.",
              )}
            >
              <SettingsSwitch
                id="context-enabled"
                disabled={busy || !permissions.supported}
                checked={permissions.configured}
                onChange={(event) => { void updateGesture({ enabled: event.target.checked }); }}
              />
            </SettingsRow>
            <SettingsRow
              label={tr("右键长按时长", "Right-Click Hold Duration")}
              htmlFor="context-hold-duration"
              tooltip={tr(
                "按住右键多久后打开右键闪派（支持 120–1500 毫秒，默认 200 毫秒）。",
                "How long to hold right-click before opening Right-Click Dispatch (120–1500 ms, default 200 ms).",
              )}
            >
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
                <SettingsInput
                  id="context-hold-duration"
                  type="number"
                  min={120}
                  max={1500}
                  step={10}
                  required
                  aria-describedby="context-hold-unit"
                  className="context-hold-input"
                  disabled={busy || !permissions.supported}
                  value={holdDraft ?? permissions.holdDurationMs}
                  onChange={(event) => {
                    const value = event.target.value;
                    setHoldDraft(value === String(permissions.holdDurationMs) ? undefined : value);
                  }}
                />
                <span className="context-settings-status" id="context-hold-unit">{tr("毫秒", "ms")}</span>
                {holdDraft !== undefined && (
                  <Button variant="capsule" type="submit" disabled={busy}>{tr("保存", "Save")}</Button>
                )}
              </form>
            </SettingsRow>
            <SettingsRow label={tr("右键手势状态", "Right-Click Gesture Status")}>
              <ContextStatus active={permissions.enabled}>{permissions.supported
                ? permissions.enabled ? tr("已就绪", "Ready") : permissions.configured ? tr("未就绪", "Not Ready") : tr("已关闭", "Off")
                : tr("当前平台不可用", "Unavailable on this platform")}</ContextStatus>
            </SettingsRow>
          </>
        ) : !error ? (
          <SettingsRow label={tr("右键闪派", "Right-Click Dispatch")}>
            <span className="context-settings-status">{tr("读取中…", "Loading…")}</span>
          </SettingsRow>
        ) : null}
      </SettingsGroup>

      {isMac && permissions && (
        <SettingsGroup title={tr("所需系统权限", "Required System Permissions")}>
          <SettingsRow
            label={tr("辅助功能与输入监控", "Accessibility & Input Monitoring")}
            tooltip={tr(
              "右键闪派需要辅助功能（读取选区与访达条目）和输入监控（右键长按手势）；所有权限可在「系统权限」中统一管理。",
              "Right-Click Dispatch requires Accessibility (to read selections and Finder items) and Input Monitoring (for the right-click hold gesture). All permissions can be managed in System Permissions.",
            )}
          >
            <div className="settings-inline-controls">
              <ContextStatus active={permissions.accessibility && permissions.inputMonitoring}>
                {permissions.accessibility && permissions.inputMonitoring
                  ? tr("已就绪", "Ready")
                  : !permissions.accessibility && !permissions.inputMonitoring
                    ? tr("均未授权", "Neither Granted")
                    : !permissions.accessibility
                      ? tr("缺少辅助功能", "Missing Accessibility")
                      : tr("缺少输入监控", "Missing Input Monitoring")}
              </ContextStatus>
              {onOpenPermissions ? (
                <Button variant="capsule" onClick={onOpenPermissions}>
                  {tr("管理权限", "Manage Permissions")}
                </Button>
              ) : (!permissions.accessibility || !permissions.inputMonitoring) ? (
                <Button variant="capsule" onClick={() => {
                  void invoke("open_context_permissions").catch((failure: unknown) => { setError(errorMessage(failure)); });
                }}>
                  {tr("前往设置 ↗", "Open Settings ↗")}
                </Button>
              ) : null}
            </div>
          </SettingsRow>
        </SettingsGroup>
      )}

      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
