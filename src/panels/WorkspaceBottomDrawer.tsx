import { invoke } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type {
  ResolvedContextActionContribution,
  ResolvedWorkspacePanelContribution,
  WorkspaceContextSnapshot,
  WorkspacePluginContributionsResponse,
  WorkspaceStatusBadge,
} from "../../packages/agent/plugins/types.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useI18n } from "../shared/i18n";
import { PluginWebviewHost } from "./PluginWebviewHost";
import "./plugin-surfaces.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface UseWorkspacePluginContributionsOptions {
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  channelId?: string;
  hasDiffConflicts?: boolean;
  refreshSeq?: number;
}

export function useWorkspacePluginContributions({
  taskId,
  rootTaskId,
  projectId,
  channelId,
  hasDiffConflicts = false,
  refreshSeq = 0,
}: UseWorkspacePluginContributionsOptions) {
  const [data, setData] = useState<WorkspacePluginContributionsResponse | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeBottomPanelKey, setActiveBottomPanelKey] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const res = await workspaceRpc<WorkspacePluginContributionsResponse>("plugin_workspace_contributions", {
        ...(taskId ? { taskId } : {}),
        ...(rootTaskId ? { rootTaskId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(channelId ? { channelId } : {}),
        hasDiffConflicts,
      });
      setData(res);
    } catch {
      setData(null);
    }
  }, [taskId, rootTaskId, projectId, channelId, hasDiffConflicts]);

  useEffect(() => {
    void reload();
  }, [reload, refreshSeq]);

  const bottomPanels = useMemo(
    () => (data?.panels ?? []).filter((p) => p.slot === "conversation.bottom_drawer"),
    [data?.panels],
  );
  const sidebarPanels = useMemo(
    () => (data?.panels ?? []).filter((p) => p.slot === "conversation.sidebar"),
    [data?.panels],
  );

  // Register Cmd+J / Ctrl+J toggle ONLY when at least one bottom drawer panel matches the current workspace
  useEffect(() => {
    if (bottomPanels.length === 0) {
      setDrawerOpen(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setDrawerOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bottomPanels.length]);

  const openPanel = useCallback((pluginSlug: string, panelId: string) => {
    const key = `${pluginSlug}:${panelId}`;
    setActiveBottomPanelKey(key);
    setDrawerOpen(true);
  }, []);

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
    if (action.targetPanelId) {
      openPanel(action.pluginSlug, action.targetPanelId);
    }
    try {
      const res = await workspaceRpc<{ openPanel?: { pluginSlug: string; panelId: string } }>("plugin_action_invoke", {
        pluginSlug: action.pluginSlug,
        actionId: action.actionId,
        payload,
      });
      if (res?.openPanel) {
        openPanel(res.openPanel.pluginSlug, res.openPanel.panelId);
      }
    } catch { /* handled cleanly inside plugin */ }
  }, [data?.context, openPanel]);

  return {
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
    reload,
  };
}

export const WorkspacePluginBadges = memo(function WorkspacePluginBadges({
  badges,
  onOpenBrowserUrl,
  onOpenPanel,
}: {
  badges: readonly WorkspaceStatusBadge[];
  onOpenBrowserUrl?: (url: string, title?: string) => void;
  onOpenPanel?: (pluginSlug: string, panelId: string) => void;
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
}

export const WorkspaceBottomDrawer = memo(function WorkspaceBottomDrawer({
  panels,
  context,
  open,
  activePanelKey,
  onToggleOpen,
  onSelectPanelKey,
  onOpenBrowserUrl,
}: WorkspaceBottomDrawerProps) {
  const { tr } = useI18n();
  const [height, setHeight] = useState<number>(() => panels[0]?.defaultHeight ?? 290);
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);

  if (panels.length === 0 || !context) return null;

  const activePanel = panels.find((p) => `${p.pluginSlug}:${p.panelId}` === activePanelKey) ?? panels[0]!;
  const resolvedKey = `${activePanel.pluginSlug}:${activePanel.panelId}`;

  const handleResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startY: e.clientY, startH: height };
  };
  const handleResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const delta = dragRef.current.startY - e.clientY;
    setHeight(Math.max(170, Math.min(560, Math.round(dragRef.current.startH + delta))));
  };
  const handleResizeUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <section className="kl-bottom-drawer" aria-label={tr("工作区扩展抽屉", "Workspace extension drawer")}>
      {open && (
        <div
          className="kl-bottom-drawer-resize"
          role="separator"
          aria-orientation="horizontal"
          onPointerDown={handleResizeDown}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeUp}
          onPointerCancel={handleResizeUp}
        />
      )}
      <div className="kl-bottom-drawer-bar">
        <div className="kl-bottom-drawer-tabs" role="tablist">
          {panels.map((panel) => {
            const key = `${panel.pluginSlug}:${panel.panelId}`;
            const active = open && key === resolvedKey;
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
                <span>{panel.title}</span>
                {panel.shortcut && <span className="kl-bottom-drawer-kbd">⌘J</span>}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="kl-plugin-ctx-btn"
          onClick={() => onToggleOpen(!open)}
        >
          {open ? tr("收起", "Collapse") : tr("展开", "Expand")}
        </button>
      </div>
      {open && (
        <div className="kl-bottom-drawer-body" style={{ height: `${height}px` }}>
          <PluginWebviewHost
            key={resolvedKey}
            pluginSlug={activePanel.pluginSlug}
            panelId={activePanel.panelId}
            title={activePanel.title}
            context={context}
            onOpenBrowserUrl={onOpenBrowserUrl}
            onCloseDrawer={() => onToggleOpen(false)}
          />
        </div>
      )}
    </section>
  );
});
