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

const KEY_LABELS: Record<string, string> = {
  Space: "空格",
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
    return KEY_LABELS[piece] ?? piece.replace(/^(?:Key([A-Z])|Digit([0-9]))$/, "$1$2");
  });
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
  onOpenShortcuts,
  onOpenShortcutKeys,
  onContentVisibilityChanged,
}: {
  onOpenPermissions?: () => void;
  onOpenShortcuts?: () => void;
  onOpenShortcutKeys?: () => void;
  onContentVisibilityChanged?: () => void;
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
        title="闪派"
        description="随时随地不离开当前窗口呼出 Keyline，包含右键闪派、截屏闪派与浮窗闪派三种形态。"
      />

      <SettingsGroup
        title="默认承接"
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
              label="默认承接伙伴"
              htmlFor="context-default-agent"
              tooltip="右键闪派、截屏闪派与浮窗闪派默认由该伙伴承接执行，并直接使用该伙伴绑定的引擎与模型。"
              description={
                defaultAgent
                  ? `当前引擎：${formatAgentRuntimeLabel(defaultAgent, providersById)}`
                  : "未选择伙伴"
              }
            >
              <SettingsSelect
                id="context-default-agent"
                disabled={routingBusy}
                value={defaultAgent?.id ?? ""}
                selectedLabel={defaultAgent?.name ?? "选择伙伴"}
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
              label="默认承接伙伴"
              description="当前组织尚未创建伙伴。创建第一位伙伴后，将自动设为默认承接。"
            >
              <ContextStatus active={false}>待创建</ContextStatus>
            </SettingsRow>
          )
        ) : !routingError ? (
          <SettingsRow label="默认承接伙伴">
            <span className="context-settings-status">读取中…</span>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      {routingError && <p className="settings-error keyline-error-text" role="alert">{routingError}</p>}

      <SettingsGroup
        title="闪派中显示的内容"
        actions={onOpenShortcuts ? (
          <Button variant="text" size="small" onClick={onOpenShortcuts}>
            管理指令与提示词 →
          </Button>
        ) : undefined}
      >
        <div className="context-routing-tabs" role="tablist" aria-label="闪派内容分类">
          <button
            type="button"
            role="tab"
            className="context-routing-tab"
            aria-selected={contentTab === "shortcuts"}
            onClick={() => setContentTab("shortcuts")}
          >
            <span>快捷指令</span>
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
            <span>微工具</span>
            <span className="context-routing-tab-count">
              {visibleToolCount}/{enabledTools.length}
            </span>
          </button>
        </div>

        {!contentLoaded ? (
          <SettingsRow label="读取中…">
            <span className="context-settings-status">正在加载</span>
          </SettingsRow>
        ) : contentTab === "shortcuts" ? (
          promptShortcuts.length === 0 ? (
            <div className="flash-content-empty">暂无快捷指令，可在「工具 → 快捷指令」中新建。</div>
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
                    aria-label={`在闪派中显示 ${qa.title}`}
                    onChange={(event) => { void handleToggleShortcutVisibility(qa, event.target.checked); }}
                  />
                </SettingsRow>
              );
            })
          )
        ) : (
          enabledTools.length === 0 ? (
            <div className="flash-content-empty">暂无已启用的微工具。</div>
          ) : (
            enabledTools.map((tool) => (
              <SettingsRow
                key={tool.id}
                label={tool.title}
                description={tool.description?.trim() || (tool.sourceKind === "builtin" ? "内置微工具" : "自定义微工具")}
              >
                <SettingsSwitch
                  checked={tool.showInLauncher}
                  disabled={togglingId === tool.id}
                  aria-label={`在闪派中显示 ${tool.title}`}
                  onChange={(event) => { void handleToggleToolVisibility(tool, event.target.checked); }}
                />
              </SettingsRow>
            ))
          )
        )}
      </SettingsGroup>
      {contentError && <p className="settings-error keyline-error-text" role="alert">{contentError}</p>}

      <SettingsGroup title="三种闪派形态">
        <SettingsRow
          label="浮窗闪派"
          description="全局快捷键呼出闪派浮窗，随时快问快答或调用指令与微工具。"
        >
          <div className="settings-inline-controls flash-mode-keys">
            {launcherShortcut && (
              launcherShortcut.fallback ? (
                <ShortcutKeys keys={acceleratorKeys(launcherShortcut.fallback, isMac)} />
              ) : launcherShortcut.binding.kind === "doubleCommand" ? (
                <span className="settings-inline-controls shortcut-settings-gesture">
                  双击 <ShortcutKeys keys={["Command"]} />
                </span>
              ) : (
                <ShortcutKeys keys={acceleratorKeys(launcherShortcut.binding.accelerator, isMac)} />
              )
            )}
            {onOpenShortcutKeys && (
              <Button variant="capsule" size="small" onClick={onOpenShortcutKeys}>
                修改
              </Button>
            )}
          </div>
        </SettingsRow>

        <SettingsRow
          label="截屏闪派"
          description="框选屏幕任意区域，在截图旁直接识字、翻译、解释界面或追问。"
        >
          <div className="settings-inline-controls flash-mode-keys">
            {shotShortcut ? (
              shotShortcut.enabled ? (
                <ShortcutKeys keys={acceleratorKeys(shotShortcut.accelerator, isMac)} />
              ) : (
                <ContextStatus active={false}>已关闭</ContextStatus>
              )
            ) : null}
            {onOpenShortcutKeys && (
              <Button variant="capsule" size="small" onClick={onOpenShortcutKeys}>
                修改
              </Button>
            )}
          </div>
        </SettingsRow>

        {permissions ? (
          <>
            <SettingsRow
              label="右键闪派"
              htmlFor="context-enabled"
              description="在任意应用选中文本、图片、文件或文件夹后，长按鼠标右键唤出闪派菜单。"
            >
              <SettingsSwitch
                id="context-enabled"
                disabled={busy || !permissions.supported}
                checked={permissions.configured}
                onChange={(event) => { void updateGesture({ enabled: event.target.checked }); }}
              />
            </SettingsRow>
            <SettingsRow
              label="右键长按时长"
              htmlFor="context-hold-duration"
              tooltip="按住右键多久后打开右键闪派（支持 120–1500 毫秒，默认 200 毫秒）。"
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
                <span className="context-settings-status" id="context-hold-unit">毫秒</span>
                {holdDraft !== undefined && (
                  <Button variant="capsule" type="submit" disabled={busy}>保存</Button>
                )}
              </form>
            </SettingsRow>
            <SettingsRow label="右键手势状态">
              <ContextStatus active={permissions.enabled}>{permissions.supported
                ? permissions.enabled ? "已就绪" : permissions.configured ? "未就绪" : "已关闭"
                : "当前平台不可用"}</ContextStatus>
            </SettingsRow>
          </>
        ) : !error ? (
          <SettingsRow label="右键闪派">
            <span className="context-settings-status">读取中…</span>
          </SettingsRow>
        ) : null}
      </SettingsGroup>

      {isMac && permissions && (
        <SettingsGroup title="所需系统权限">
          <SettingsRow
            label="辅助功能与输入监控"
            tooltip="右键闪派需要辅助功能（读取选区与访达条目）和输入监控（右键长按手势）；所有权限可在「系统权限」中统一管理。"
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

      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
