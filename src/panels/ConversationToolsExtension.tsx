import { invoke } from "@tauri-apps/api/core";
import { useCallback, useMemo, useRef, useState } from "react";
import type { ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { useI18n } from "../shared/i18n";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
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
  returnScope?: string;
  returnOrgId?: string;
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce?: number;
}

export interface UseConversationToolsExtensionOptions {
  tools: readonly ToolRegistryRecord[];
  selectedToolId: string | null;
  toolHandoff?: ConversationSidebarToolHandoff | null;
  reloadNonce?: number;
  onSelectToolId: (toolId: string, handoff?: Omit<ConversationSidebarToolHandoff, "toolId">) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onReferenceToolView?: (tool: ToolRegistryRecord, context: ToolViewContext) => void;
}

export function useConversationToolsExtension({
  tools,
  selectedToolId,
  toolHandoff,
  reloadNonce = 0,
  onSelectToolId,
  onOpenGlobalTools,
  onToolsChanged,
  onOpenLink,
  onReferenceToolView,
}: UseConversationToolsExtensionOptions): {
  extension: ConversationSidebarExtension | null;
  enabledTools: ToolRegistryRecord[];
  activeTool: ToolRegistryRecord | null;
} {
  const { tr } = useI18n();
  const { enabledTools, activeTool } = useMemo(
    () => resolveConversationSidebarTools({ tools, selectedToolId }),
    [tools, selectedToolId],
  );
  const activeToolHandoff = useMemo(() => {
    if (!toolHandoff || !activeTool) return null;
    if (toolHandoff.toolId === activeTool.id || toolHandoff.toolId === activeTool.slug) {
      return toolHandoff;
    }
    return null;
  }, [activeTool, toolHandoff]);

  const hostKey = JSON.stringify([
    activeTool?.id, activeTool?.version, activeToolHandoff?.returnOrgId, activeToolHandoff?.returnScope,
    activeToolHandoff?.nonce, reloadNonce,
  ]);
  const hostSession = useMemo(() => ({ key: hostKey }), [hostKey]);
  const activeHostSession = useRef(hostSession);
  activeHostSession.current = hostSession;
  const [schemaRun, setSchemaRun] = useState<{
    session: typeof hostSession;
    running?: boolean;
    result?: ToolExecutionDisplayResult;
    error?: string;
  }>();
  const activeSchemaRun = schemaRun?.session === hostSession ? schemaRun : undefined;
  const [capturing, setCapturing] = useState(false);
  const captureContextRef = useRef<ToolContextCapture>(null);

  const handleSchemaRun = useCallback(async (args: Record<string, unknown>) => {
    if (!activeTool || activeSchemaRun?.running) return;
    setSchemaRun({ session: hostSession, result: activeSchemaRun?.result, running: true });
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: activeTool.id,
          input: args,
          actor: "human",
        },
      });
      if (activeHostSession.current !== hostSession) return;
      setSchemaRun({
        session: hostSession,
        result: {
          output: res.output,
          artifacts: res.artifacts,
          ...(res.a2ui ? { a2ui: res.a2ui } : {}),
          ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
          durationMs: res.durationMs,
        },
      });
      onToolsChanged?.();
    } catch (failure) {
      if (activeHostSession.current !== hostSession) return;
      setSchemaRun({
        session: hostSession,
        result: activeSchemaRun?.result,
        error: typeof failure === "string"
          ? failure
          : failure instanceof Error
            ? failure.message
            : tr("运行工具失败。", "Failed to run tool."),
      });
    }
  }, [activeTool, activeSchemaRun, hostSession, onToolsChanged, tr]);

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const target = tools.find((t) => t.id === nextToolId || t.slug === nextToolId);
    const hasInitialInput = Boolean(initialInput && Object.keys(initialInput).length > 0);
    if (!pinned && target?.enabled) {
      onSelectToolId(target.id, hasInitialInput ? { initialInput, nonce: Date.now() } : undefined);
      return;
    }
    void openPinnedToolWindow({
      toolId: target?.id ?? nextToolId,
      title: target?.title,
      initialInput,
      returnScope: activeToolHandoff?.returnScope,
      returnOrgId: activeToolHandoff?.returnOrgId,
    }).catch(() => {});
  }, [onSelectToolId, tools, activeToolHandoff?.returnScope, activeToolHandoff?.returnOrgId]);

  const handleReferenceToolView = useCallback(async () => {
    if (!activeTool || !onReferenceToolView || capturing) return;
    setCapturing(true);
    try {
      const capture = captureContextRef.current;
      const context = await capture?.().catch(() => ({})) ?? {};
      if (activeHostSession.current === hostSession && captureContextRef.current === capture) {
        onReferenceToolView(activeTool, context);
      }
    } finally {
      setCapturing(false);
    }
  }, [activeTool, capturing, hostSession, onReferenceToolView]);

  const extension = useMemo<ConversationSidebarExtension | null>(() => {
    if (enabledTools.length === 0 || !activeTool) return null;
    const supportsA2UI = toolSupportsA2UIPanel(activeTool);
    const openFullPage = onOpenGlobalTools ? () => onOpenGlobalTools(activeTool.id) : null;

    return {
      id: "tools",
      label: tr("工具", "Tools"),
      renderHeaderActions: ({ usesExternalHeader }) => (
        <>
          {openFullPage && (
            <Tooltip content={tr("打开完整工具页（数据与设置）", "Open full Tools page (data & settings)")} placement="down" renderAnchor={(props) => (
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
            <div className="pp-ws-tools-head" aria-label={tr("侧栏工具", "Sidebar tool")}>
              <div className="pp-ws-tools-single-title">
                <ToolSparkMiniGlyph />
                <span>{activeTool.title}</span>
              </div>
              {onReferenceToolView && (
                <Button
                  type="button"
                  variant="capsule"
                  size="small"
                  className="pp-ws-tools-reference"
                  disabled={capturing}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { void handleReferenceToolView(); }}
                >
                  {tr("引用当前视图", "Reference current view")}
                </Button>
              )}
            </div>

            {supportsA2UI ? (
              <div className="pp-ws-tools-a2ui">
                <ToolPanelHost
                  key={hostKey}
                  toolId={activeTool.id}
                  title={activeTool.title}
                  uiKind={activeTool.uiKind}
                  pluginSlug={activeTool.pluginSlug}
                  pluginToolSlug={activeTool.pluginToolSlug}
                  returnScope={activeToolHandoff?.returnScope}
                  returnOrgId={activeToolHandoff?.returnOrgId}
                  initialInput={activeToolHandoff?.initialInput}
                  captureContextRef={onReferenceToolView ? captureContextRef : undefined}
                  onOpenTool={handleOpenToolFromA2UI}
                  onOpenLink={onOpenLink}
                  onUsageChanged={onToolsChanged}
                />
              </div>
            ) : (
              <div className="pp-ws-tools-schema">
                <ToolSchemaForm
                  key={hostKey}
                  schema={activeTool.inputSchema}
                  submitLabel={tr("运行", "Run")}
                  running={activeSchemaRun?.running}
                  disabled={!activeTool.enabled}
                  result={activeSchemaRun?.result}
                  error={activeSchemaRun?.error}
                  onRun={handleSchemaRun}
                  onOpenLink={onOpenLink}
                  captureContextRef={onReferenceToolView ? captureContextRef : undefined}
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
    enabledTools,
    capturing,
    handleOpenToolFromA2UI,
    handleReferenceToolView,
    handleSchemaRun,
    onOpenGlobalTools,
    onOpenLink,
    onReferenceToolView,
    onToolsChanged,
    hostKey,
    activeSchemaRun,
    tr,
  ]);

  return {
    extension,
    enabledTools,
    activeTool,
  };
}
