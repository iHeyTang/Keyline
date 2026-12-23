import { toolSource } from "./workbench-context";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { WorkbenchToolPanel } from "../a2ui/WorkbenchToolPanel";
import { useI18n } from "../shared/i18n";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
import type { ConversationSidebarExtension } from "./ConversationSidebar";
import type { SidebarTabInstance } from "./conversation-sidebar-tabs";
import { resolveConversationSidebarTools } from "./conversation-tool-routing";
import { TaskToolBar, TaskToolPicker } from "./TaskToolPicker";
import { ToolGlyph } from "./ToolGlyph";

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
  onBindTabTool?: (tabId: string, tool: ConversationSidebarToolHandoff, title?: string) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onReferenceToolView?: (tool: ToolRegistryRecord, context: ToolViewContext) => void;
}

interface SidebarToolTabPanelProps {
  tabId: string;
  tools: readonly ToolRegistryRecord[];
  enabledTools: readonly ToolRegistryRecord[];
  taskPickerScope?: string;
  tool: ToolRegistryRecord | null;
  handoff: ConversationSidebarToolHandoff | null;
  reloadNonce: number;
  open: boolean;
  active: boolean;
  choosing: boolean;
  onStartChoosing: () => void;
  onDismissPicker: () => void;
  onSelectTool: (toolId: string, handoff?: Omit<ConversationSidebarToolHandoff, "toolId">) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onReferenceToolView?: (tool: ToolRegistryRecord, context: ToolViewContext) => void;
  captureContextRef: MutableRefObject<ToolContextCapture | null>;
  capturing: boolean;
  onTriggerReference: () => void;
}

function SidebarToolTabPanel({
  tools,
  enabledTools,
  taskPickerScope,
  tool,
  handoff,
  reloadNonce,
  open,
  active,
  choosing,
  onStartChoosing,
  onDismissPicker,
  onSelectTool,
  onOpenGlobalTools,
  onToolsChanged,
  onOpenLink,
  onReferenceToolView,
  captureContextRef,
  capturing,
  onTriggerReference,
}: SidebarToolTabPanelProps) {
  const { tr } = useI18n();
  const hostKey = JSON.stringify([
    tool?.id, tool?.version, handoff?.returnOrgId, handoff?.returnScope,
    handoff?.nonce, reloadNonce,
  ]);
  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const target = tools.find((t) => t.id === nextToolId || t.slug === nextToolId);
    const hasInitialInput = Boolean(initialInput && Object.keys(initialInput).length > 0);
    if (!pinned && target?.enabled) {
      onSelectTool(target.id, hasInitialInput ? { initialInput, nonce: Date.now() } : undefined);
      return;
    }
    void openPinnedToolWindow({
      toolId: target?.id ?? nextToolId,
      title: target?.title,
      initialInput,
      returnScope: handoff?.returnScope,
      returnOrgId: handoff?.returnOrgId,
    }).catch(() => {});
  }, [onSelectTool, tools, handoff?.returnScope, handoff?.returnOrgId]);

  const picker = (
    <TaskToolPicker
      key={taskPickerScope ?? "picker"}
      tools={enabledTools}
      current={tool}
      onBack={onDismissPicker}
      onSelect={(toolId) => {
        onDismissPicker();
        if (tool?.id !== toolId) onSelectTool(toolId);
      }}
    />
  );

  if (!tool) {
    return open && active ? picker : null;
  }

  const supportsA2UI = toolSupportsA2UIPanel(tool);
  const openFullPage = onOpenGlobalTools ? () => onOpenGlobalTools(tool.id) : undefined;

  return (
    <TaskToolSession key={hostKey} open={open && active}>
      {open && active && choosing && picker}
      <div className="pp-ws-tools-wrap" hidden={!open || !active || choosing}>
        {taskPickerScope ? (
          <TaskToolBar tool={tool} onChoose={onStartChoosing} onOpen={openFullPage} />
        ) : (
          <div className="pp-ws-tools-head" aria-label={tr("侧栏工具", "Sidebar tool")}>
            <div className="pp-ws-tools-single-title">
              <ToolSparkMiniGlyph />
              <span>{tool.title}</span>
            </div>
            {onReferenceToolView && (
              <Button
                type="button"
                variant="capsule"
                size="small"
                className="pp-ws-tools-reference"
                disabled={capturing}
                onMouseDown={(event) => event.preventDefault()}
                onClick={onTriggerReference}
              >
                {tr("引用当前视图", "Reference current view")}
              </Button>
            )}
          </div>
        )}

        <div className={supportsA2UI ? "pp-ws-tools-a2ui" : "pp-ws-tools-schema"}>
          <WorkbenchToolPanel
            form={supportsA2UI ? undefined : { schema: tool.inputSchema }}
            placement="task"
            version={tool.version}
            transferId={handoff?.nonce}
            key={hostKey}
            toolId={tool.id}
            title={tool.title}
            uiKind={tool.uiKind}
            pluginSlug={tool.pluginSlug}
            pluginToolSlug={tool.pluginToolSlug}
            returnScope={handoff?.returnScope}
            returnOrgId={handoff?.returnOrgId}
            initialInput={handoff?.initialInput}
            captureContextRef={captureContextRef}
            onOpenTool={handleOpenToolFromA2UI}
            onOpenLink={onOpenLink}
            onUsageChanged={onToolsChanged}
          />
        </div>
      </div>
    </TaskToolSession>
  );
}

export function useConversationToolsExtension({
  tools,
  taskPickerScope,
  selectedToolId,
  toolHandoff,
  reloadNonce = 0,
  onSelectToolId,
  onBindTabTool,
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
  const [choosingTabIds, setChoosingTabIds] = useState<ReadonlySet<string>>(() => new Set());
  const choosing = Boolean(taskPickerScope && pickingFor === hostSession);
  const dismissPicker = useCallback(() => {
    setPickingFor(null);
    setChoosingTabIds(new Set());
  }, []);
  const activeHostSession = useRef(hostSession);
  activeHostSession.current = hostSession;
  const [capturing, setCapturing] = useState(false);
  const captureContextRef = useRef<ToolContextCapture>(null);
  const tabCaptureRefs = useRef<Map<string, MutableRefObject<ToolContextCapture | null>>>(new Map());
  const getTabCaptureRef = useCallback((tabId: string): MutableRefObject<ToolContextCapture | null> => {
    let ref = tabCaptureRefs.current.get(tabId);
    if (!ref) {
      ref = { current: null };
      tabCaptureRefs.current.set(tabId, ref);
    }
    return ref;
  }, []);

  const resolveToolForTab = useCallback((tab?: SidebarTabInstance) => {
    if (!tab) return { tool: activeTool, handoff: activeToolHandoff };
    const binding = tab.tool;
    if (!binding?.toolId) return { tool: null, handoff: null };
    const matched = enabledTools.find((item) => item.id === binding.toolId || item.slug === binding.toolId) ?? null;
    return { tool: matched, handoff: matched ? binding : null };
  }, [activeTool, activeToolHandoff, enabledTools]);

  const setTabChoosing = useCallback((tabId: string, next: boolean) => {
    setChoosingTabIds((prev) => {
      const has = prev.has(tabId);
      if (has === next) return prev;
      const copy = new Set(prev);
      if (next) copy.add(tabId);
      else copy.delete(tabId);
      return copy;
    });
  }, []);

  const handleReferenceTabToolView = useCallback(async (tab: SidebarTabInstance | undefined, targetTool: ToolRegistryRecord | null) => {
    if (!targetTool || !onReferenceToolView || capturing) return;
    setCapturing(true);
    try {
      const ref = tab ? getTabCaptureRef(tab.id) : captureContextRef;
      const capture = ref.current;
      const context = await capture?.().catch(() => ({})) ?? {};
      if (ref.current === capture) {
        onReferenceToolView(targetTool, context);
      }
    } finally {
      setCapturing(false);
    }
  }, [capturing, getTabCaptureRef, onReferenceToolView]);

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
    const tab = {
      id: "tools",
      label: tr("工具", "Tools"),
      icon: "tools" as const,
      keepAlive: true,
    };

    const resolveTabLabel = (tabInstance: SidebarTabInstance) => {
      const { tool } = resolveToolForTab(tabInstance);
      return tool?.title ?? tabInstance.title ?? tr("工具", "Tools");
    };

    const renderTabIcon = (tabInstance: SidebarTabInstance) => {
      const { tool } = resolveToolForTab(tabInstance);
      if (!tool) return null;
      return <ToolGlyph tool={tool} />;
    };

    const resolveTabWorkbenchSource = (tabInstance: SidebarTabInstance) => {
      const { tool, handoff } = resolveToolForTab(tabInstance);
      if (!tool || choosingTabIds.has(tabInstance.id)) return null;
      const tabHostKey = JSON.stringify([
        tool.id, tool.version, handoff?.returnOrgId, handoff?.returnScope, handoff?.nonce, reloadNonce,
      ]);
      return toolSource(tool.id, tool.title, tabHostKey, getTabCaptureRef(tabInstance.id));
    };

    const onTabReselect = taskPickerScope
      ? (tabInstance: SidebarTabInstance) => {
        const { tool } = resolveToolForTab(tabInstance);
        if (!tool) return;
        setTabChoosing(tabInstance.id, !choosingTabIds.has(tabInstance.id));
      }
      : undefined;

    const onTabEscape = (tabInstance: SidebarTabInstance) => {
      if (choosingTabIds.has(tabInstance.id)) {
        setTabChoosing(tabInstance.id, false);
        return true;
      }
      return false;
    };

    const renderTabbedHeaderActions = (tabInstance: SidebarTabInstance, usesExternalHeader: boolean) => {
      const { tool } = resolveToolForTab(tabInstance);
      if (!tool) return null;
      const isChoosingTab = Boolean(taskPickerScope && choosingTabIds.has(tabInstance.id));
      const openFull = onOpenGlobalTools ? () => onOpenGlobalTools(tool.id) : undefined;
      return (
        <>
          {taskPickerScope && !isChoosingTab && onReferenceToolView && (
            <Tooltip content={tr("引用当前视图", "Reference current view")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn pp-task-tool-reference" : "pp-ws-icon-btn"}
                aria-label={tr("引用当前视图", "Reference current view")}
                disabled={capturing}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => { void handleReferenceTabToolView(tabInstance, tool); }}
              >
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                  <path d="M2.5 3v10M6 4h7.5M6 8h7.5M6 12h4" />
                </svg>
              </button>
            )} />
          )}
          {!taskPickerScope && openFull && (
            <Tooltip content={tr("打开完整工具页（数据与设置）", "Open full Tools page (data & settings)")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label={tr("打开完整工具页", "Open full Tools page")}
                onClick={openFull}
              >
                <ToolboxManageGlyph />
              </button>
            )} />
          )}
        </>
      );
    };

    const renderTabbedContent = (tabInstance: SidebarTabInstance, open: boolean, active: boolean) => {
      const { tool, handoff } = resolveToolForTab(tabInstance);
      const isChoosingTab = Boolean(taskPickerScope && choosingTabIds.has(tabInstance.id));
      const capRef = getTabCaptureRef(tabInstance.id);
      return (
        <SidebarToolTabPanel
          key={tabInstance.id}
          tabId={tabInstance.id}
          tools={tools}
          enabledTools={enabledTools}
          taskPickerScope={taskPickerScope}
          tool={tool}
          handoff={handoff}
          reloadNonce={reloadNonce}
          open={open}
          active={active}
          choosing={isChoosingTab}
          onStartChoosing={() => setTabChoosing(tabInstance.id, true)}
          onDismissPicker={() => setTabChoosing(tabInstance.id, false)}
          onSelectTool={(nextToolId, nextHandoff) => {
            const matched = tools.find((t) => t.id === nextToolId || t.slug === nextToolId);
            if (onBindTabTool) {
              onBindTabTool(tabInstance.id, { toolId: nextToolId, ...nextHandoff }, matched?.title);
            } else {
              onSelectToolId(nextToolId, nextHandoff);
            }
          }}
          onOpenGlobalTools={onOpenGlobalTools}
          onToolsChanged={onToolsChanged}
          onOpenLink={onOpenLink}
          onReferenceToolView={onReferenceToolView}
          captureContextRef={capRef}
          capturing={capturing}
          onTriggerReference={() => { void handleReferenceTabToolView(tabInstance, tool); }}
        />
      );
    };

    if (!activeTool) {
      return {
        ...tab,
        workbenchSource: null,
        resolveTabLabel,
        renderTabIcon,
        resolveTabWorkbenchSource,
        onTabReselect,
        onTabEscape,
        renderHeaderActions: ({ usesExternalHeader, tab: tabInstance }) => (
          tabInstance ? renderTabbedHeaderActions(tabInstance, usesExternalHeader) : null
        ),
        renderContent: ({ open, active, tab: tabInstance }) => (
          tabInstance
            ? renderTabbedContent(tabInstance, open, active)
            : (open && active ? picker : null)
        ),
      };
    }
    const supportsA2UI = toolSupportsA2UIPanel(activeTool);
    const openFullPage = onOpenGlobalTools ? () => onOpenGlobalTools(activeTool.id) : undefined;
    const chooseTool = () => setPickingFor(hostSession);

    return {
      ...tab,
      workbenchSource: choosing ? null : toolSource(activeTool.id, activeTool.title, hostKey, captureContextRef),
      resolveTabLabel,
      renderTabIcon,
      resolveTabWorkbenchSource,
      onReselect: taskPickerScope ? (choosing ? dismissPicker : chooseTool) : undefined,
      onTabReselect,
      onEscape: choosing ? () => { dismissPicker(); return true; } : undefined,
      onTabEscape,
      renderHeaderActions: ({ usesExternalHeader, tab: tabInstance }) => (
        tabInstance ? renderTabbedHeaderActions(tabInstance, usesExternalHeader) : (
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
        )
      ),
      renderContent: ({ open, active, tab: tabInstance }) => (
        tabInstance ? renderTabbedContent(tabInstance, open, active) : (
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
        )
      ),
    };
  }, [
    activeTool,
    activeToolHandoff,
    tools,
    enabledTools,
    taskPickerScope,
    onSelectToolId,
    onBindTabTool,
    choosing,
    choosingTabIds,
    dismissPicker,
    hostSession,
    capturing,
    handleOpenToolFromA2UI,
    handleReferenceToolView,
    handleReferenceTabToolView,
    resolveToolForTab,
    getTabCaptureRef,
    setTabChoosing,
    reloadNonce,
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
