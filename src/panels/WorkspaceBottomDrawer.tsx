import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type {
  PluginRuntimeEvent,
  ResolvedContextActionContribution,
  ResolvedWorkspacePanelContribution,
  WorkspaceContextSnapshot,
  WorkspacePluginContributionsResponse,
  WorkspaceStatusBadge,
} from "../../packages/agent/plugins/types.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useI18n, useLocale } from "../shared/i18n";
import { PluginWebviewHost } from "./PluginWebviewHost";
import { matchesPanelShortcut } from "./workspace-panel-shortcuts.ts";
import "./plugin-surfaces.css";

const macShortcuts = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
const panelGlyphs = new Map([
  ["terminal", "M2 3h12v10H2z M5 6l2 2-2 2 M9 10h2"],
  ["code", "M5 4L1 8l4 4 M11 4l4 4-4 4 M9 2L7 14"],
  ["folder", "M1 4h5l2 2h7v7H1z"],
  ["grid", "M2 2h4v4H2z M10 2h4v4h-4z M2 10h4v4H2z M10 10h4v4h-4z"],
]);

export function formatShortcutBadge(shortcut?: string): string {
  if (!shortcut) return "";
  return shortcut
    .replace(/Mod\+/gi, macShortcuts ? "⌘" : "Ctrl+")
    .replace(/Shift\+/gi, macShortcuts ? "⇧" : "Shift+")
    .replace(/Alt\+/gi, macShortcuts ? "⌥" : "Alt+");
}

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface UseWorkspacePluginContributionsOptions {
  enabled?: boolean;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  channelId?: string;
  hasDiffConflicts?: boolean;
  refreshSeq?: number;
  onOpenSidebarPanel?: (pluginSlug: string, panelId: string) => void;
  onToggleSidebarPanel?: (pluginSlug: string, panelId: string) => void;
}

export function useWorkspacePluginContributions({
  enabled = true,
  taskId,
  rootTaskId,
  projectId,
  channelId,
  hasDiffConflicts = false,
  refreshSeq = 0,
  onOpenSidebarPanel,
  onToggleSidebarPanel,
}: UseWorkspacePluginContributionsOptions) {
  const locale = useLocale();
  const contextKey = enabled
    ? `${taskId ?? ""}|${rootTaskId ?? ""}|${projectId ?? ""}|${channelId ?? ""}`
    : "__disabled__";
  const [state, setState] = useState<{
    key: string;
    data: WorkspacePluginContributionsResponse | null;
  }>({ key: "", data: null });
  const reqSeqRef = useRef(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [actionError, setActionError] = useState<{ key: string; message: string }>();
  const [activeBottomPanelKey, setActiveBottomPanelKey] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!enabled) return;
    const seq = ++reqSeqRef.current;
    const reqKey = contextKey;
    try {
      const res = await workspaceRpc<WorkspacePluginContributionsResponse>("plugin_workspace_contributions", {
        ...(taskId ? { taskId } : {}),
        ...(rootTaskId ? { rootTaskId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(channelId ? { channelId } : {}),
        hasDiffConflicts,
      });
      if (reqSeqRef.current !== seq) return;
      setState({ key: reqKey, data: res });
    } catch {
      if (reqSeqRef.current !== seq) return;
      setState({ key: reqKey, data: null });
    }
  }, [enabled, contextKey, taskId, rootTaskId, projectId, channelId, hasDiffConflicts]);

  const isSettled = state.key === contextKey;
  const data = enabled && isSettled ? state.data : null;

  useEffect(() => {
    if (!enabled) return;
    void reload();
  }, [enabled, reload, refreshSeq, locale]);

  // Immediately refresh workspace badges / env / panels when a run prepares/tears down or host locale changes
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void listen<PluginRuntimeEvent>("plugin-event", ({ payload }) => {
      if (!active || !payload || payload.pluginSlug !== "__host__" || payload.event !== "workspace.contextChanged") {
        return;
      }
      const meta = (payload.payload && typeof payload.payload === "object"
        ? (payload.payload as Record<string, unknown>)
        : null);
      if (
        !meta
        || typeof meta.locale === "string"
        || (taskId && (meta.taskId === taskId || meta.rootTaskId === taskId))
        || (rootTaskId && (meta.rootTaskId === rootTaskId || meta.taskId === rootTaskId))
        || (channelId && meta.channelId === channelId)
        || (projectId && meta.projectId === projectId)
      ) {
        void reload();
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [enabled, reload, taskId, rootTaskId, channelId, projectId]);

  const bottomPanels = useMemo(
    () => (data?.panels ?? []).filter((p) => p.slot === "conversation.bottom_drawer"),
    [data?.panels],
  );
  const sidebarPanels = useMemo(
    () => (data?.panels ?? []).filter((p) => p.slot === "conversation.sidebar"),
    [data?.panels],
  );

  // The first visible declaration wins if two panels request a shortcut.
  useEffect(() => {
    if (!enabled || !isSettled) return;
    if (bottomPanels.length === 0) {
      setDrawerOpen(false);
    }
    if (bottomPanels.length === 0 && sidebarPanels.length === 0) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const sidebarTarget = sidebarPanels.find((panel) => matchesPanelShortcut(panel.shortcut, e, macShortcuts));
      if (sidebarTarget) {
        e.preventDefault();
        if (onToggleSidebarPanel) {
          onToggleSidebarPanel(sidebarTarget.pluginSlug, sidebarTarget.panelId);
        } else if (onOpenSidebarPanel) {
          onOpenSidebarPanel(sidebarTarget.pluginSlug, sidebarTarget.panelId);
        }
        return;
      }
      const target = bottomPanels.find(panel => matchesPanelShortcut(panel.shortcut, e, macShortcuts));
      if (!target) return;
      e.preventDefault();
      const key = target.pluginSlug + ":" + target.panelId;
      const current = bottomPanels.find(panel => panel.pluginSlug + ":" + panel.panelId === activeBottomPanelKey) ?? bottomPanels[0];
      setActiveBottomPanelKey(key);
      setDrawerOpen(prev => current !== target || !prev);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, bottomPanels, sidebarPanels, activeBottomPanelKey, isSettled, onOpenSidebarPanel, onToggleSidebarPanel]);

  const openPanel = useCallback((pluginSlug: string, panelId: string) => {
    const isSidebar = sidebarPanels.some((p) => p.pluginSlug === pluginSlug && p.panelId === panelId);
    if (isSidebar && onOpenSidebarPanel) {
      onOpenSidebarPanel(pluginSlug, panelId);
      return;
    }
    const key = `${pluginSlug}:${panelId}`;
    setActiveBottomPanelKey(key);
    setDrawerOpen(true);
  }, [sidebarPanels, onOpenSidebarPanel]);

  const triggerContextAction = useCallback(async (
    action: ResolvedContextActionContribution,
    extraPayload: Record<string, unknown> = {},
  ) => {
    const ctx = data?.context;
    const payload = {
      ...(ctx ? {
        cwd: ctx.cwd ?? ctx.baseCwd,
        remoteCwd: ctx.remoteCwd,
        taskId: ctx.taskId,
        rootTaskId: ctx.rootTaskId,
        projectId: ctx.projectId,
        backendId: ctx.backendId,
        backendHandleId: ctx.backendHandleId,
        env: ctx.env,
      } : {}),
      ...extraPayload,
    };
    setActionError(undefined);
    try {
      const res = await workspaceRpc<{ openPanel?: { pluginSlug: string; panelId: string } }>("plugin_action_invoke", {
        pluginSlug: action.pluginSlug,
        actionId: action.actionId,
        payload,
      });
      if (res?.openPanel) {
        openPanel(res.openPanel.pluginSlug, res.openPanel.panelId);
      } else if (action.targetPanelId) {
        openPanel(action.pluginSlug, action.targetPanelId);
      }
    } catch (error) {
      setActionError({ key: contextKey, message: error instanceof Error ? error.message : String(error) });
    }
  }, [data?.context, openPanel, contextKey]);

  return {
    isSettled,
    context: data?.context ?? null,
    bottomPanels,
    sidebarPanels,
    asyncCommandActions: data?.actions?.["async_command.actions"] ?? [],
    diffActions: data?.actions?.["workspace_diff.actions"] ?? [],
    runStepActions: data?.actions?.["run_step.actions"] ?? [],
    headerActions: data?.actions?.["desk.header"] ?? [],
    statusBadges: data?.badges ?? [],
    drawerOpen,
    setDrawerOpen,
    activeBottomPanelKey,
    setActiveBottomPanelKey,
    openPanel,
    triggerContextAction,
    actionError: actionError?.key === contextKey ? actionError.message : undefined,
    dismissActionError: () => setActionError(undefined),
    reload,
  };
}

export const WorkspacePluginBadges = memo(function WorkspacePluginBadges({
  badges,
  onOpenBrowserUrl,
  onOpenPanel,
  onAfterAction,
}: {
  badges: readonly WorkspaceStatusBadge[];
  onOpenBrowserUrl?: (url: string, title?: string) => void;
  onOpenPanel?: (pluginSlug: string, panelId: string) => void;
  onAfterAction?: () => void;
}) {
  const { tr } = useI18n();
  if (!badges.length) return null;
  return (
    <div className="kl-plugin-badges" aria-label={tr("工作区环境状态", "Workspace environment status")}>
      {badges.map((badge) => {
        const clickable = Boolean(badge.action);
        const handleClick = () => {
          const act = badge.action;
          if (!act) return;
          if (act.kind === "open_browser") {
            onOpenBrowserUrl?.(act.url, act.title);
          } else if (act.kind === "open_panel") {
            onOpenPanel?.(act.pluginSlug, act.panelId);
          } else if (act.kind === "copy") {
            void copyTextToClipboard(act.text);
          } else if (act.kind === "rpc") {
            void workspaceRpc("plugin_rpc", {
              pluginSlug: act.pluginSlug,
              rpcMethod: act.method,
              params: act.params ?? {},
            }).catch(() => {});
          }
          onAfterAction?.();
        };
        if (clickable) {
          return (
            <button
              key={`${badge.pluginSlug}:${badge.id}`}
              type="button"
              className="kl-plugin-badge"
              data-tone={badge.tone ?? "neutral"}
              title={badge.detail || badge.label}
              onClick={handleClick}
            >
              <span>{badge.label}</span>
            </button>
          );
        }
        return (
          <span
            key={`${badge.pluginSlug}:${badge.id}`}
            className="kl-plugin-badge"
            data-tone={badge.tone ?? "neutral"}
            title={badge.detail || badge.label}
          >
            {badge.label}
          </span>
        );
      })}
    </div>
  );
});

export interface WorkspaceBottomDrawerProps {
  panels: readonly ResolvedWorkspacePanelContribution[];
  context: WorkspaceContextSnapshot | null;
  open: boolean;
  activePanelKey: string | null;
  onToggleOpen: (next: boolean) => void;
  onSelectPanelKey: (key: string) => void;
  onOpenBrowserUrl?: (url: string, title?: string) => void;
  onOpenPanel?: (pluginSlug: string, panelId: string) => void;
  onBindMatterWorkspace?: (workspacePath: string | null) => Promise<unknown>;
  onRefreshWorkspace?: () => void;
}

export const WorkspaceBottomDrawer = memo(function WorkspaceBottomDrawer({
  panels,
  context,
  open,
  activePanelKey,
  onToggleOpen,
  onSelectPanelKey,
  onOpenBrowserUrl,
  onOpenPanel,
  onBindMatterWorkspace,
  onRefreshWorkspace,
}: WorkspaceBottomDrawerProps) {
  const { tr } = useI18n();
  const defaultHeight = panels[0]?.defaultHeight ?? 310;
  const [height, setHeight] = useState<number>(() => defaultHeight);
  const [mountedKeys, setMountedKeys] = useState<string[]>([]);
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);

  const activePanel = panels.find((p) => `${p.pluginSlug}:${p.panelId}` === activePanelKey) ?? panels[0] ?? null;
  const resolvedKey = activePanel ? `${activePanel.pluginSlug}:${activePanel.panelId}` : null;

  useEffect(() => {
    if (!open || !resolvedKey) return;
    setMountedKeys((prev) => (prev.includes(resolvedKey) ? prev : [...prev, resolvedKey]));
  }, [open, resolvedKey]);

  // Prune mounted panel keys that are no longer contributed
  useEffect(() => {
    const valid = new Set(panels.map((p) => `${p.pluginSlug}:${p.panelId}`));
    setMountedKeys((prev) => {
      const next = prev.filter((k) => valid.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [panels]);

  if (panels.length === 0 || !context || !activePanel || !resolvedKey) return null;

  const handleResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startY: e.clientY, startH: height };
  };
  const handleResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const delta = dragRef.current.startY - e.clientY;
    setHeight(Math.max(180, Math.min(620, Math.round(dragRef.current.startH + delta))));
  };
  const handleResizeUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <section
      className="kl-bottom-drawer"
      data-open={open ? "true" : undefined}
      aria-label={tr("工作区扩展抽屉", "Workspace extension drawer")}
    >
      {open && (
        <div
          className="kl-bottom-drawer-resize"
          role="separator"
          aria-orientation="horizontal"
          title={tr("拖拽调整高度，双击恢复默认", "Drag to resize, double-click to reset")}
          onPointerDown={handleResizeDown}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeUp}
          onPointerCancel={handleResizeUp}
          onDoubleClick={() => setHeight(defaultHeight)}
        >
          <span className="kl-bottom-drawer-resize-pill" aria-hidden="true" />
        </div>
      )}
      <div className="kl-bottom-drawer-bar">
        <div className="kl-bottom-drawer-tabs" role="tablist">
          {panels.map((panel) => {
            const key = `${panel.pluginSlug}:${panel.panelId}`;
            const active = open && key === resolvedKey;
            const icon = panel.icon && (panelGlyphs.get(panel.icon) ?? panelGlyphs.get("grid"));
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                className="kl-bottom-drawer-tab"
                data-active={active ? "true" : undefined}
                onClick={() => {
                  if (active) {
                    onToggleOpen(false);
                  } else {
                    onSelectPanelKey(key);
                    onToggleOpen(true);
                  }
                }}
              >
                {icon && (
                  <svg
                    className="kl-bottom-drawer-tab-icon"
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d={icon} />
                  </svg>
                )}
                <span>{panel.title}</span>
                {panel.shortcut && <span className="kl-bottom-drawer-kbd">{formatShortcutBadge(panel.shortcut)}</span>}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="kl-bottom-drawer-toggle"
          onClick={() => onToggleOpen(!open)}
          aria-expanded={open}
          title={open ? tr("收起面板", "Collapse panel") : tr("展开面板", "Expand panel")}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {open ? <path d="m4 6.5 4 4 4-4" /> : <path d="m4 9.5 4-4 4 4" />}
          </svg>
          <span>{open ? tr("收起", "Collapse") : tr("展开", "Expand")}</span>
        </button>
      </div>
      {mountedKeys.length > 0 && (
        <div
          className="kl-bottom-drawer-body"
          style={{ height: open ? `${height}px` : "0px", display: open ? "block" : "none" }}
          aria-hidden={!open}
        >
          {panels.map((panel) => {
            const key = `${panel.pluginSlug}:${panel.panelId}`;
            if (!mountedKeys.includes(key)) return null;
            const isVisible = open && key === resolvedKey;
            return (
              <div
                key={key}
                style={{ width: "100%", height: "100%", display: isVisible ? "block" : "none" }}
              >
                <PluginWebviewHost
                  pluginSlug={panel.pluginSlug}
                  panelId={panel.panelId}
                  title={panel.title}
                  context={context}
                  visible={isVisible}
                  onOpenBrowserUrl={onOpenBrowserUrl}
                  onCloseDrawer={() => onToggleOpen(false)}
                  onOpenPanel={onOpenPanel}
                  onBindMatterWorkspace={onBindMatterWorkspace}
                  onRefreshWorkspace={onRefreshWorkspace}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
