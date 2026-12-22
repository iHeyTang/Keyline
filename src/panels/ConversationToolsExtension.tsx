import { toolSource } from "./workbench-context";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { WorkbenchToolPanel } from "../a2ui/WorkbenchToolPanel";
import { useI18n } from "../shared/i18n";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
import type { ConversationSidebarExtension } from "./ConversationSidebar";
import { resolveConversationSidebarTools } from "./conversation-tool-routing";
import { TaskToolBar, TaskToolPicker } from "./TaskToolPicker";

// Collapsing an already open task sidebar should not restart the tool. A saved
// selection must not launch a hidden tool when returning to a collapsed task.
function TaskToolSession({ open, children }: { open: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  useLayoutEffect(() => { if (open) setOpened(true); }, [open]);
  return open || opened ? children : null;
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

export interface ConversationSidebarToolHandoff {
  returnScope?: string;
  returnOrgId?: string;
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce?: number;
}

export interface UseConversationToolsExtensionOptions {
  tools: readonly ToolRegistryRecord[];
  taskPickerScope?: string;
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
  taskPickerScope,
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
  dismissPicker: () => void;
} {
  const { tr } = useI18n();
  const { enabledTools, activeTool } = useMemo(
    () => resolveConversationSidebarTools({ tools, selectedToolId, taskPicker: Boolean(taskPickerScope) }),
    [tools, selectedToolId, taskPickerScope],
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
  const [pickingFor, setPickingFor] = useState<typeof hostSession | null>(null);
  const choosing = Boolean(taskPickerScope && pickingFor === hostSession);
  const dismissPicker = useCallback(() => setPickingFor(null), []);
  const activeHostSession = useRef(hostSession);
  activeHostSession.current = hostSession;
  const [capturing, setCapturing] = useState(false);
  const captureContextRef = useRef<ToolContextCapture>(null);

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
    if (!taskPickerScope && !activeTool) return null;
    const picker = (
      <TaskToolPicker
        key={taskPickerScope}
        tools={enabledTools}
        current={activeTool}
        onBack={dismissPicker}
        onSelect={(toolId) => {
          dismissPicker();
          if (activeTool?.id !== toolId) onSelectToolId(toolId);
        }}
      />
    );
    const tab = { id: "tools", label: tr("工具", "Tools") };
    if (!activeTool) return { ...tab, workbenchSource: null, renderContent: ({ open, active }) => open && active ? picker : null };
    const supportsA2UI = toolSupportsA2UIPanel(activeTool);
    const openFullPage = onOpenGlobalTools ? () => onOpenGlobalTools(activeTool.id) : undefined;
    const chooseTool = () => setPickingFor(hostSession);

    return {
      ...tab,
      workbenchSource: choosing ? null : toolSource(activeTool.id, activeTool.title, hostKey, captureContextRef),
      onReselect: taskPickerScope ? (choosing ? dismissPicker : chooseTool) : undefined,
      onEscape: choosing ? () => { dismissPicker(); return true; } : undefined,
      renderHeaderActions: ({ usesExternalHeader }) => (
        <>
          {taskPickerScope && !choosing && onReferenceToolView && (
            <Tooltip content={tr("引用当前视图", "Reference current view")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn pp-task-tool-reference" : "pp-ws-icon-btn"}
                aria-label={tr("引用当前视图", "Reference current view")}
                disabled={capturing}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => { void handleReferenceToolView(); }}
              >
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                  <path d="M2.5 3v10M6 4h7.5M6 8h7.5M6 12h4" />
                </svg>
              </button>
            )} />
          )}
          {!taskPickerScope && openFullPage && (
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
        active && (open || taskPickerScope) ? (
          <TaskToolSession key={hostKey} open={open}>
            {open && choosing && picker}
            <div className="pp-ws-tools-wrap" hidden={!open || choosing}>
              {taskPickerScope ? (
                <TaskToolBar tool={activeTool} onChoose={chooseTool} onOpen={openFullPage} />
              ) : (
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
              )}

              <div className={supportsA2UI ? "pp-ws-tools-a2ui" : "pp-ws-tools-schema"}>
                <WorkbenchToolPanel
                  form={supportsA2UI ? undefined : { schema: activeTool.inputSchema }}
                  placement="task"
                  version={activeTool.version}
                  transferId={activeToolHandoff?.nonce}
                  key={hostKey}
                  toolId={activeTool.id}
                  title={activeTool.title}
                  uiKind={activeTool.uiKind}
                  pluginSlug={activeTool.pluginSlug}
                  pluginToolSlug={activeTool.pluginToolSlug}
                  returnScope={activeToolHandoff?.returnScope}
                  returnOrgId={activeToolHandoff?.returnOrgId}
                  initialInput={activeToolHandoff?.initialInput}
                  captureContextRef={captureContextRef}
                  onOpenTool={handleOpenToolFromA2UI}
                  onOpenLink={onOpenLink}
                  onUsageChanged={onToolsChanged}
                />
              </div>
            </div>
          </TaskToolSession>
        ) : null
      ),
    };
  }, [
    activeTool,
    activeToolHandoff,
    enabledTools,
    taskPickerScope,
    onSelectToolId,
    choosing,
    dismissPicker,
    hostSession,
    capturing,
    handleOpenToolFromA2UI,
    handleReferenceToolView,
    onOpenGlobalTools,
    onOpenLink,
    onReferenceToolView,
    onToolsChanged,
    hostKey,
    tr,
  ]);

  return {
    extension,
    enabledTools,
    activeTool,
    dismissPicker,
  };
}
