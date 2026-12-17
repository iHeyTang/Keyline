import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { TaskProject, ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { useI18n } from "../shared/i18n";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import type { ConversationSidebarExtension } from "./ConversationSidebar";
import { resolveConversationSidebarTools } from "./conversation-tool-routing";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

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

export interface ConversationSidebarToolHandoff {
  toolId: string;
  initialInput?: Record<string, unknown>;
  projectId?: string;
  nonce?: number;
}

export interface UseConversationToolsExtensionOptions {
  project: TaskProject | null;
  projects?: readonly TaskProject[];
  tools: readonly ToolRegistryRecord[];
  selectedToolId: string | null;
  toolHandoff?: ConversationSidebarToolHandoff | null;
  reloadNonce?: number;
  onSelectToolId: (toolId: string, handoff?: Omit<ConversationSidebarToolHandoff, "toolId">) => void;
  onOpenProjectTools?: (projectId: string, toolId?: string) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
}

export function useConversationToolsExtension({
  project,
  projects,
  tools,
  selectedToolId,
  toolHandoff,
  reloadNonce = 0,
  onSelectToolId,
  onOpenProjectTools,
  onOpenGlobalTools,
  onToolsChanged,
  onOpenLink,
}: UseConversationToolsExtensionOptions): {
  extension: ConversationSidebarExtension | null;
  enabledTools: ToolRegistryRecord[];
  activeTool: ToolRegistryRecord | null;
} {
  const { tr } = useI18n();
  const handoffMatchesSelection = Boolean(
    toolHandoff
    && selectedToolId
    && (toolHandoff.toolId === selectedToolId
      || tools.some((t) =>
        (t.id === selectedToolId || t.slug === selectedToolId)
        && (t.id === toolHandoff.toolId || t.slug === toolHandoff.toolId))),
  );
  const { enabledTools, activeTool, activeToolScope, activeToolProject } = useMemo(
    () => resolveConversationSidebarTools({
      project,
      projects,
      tools,
      selectedToolId,
      selectedProjectId: handoffMatchesSelection ? toolHandoff?.projectId : null,
    }),
    [handoffMatchesSelection, project, projects, selectedToolId, toolHandoff?.projectId, tools],
  );
  const activeToolHandoff = useMemo(() => {
    if (!toolHandoff || !activeTool) return null;
    if (toolHandoff.toolId === activeTool.id || toolHandoff.toolId === activeTool.slug) {
      return toolHandoff;
    }
    return null;
  }, [activeTool, toolHandoff]);

  const [schemaRunning, setSchemaRunning] = useState(false);
  const [schemaResult, setSchemaResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);

  useEffect(() => {
    setSchemaRunning(false);
    setSchemaResult(null);
    setSchemaError(null);
  }, [activeTool?.id, activeToolProject?.id, reloadNonce]);

  const handleSchemaRun = useCallback(async (args: Record<string, unknown>) => {
    if (!activeTool || schemaRunning) return;
    setSchemaRunning(true);
    setSchemaError(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: activeTool.id,
          input: args,
          actor: "human",
          ...(activeToolProject ? { projectId: activeToolProject.id } : {}),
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
            : tr("运行工具失败。", "Failed to run tool."),
      );
    } finally {
      setSchemaRunning(false);
    }
  }, [activeTool, activeToolProject, onToolsChanged, schemaRunning, tr]);

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const target = tools.find((t) => t.id === nextToolId || t.slug === nextToolId);
    const hasInitialInput = Boolean(initialInput && Object.keys(initialInput).length > 0);
    if (!pinned && target?.enabled) {
      onSelectToolId(
        target.id,
        hasInitialInput || activeToolProject
          ? {
              ...(hasInitialInput ? { initialInput } : {}),
              ...(activeToolProject ? { projectId: activeToolProject.id } : {}),
              nonce: Date.now(),
            }
          : undefined,
      );
      return;
    }
    void openPinnedToolWindow({
      toolId: target?.id ?? nextToolId,
      title: target?.title,
      initialInput,
      ...(activeToolProject ? { projectId: activeToolProject.id } : {}),
    }).catch(() => {});
  }, [activeToolProject, onSelectToolId, tools]);

  const extension = useMemo<ConversationSidebarExtension | null>(() => {
    if (enabledTools.length === 0 || !activeTool) return null;
    const supportsA2UI = toolSupportsA2UIPanel(activeTool);
    const openFullPage = activeToolProject && onOpenProjectTools
      ? () => onOpenProjectTools(activeToolProject.id, activeTool.id)
      : onOpenGlobalTools
        ? () => onOpenGlobalTools(activeTool.id)
        : null;
    const hostKey = `${activeTool.id}:${activeToolProject?.id ?? "global"}:${activeTool.version ?? ""}:${activeToolHandoff?.nonce ?? 0}:${reloadNonce}`;

    return {
      id: "tools",
      label: tr("工具", "Tools"),
      ...(enabledTools.length > 1 ? { badge: enabledTools.length } : {}),
      renderHeaderActions: ({ usesExternalHeader }) => (
        <>
          {openFullPage && (
            <Tooltip content={tr("打开完整工具页（适用范围、数据与设置）", "Open full Tools page (scope, data & settings)")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label={tr("打开完整工具页", "Open full Tools page")}
                onClick={openFullPage}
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
            <div className="pp-ws-tools-head" role={enabledTools.length > 1 ? "tablist" : undefined} aria-label={project ? tr("{name} 项目工具", "{name} project tools", { name: project.name }) : tr("侧栏工具", "Sidebar tools")}>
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
                  {activeToolScope === "project_bound" ? (
                    <span className="pp-ws-tools-scope-tag">{tr("多项目", "Multi-project")}</span>
                  ) : activeToolScope === "project" && activeToolProject && activeToolProject.id !== project?.id ? (
                    <span className="pp-ws-tools-scope-tag">{activeToolProject.name}</span>
                  ) : null}
                </div>
              )}
            </div>

            {supportsA2UI ? (
              <div className="pp-ws-tools-a2ui">
                <ToolPanelHost
                  key={hostKey}
                  toolId={activeTool.id}
                  title={activeTool.title}
                  initialInput={activeToolHandoff?.initialInput}
                  projectId={activeToolProject?.id}
                  onOpenTool={handleOpenToolFromA2UI}
                  onOpenLink={onOpenLink}
                  onUsageChanged={onToolsChanged}
                />
              </div>
            ) : (
              <div className="pp-ws-tools-schema">
                <ToolSchemaForm
                  schema={activeTool.inputSchema}
                  submitLabel={tr("运行", "Run")}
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
    activeToolHandoff,
    activeToolProject,
    activeToolScope,
    enabledTools,
    handleOpenToolFromA2UI,
    handleSchemaRun,
    onOpenGlobalTools,
    onOpenLink,
    onOpenProjectTools,
    onSelectToolId,
    onToolsChanged,
    project,
    reloadNonce,
    schemaError,
    schemaResult,
    schemaRunning,
    tr,
  ]);

  return {
    extension,
    enabledTools,
    activeTool,
  };
}
