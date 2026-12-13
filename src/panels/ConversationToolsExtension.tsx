import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { TaskProject, ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { effectiveToolScopeMode, selectToolsForProjectToolbox } from "../shared/capability-scope";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import type { ConversationSidebarExtension } from "./ConversationSidebar";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

function PopOutGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9.5 3h3.5v3.5" />
      <path d="M13 3 7.5 8.5" />
      <path d="M12 9.2v2.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 11.8V5.2A1.2 1.2 0 0 1 4.2 4h2.6" />
    </svg>
  );
}

function ToolboxManageGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="2.4" y="4.2" width="11.2" height="8.6" rx="1.6" />
      <path d="M5.6 4.2V3.2A1.2 1.2 0 0 1 6.8 2h2.4a1.2 1.2 0 0 1 1.2 1.2v1" />
      <path d="M2.4 8h11.2" />
    </svg>
  );
}

function ToolSparkMiniGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="12.5"
      height="12.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
    </svg>
  );
}

export interface UseConversationToolsExtensionOptions {
  project: TaskProject | null;
  tools: readonly ToolRegistryRecord[];
  selectedToolId: string | null;
  onSelectToolId: (toolId: string) => void;
  onOpenProjectTools?: (projectId: string, toolId?: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
}

export function useConversationToolsExtension({
  project,
  tools,
  selectedToolId,
  onSelectToolId,
  onOpenProjectTools,
  onToolsChanged,
  onOpenLink,
}: UseConversationToolsExtensionOptions): {
  extension: ConversationSidebarExtension | null;
  enabledTools: ToolRegistryRecord[];
  activeTool: ToolRegistryRecord | null;
} {
  const enabledTools = useMemo(() => {
    if (!project) return [];
    return selectToolsForProjectToolbox(tools, project.id).allTools.filter((t) => t.enabled);
  }, [project, tools]);

  const activeTool = useMemo(() => {
    if (enabledTools.length === 0) return null;
    if (selectedToolId) {
      const matched = enabledTools.find((t) => t.id === selectedToolId || t.slug === selectedToolId);
      if (matched) return matched;
    }
    return enabledTools[0] ?? null;
  }, [enabledTools, selectedToolId]);

  const [schemaRunning, setSchemaRunning] = useState(false);
  const [schemaResult, setSchemaResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);

  useEffect(() => {
    setSchemaRunning(false);
    setSchemaResult(null);
    setSchemaError(null);
  }, [activeTool?.id, project?.id]);

  const handlePopOut = useCallback(async () => {
    if (!activeTool || !project) return;
    try {
      await openPinnedToolWindow({
        toolId: activeTool.id,
        title: `${project.name} · ${activeTool.title}`,
        projectId: project.id,
      });
    } catch {
      // ignore window open failure
    }
  }, [activeTool, project]);

  const handleSchemaRun = useCallback(async (args: Record<string, unknown>) => {
    if (!activeTool || !project || schemaRunning) return;
    setSchemaRunning(true);
    setSchemaError(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: activeTool.id,
          input: args,
          actor: "human",
          projectId: project.id,
        },
      });
      setSchemaResult({
        output: res.output,
        artifacts: res.artifacts,
        ...(res.a2ui ? { a2ui: res.a2ui } : {}),
        ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
        durationMs: res.durationMs,
      });
      onToolsChanged?.();
    } catch (failure) {
      setSchemaError(
        typeof failure === "string"
          ? failure
          : failure instanceof Error
            ? failure.message
            : "运行工具失败。",
      );
    } finally {
      setSchemaRunning(false);
    }
  }, [activeTool, onToolsChanged, project, schemaRunning]);

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const inProject = enabledTools.find((t) => t.id === nextToolId);
    if (!pinned && inProject) {
      onSelectToolId(inProject.id);
      return;
    }
    const target = tools.find((t) => t.id === nextToolId);
    void openPinnedToolWindow({
      toolId: nextToolId,
      title: target?.title,
      initialInput,
      ...(project ? { projectId: project.id } : {}),
    }).catch(() => {});
  }, [enabledTools, onSelectToolId, project, tools]);

  const extension = useMemo<ConversationSidebarExtension | null>(() => {
    if (!project || enabledTools.length === 0 || !activeTool) return null;
    const supportsA2UI = toolSupportsA2UIPanel(activeTool);

    return {
      id: "tools",
      label: "工具",
      ...(enabledTools.length > 1 ? { badge: enabledTools.length } : {}),
      renderHeaderActions: ({ usesExternalHeader }) => (
        <>
          {supportsA2UI && (
            <Tooltip content="弹出置顶独立小窗" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label="弹出置顶独立小窗"
                onClick={() => { void handlePopOut(); }}
              >
                <PopOutGlyph />
              </button>
            )} />
          )}
          {onOpenProjectTools && (
            <Tooltip content={`管理「${project.name}」工具箱与快捷指令`} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label="打开项目工具箱"
                onClick={() => onOpenProjectTools(project.id, activeTool.id)}
              >
                <ToolboxManageGlyph />
              </button>
            )} />
          )}
        </>
      ),
      renderContent: ({ open, active }) => (
        open && active ? (
          <div className="pp-ws-tools-wrap">
            <div className="pp-ws-tools-head" role={enabledTools.length > 1 ? "tablist" : undefined} aria-label={`${project.name} 项目工具`}>
              {enabledTools.length > 1 ? (
                enabledTools.map((tool) => {
                  const isCurrent = tool.id === activeTool.id;
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      role="tab"
                      aria-selected={isCurrent}
                      className="pp-ws-tools-pill"
                      data-active={isCurrent || undefined}
                      onClick={() => onSelectToolId(tool.id)}
                    >
                      <ToolSparkMiniGlyph />
                      <span>{tool.title}</span>
                    </button>
                  );
                })
              ) : (
                <div className="pp-ws-tools-single-title">
                  <ToolSparkMiniGlyph />
                  <span>{activeTool.title}</span>
                  {effectiveToolScopeMode(activeTool) === "project_bound" && (
                    <span className="pp-ws-tools-scope-tag">多项目</span>
                  )}
                </div>
              )}
            </div>

            {supportsA2UI ? (
              <div className="pp-ws-tools-a2ui">
                <ToolPanelHost
                  key={`${activeTool.id}:${project.id}`}
                  toolId={activeTool.id}
                  title={activeTool.title}
                  projectId={project.id}
                  onOpenTool={handleOpenToolFromA2UI}
                  onUsageChanged={onToolsChanged}
                />
              </div>
            ) : (
              <div className="pp-ws-tools-schema">
                <ToolSchemaForm
                  schema={activeTool.inputSchema}
                  submitLabel="运行"
                  running={schemaRunning}
                  disabled={!activeTool.enabled}
                  result={schemaResult}
                  error={schemaError}
                  onRun={handleSchemaRun}
                  onOpenLink={onOpenLink}
                />
              </div>
            )}
          </div>
        ) : null
      ),
    };
  }, [
    activeTool,
    enabledTools,
    handleOpenToolFromA2UI,
    handlePopOut,
    handleSchemaRun,
    onOpenLink,
    onOpenProjectTools,
    onSelectToolId,
    onToolsChanged,
    project,
    schemaError,
    schemaResult,
    schemaRunning,
  ]);

  return {
    extension,
    enabledTools,
    activeTool,
  };
}
