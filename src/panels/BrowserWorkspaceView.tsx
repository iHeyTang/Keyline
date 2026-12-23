import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  AgentProfile,
  BrowserTabSnapshot,
  BrowserWorkspaceSnapshot,
  MatterSummary,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import type { BrowserConversationScope } from "../shared/browser-library";
import { useI18n } from "../shared/i18n";
import { resolveMatterStatusIconKind } from "../shared/matter-disposition";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
import type { ToolContextCapture } from "../shared/tool-view-context";
import {
  ConversationSidebar,
  ConversationSidebarDrawer,
  ConversationSidebarToggle,
  SidebarOpenFullGlyph,
  SidebarSettingsGlyph,
  useConversationSidebar,
  type ConversationSidebarExtension,
  type SidebarLauncherRecommendation,
} from "./ConversationSidebar";
import { browserWorkbenchSource } from "./ConversationBrowserExtension";
import {
  useConversationToolsExtension,
  type ConversationSidebarToolHandoff,
} from "./ConversationToolsExtension";
import {
  activateSidebarTab,
  bindToolToSidebarTab,
  closeSidebarTab,
  createInitialSidebarTabGroup,
  getActiveSidebarTab,
  openExtensionInSidebarTabs,
  openNewBlankSidebarTab,
  reconcileSidebarTabs,
  type SidebarTabGroupState,
} from "./conversation-sidebar-tabs";
import { DeskHeader } from "./DeskHeader";
import { EmbeddedBrowserView } from "./EmbeddedBrowserView";
import { CONVERSATION_STREAM_MIN_WIDTH, solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { PartnerAvatar } from "./PartnerAvatar";
import { buildPluginSidebarExtensions } from "./sidebar-plugin-extensions";
import {
  TOOL_SIDEBAR_MIN,
  ToolPartnerChooser,
  ToolTaskChooser,
  type ToolWorkbenchPartner,
  type ToolWorkbenchTask,
} from "./ToolWorkbenchSidebar";
import { useWorkspacePluginContributions } from "./WorkspaceBottomDrawer";
import { MainWorkbenchSource, type WorkbenchSource } from "./workbench-context";

export interface BrowserWorkspaceViewProps {
  orgId?: string;
  headerLeading?: ReactNode;
  snapshot: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  preferredTabId?: string | null;
  occluded?: boolean;
  agents: readonly AgentProfile[];
  matters: readonly MatterSummary[];
  recentMatterId?: string | null;
  tools: readonly ToolRegistryRecord[];
  browserTask?: ToolWorkbenchTask;
  browserPartner?: ToolWorkbenchPartner;
  onSelectBrowserMatter?: (matter: MatterSummary) => void;
  onSelectBrowserPartner?: (agent: AgentProfile) => void;
  onCreateBrowserTask?: (ownerAgentId?: string) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onOpenSettings?: () => void;
  onSidebarPartnerVisibleChange?: (visible: boolean) => void;
  onWorkbenchSourceChange?: (source: WorkbenchSource | null) => void;
}

function SideActionGlyph({ name }: { name: "back" | "plus" }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === "back" ? <path d="m10 3-5 5 5 5" /> : <path d="M3 8h10M8 3v10" />}
    </svg>
  );
}

export const BrowserWorkspaceView = memo(function BrowserWorkspaceView({
  orgId,
  headerLeading,
  snapshot,
  onSnapshotChange,
  preferredTabId,
  occluded = false,
  agents,
  matters,
  recentMatterId,
  tools,
  browserTask,
  browserPartner,
  onSelectBrowserMatter,
  onSelectBrowserPartner,
  onCreateBrowserTask,
  onOpenGlobalTools,
  onToolsChanged,
  onOpenLink,
  onOpenSettings,
  onSidebarPartnerVisibleChange,
  onWorkbenchSourceChange,
}: BrowserWorkspaceViewProps) {
  const { tr } = useI18n();
  const [contentRef, contentWidth] = useContainerWidth<HTMLDivElement>();
  const [displayedTab, setDisplayedTab] = useState<Pick<BrowserTabSnapshot, "tabId" | "url"> | null>(null);
  const [tabGroup, setTabGroup] = useState<SidebarTabGroupState>(() => createInitialSidebarTabGroup("blank"));
  const tabGroupRef = useRef(tabGroup);
  tabGroupRef.current = tabGroup;
  const [tabMatterIds, setTabMatterIds] = useState<Record<string, string | null>>({});
  const [tabPartnerIds, setTabPartnerIds] = useState<Record<string, string | null>>({});
  const [launcherFocusNonce, setLauncherFocusNonce] = useState(0);
  const [selectedToolHandoff, setSelectedToolHandoff] = useState<ConversationSidebarToolHandoff | null>(null);
  const pluginCapture = useRef<ToolContextCapture>(null);

  const sidebar = useConversationSidebar({
    widthStorageKey: "keyline.paperclip.browserSidebarWidth",
    defaultWidth: 380,
    minWidth: TOOL_SIDEBAR_MIN,
    defaultExtensionId: "blank",
  });

  const activeTab = useMemo(() => getActiveSidebarTab(tabGroup), [tabGroup]);
  const activeExtensionId = activeTab?.extensionId ?? "blank";

  const paneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: contentWidth,
      centerMin: CONVERSATION_STREAM_MIN_WIDTH,
      right: {
        open: sidebar.open && !sidebar.fullscreen,
        desired: sidebar.width,
        min: TOOL_SIDEBAR_MIN,
      },
    }),
    [contentWidth, sidebar.open, sidebar.fullscreen, sidebar.width],
  );

  const roster = useMemo(
    () => agents.filter((a) => !a.archived && (!orgId || !a.orgId || a.orgId === orgId)),
    [agents, orgId],
  );
  const workspaceTasks = useMemo(
    () => matters.filter((m) => !orgId || !m.task.orgId || m.task.orgId === orgId),
    [matters, orgId],
  );
  const currentTask = browserTask ? workspaceTasks.find((m) => m.task.id === browserTask.matterId) : undefined;
  const currentPartner = browserPartner ? roster.find((a) => a.id === browserPartner.agentId) : undefined;

  const partnerTabVisible = sidebar.open && activeExtensionId === "partners" && Boolean(currentPartner);
  useEffect(() => {
    onSidebarPartnerVisibleChange?.(partnerTabVisible);
  }, [partnerTabVisible, onSidebarPartnerVisibleChange]);
  useEffect(() => () => { onSidebarPartnerVisibleChange?.(false); }, [onSidebarPartnerVisibleChange]);

  const openSidebarTab = useCallback((
    extensionId: string,
    opts?: {
      tool?: ConversationSidebarToolHandoff | null;
      title?: string;
      multiInstance?: boolean;
      initialMatterId?: string | null;
      initialPartnerId?: string | null;
    },
  ) => {
    const next = openExtensionInSidebarTabs(tabGroupRef.current, {
      extensionId,
      tool: opts?.tool,
      title: opts?.title,
      multiInstance: opts?.multiInstance,
    });
    tabGroupRef.current = next;
    setTabGroup(next);
    const targetTabId = next.activeTabId;
    if (extensionId === "tasks") {
      if (opts?.initialMatterId !== undefined) {
        setTabMatterIds((all) => ({ ...all, [targetTabId]: opts.initialMatterId ?? null }));
      } else {
        setTabMatterIds((all) => (targetTabId in all ? all : { ...all, [targetTabId]: null }));
      }
    }
    if (extensionId === "partners") {
      if (opts?.initialPartnerId !== undefined) {
        setTabPartnerIds((all) => ({ ...all, [targetTabId]: opts.initialPartnerId ?? null }));
      } else {
        setTabPartnerIds((all) => (targetTabId in all ? all : { ...all, [targetTabId]: null }));
      }
    }
    sidebar.setOpen(true);
  }, [sidebar]);

  const handleSelectSidebarTab = useCallback((tabId: string) => {
    const target = tabGroup.tabs.find((t) => t.id === tabId);
    setTabGroup((prev) => activateSidebarTab(prev, tabId));
    if (!target) return;
    if (target.extensionId === "tasks") {
      const savedMatterId = tabMatterIds[tabId] ?? null;
      if (savedMatterId) {
        const matched = workspaceTasks.find((m) => m.task.id === savedMatterId);
        if (matched && matched.task.id !== currentTask?.task.id) {
          onSelectBrowserMatter?.(matched);
        }
      } else if (browserTask && currentTask) {
        browserTask.onClose();
      }
    } else if (target.extensionId === "partners") {
      const savedPartnerId = tabPartnerIds[tabId] ?? null;
      if (savedPartnerId) {
        const matched = roster.find((a) => a.id === savedPartnerId);
        if (matched && matched.id !== currentPartner?.id) {
          onSelectBrowserPartner?.(matched);
        }
      } else if (browserPartner && currentPartner) {
        browserPartner.onClose();
      }
    }
  }, [
    tabGroup.tabs,
    tabMatterIds,
    tabPartnerIds,
    workspaceTasks,
    roster,
    currentTask,
    currentPartner,
    browserTask,
    browserPartner,
    onSelectBrowserMatter,
    onSelectBrowserPartner,
  ]);

  const toggleSidebarPluginPanel = useCallback((pluginSlug: string, panelId: string) => {
    const extId = `plugin:${pluginSlug}:${panelId}`;
    if (sidebar.open && activeExtensionId === extId) {
      sidebar.setOpen(false);
      return;
    }
    openSidebarTab(extId);
  }, [sidebar, activeExtensionId, openSidebarTab]);

  const openSidebarPluginPanel = useCallback((pluginSlug: string, panelId: string) => {
    openSidebarTab(`plugin:${pluginSlug}:${panelId}`);
  }, [openSidebarTab]);

  const workspacePlugins = useWorkspacePluginContributions({
    enabled: true,
    taskId: currentTask?.task.id,
    rootTaskId: currentTask?.task.id,
    projectId: currentTask?.task.projectId ?? undefined,
    channelId: currentPartner ? (browserPartner?.channelId ?? undefined) : undefined,
    onOpenSidebarPanel: openSidebarPluginPanel,
    onToggleSidebarPanel: toggleSidebarPluginPanel,
  });

  const openUrlInMainBrowser = useCallback((url: string) => {
    if (!url) return;
    void invoke<BrowserWorkspaceSnapshot | { tabId?: string; snapshot?: BrowserWorkspaceSnapshot }>("agent_workspace_rpc", {
      method: "browser_tab_create",
      args: { url, newTab: true, activate: true },
    })
      .then((res) => {
        const snap = res && "tabs" in res ? res : res?.snapshot;
        if (snap && "tabs" in snap) onSnapshotChange?.(snap);
      })
      .catch(() => { onOpenLink?.(url); });
  }, [onSnapshotChange, onOpenLink]);

  const browserToolsExt = useConversationToolsExtension({
    tools,
    taskPickerScope: "browser",
    selectedToolId: selectedToolHandoff?.toolId ?? null,
    toolHandoff: selectedToolHandoff,
    onSelectToolId: (toolId, handoff) => {
      const matched = tools.find((item) => item.id === toolId || item.slug === toolId);
      const next: ConversationSidebarToolHandoff = { toolId, ...handoff };
      setSelectedToolHandoff(next);
      openSidebarTab("tools", { tool: next, title: matched?.title });
    },
    onBindTabTool: (tabId, tool, title) => {
      setSelectedToolHandoff(tool);
      setTabGroup((prev) => bindToolToSidebarTab(prev, tabId, tool, title));
    },
    onOpenGlobalTools,
    onToolsChanged,
    onOpenLink,
  });

  const browserSurface = useMemo(
    () => (occluded ? null : browserWorkbenchSource(displayedTab)),
    [occluded, displayedTab],
  );
  useEffect(() => {
    onWorkbenchSourceChange?.(browserSurface);
  }, [browserSurface, onWorkbenchSourceChange]);
  useEffect(() => () => { onWorkbenchSourceChange?.(null); }, [onWorkbenchSourceChange]);

  const browserQuoteTarget = useMemo<{ scope: BrowserConversationScope; canQuote: boolean }>(() => {
    if (sidebar.open && activeExtensionId === "tasks" && currentTask) {
      return { scope: { kind: "matter", taskId: currentTask.task.id }, canQuote: true };
    }
    if (sidebar.open && activeExtensionId === "partners" && currentPartner && browserPartner?.channelId) {
      return {
        scope: { kind: "agent", channelId: browserPartner.channelId, agentId: currentPartner.id },
        canQuote: true,
      };
    }
    return { scope: { kind: "agent" }, canQuote: false };
  }, [sidebar.open, activeExtensionId, currentTask, currentPartner, browserPartner?.channelId]);

  const pluginExtensions = useMemo(
    () => buildPluginSidebarExtensions({
      panels: workspacePlugins.sidebarPanels,
      context: workspacePlugins.context,
      captureRef: pluginCapture,
      onOpenBrowserUrl: openUrlInMainBrowser,
      onCloseDrawer: () => sidebar.setOpen(false),
      onOpenPanel: workspacePlugins.openPanel,
      onRefreshWorkspace: () => { void workspacePlugins.reload(); },
    }),
    [workspacePlugins, openUrlInMainBrowser, sidebar],
  );

  const backToTasks = tr("返回任务列表", "Back to task list");
  const backToPartners = tr("返回伙伴列表", "Back to partner list");
  const openPartnerLabel = tr("在伙伴页打开", "Open in Partners");
  const newTaskLabel = tr("新建任务", "New task");

  const extensions = useMemo<ConversationSidebarExtension[]>(() => [
    {
      id: "tasks",
      label: tr("任务", "Tasks"),
      icon: "tasks",
      resolveTabLabel: (tab) => {
        const mappedId = tab.id in tabMatterIds ? tabMatterIds[tab.id] : currentTask?.task.id;
        const matched = mappedId ? workspaceTasks.find((m) => m.task.id === mappedId) : undefined;
        return matched?.task.title ?? tr("任务", "Tasks");
      },
      renderTabIcon: (tab) => {
        const mappedId = tab.id in tabMatterIds ? tabMatterIds[tab.id] : currentTask?.task.id;
        const matched = mappedId ? workspaceTasks.find((m) => m.task.id === mappedId) : undefined;
        return matched ? <MatterStatusGlyph kind={resolveMatterStatusIconKind(matched)} /> : null;
      },
      onTabReselect: (tab) => {
        if (tabMatterIds[tab.id]) {
          setTabMatterIds((all) => ({ ...all, [tab.id]: null }));
          browserTask?.onClose();
        }
      },
      onReselect: currentTask ? browserTask?.onClose : undefined,
      renderContent: ({ open, tab }) => {
        if (!open) return null;
        const tabKey = tab?.id ?? "default";
        const mappedId = tabKey in tabMatterIds ? tabMatterIds[tabKey] : currentTask?.task.id;
        const showDetail = Boolean(browserTask && currentTask && mappedId === currentTask.task.id);
        return showDetail && browserTask && currentTask ? (
          <div className="tools-side">
            <div className="tools-side-top">
              <button
                type="button"
                className="tools-side-topic"
                aria-label={backToTasks}
                title={backToTasks}
                onClick={() => {
                  setTabMatterIds((all) => ({ ...all, [tabKey]: null }));
                  browserTask.onClose();
                }}
              >
                <SideActionGlyph name="back" />
                <span>{currentTask.task.title}</span>
              </button>
              <button
                type="button"
                className="tools-side-action"
                onMouseDown={(e) => e.preventDefault()}
                onClick={browserTask.onOpen}
                title={tr("在任务工作台打开", "Open in Tasks")}
              >
                <SidebarOpenFullGlyph />
                <span>{tr("在任务中打开", "Open Task")}</span>
              </button>
            </div>
            <MainWorkbenchSource.Provider value={browserSurface}>
              {browserTask.content}
            </MainWorkbenchSource.Provider>
          </div>
        ) : (
          <ToolTaskChooser
            matters={workspaceTasks}
            agents={roster}
            recentId={recentMatterId}
            onSelect={(matter) => {
              setTabMatterIds((all) => ({ ...all, [tabKey]: matter.task.id }));
              onSelectBrowserMatter?.(matter);
            }}
            onCreate={() => { onCreateBrowserTask?.(); }}
          />
        );
      },
    },
    {
      id: "partners",
      label: tr("伙伴", "Partners"),
      icon: "partners",
      resolveTabLabel: (tab) => {
        const mappedId = tab.id in tabPartnerIds ? tabPartnerIds[tab.id] : currentPartner?.id;
        const matched = mappedId ? roster.find((a) => a.id === mappedId) : undefined;
        return matched?.name ?? tr("伙伴", "Partners");
      },
      renderTabIcon: (tab) => {
        const mappedId = tab.id in tabPartnerIds ? tabPartnerIds[tab.id] : currentPartner?.id;
        const matched = mappedId ? roster.find((a) => a.id === mappedId) : undefined;
        return matched ? <PartnerAvatar agent={matched} size="xs" animated={false} /> : null;
      },
      onTabReselect: (tab) => {
        if (tabPartnerIds[tab.id]) {
          setTabPartnerIds((all) => ({ ...all, [tab.id]: null }));
          browserPartner?.onClose();
        }
      },
      onReselect: currentPartner ? browserPartner?.onClose : undefined,
      renderContent: ({ open, tab }) => {
        if (!open) return null;
        const tabKey = tab?.id ?? "default";
        const mappedId = tabKey in tabPartnerIds ? tabPartnerIds[tabKey] : currentPartner?.id;
        const showDetail = Boolean(browserPartner && currentPartner && mappedId === currentPartner.id);
        return showDetail && browserPartner && currentPartner ? (
          <div className="tools-side tools-side-chat">
            <div className="tools-side-top">
              <button
                type="button"
                className="tools-side-topic"
                aria-label={backToPartners}
                title={backToPartners}
                onClick={() => {
                  setTabPartnerIds((all) => ({ ...all, [tabKey]: null }));
                  browserPartner.onClose();
                }}
              >
                <SideActionGlyph name="back" />
                <PartnerAvatar agent={currentPartner} size="xs" />
                <span>{currentPartner.name}</span>
              </button>
              {onCreateBrowserTask && (
                <button type="button" className="tools-side-action" onClick={() => onCreateBrowserTask(currentPartner.id)}>
                  <SideActionGlyph name="plus" />
                  <span>{newTaskLabel}</span>
                </button>
              )}
              <button
                type="button"
                className="tools-side-action tools-side-open"
                disabled={!browserPartner.channelId}
                onClick={browserPartner.onOpen}
                aria-label={openPartnerLabel}
                title={openPartnerLabel}
              >
                <SidebarOpenFullGlyph />
                <span>{openPartnerLabel}</span>
              </button>
            </div>
            <MainWorkbenchSource.Provider value={browserSurface}>
              {browserPartner.content}
            </MainWorkbenchSource.Provider>
          </div>
        ) : (
          <ToolPartnerChooser
            agents={roster}
            onChoose={(agent) => {
              setTabPartnerIds((all) => ({ ...all, [tabKey]: agent.id }));
              onSelectBrowserPartner?.(agent);
            }}
          />
        );
      },
    },
    ...(browserToolsExt.extension ? [browserToolsExt.extension] : []),
    ...pluginExtensions,
  ], [
    tr,
    tabMatterIds,
    tabPartnerIds,
    currentTask,
    currentPartner,
    browserTask,
    browserPartner,
    browserSurface,
    workspaceTasks,
    roster,
    recentMatterId,
    onSelectBrowserMatter,
    onSelectBrowserPartner,
    onCreateBrowserTask,
    browserToolsExt.extension,
    pluginExtensions,
    backToTasks,
    backToPartners,
    openPartnerLabel,
    newTaskLabel,
  ]);

  const availableIds = useMemo(() => new Set(extensions.map((ext) => ext.id)), [extensions]);
  useEffect(() => {
    setTabGroup((prev) => reconcileSidebarTabs(
      prev,
      availableIds,
      undefined,
      workspacePlugins.isSettled ? undefined : { keepPendingPrefixes: ["plugin:"] },
    ));
  }, [availableIds, workspacePlugins.isSettled]);

  const launcherRecommendations = useMemo<SidebarLauncherRecommendation[]>(() => {
    const items: SidebarLauncherRecommendation[] = [];
    const recentTasks = [...workspaceTasks]
      .sort((a, b) => b.task.updatedAt - a.task.updatedAt)
      .slice(0, 3);
    for (const m of recentTasks) {
      items.push({
        id: `rec:task:${m.task.id}`,
        title: m.task.title,
        subtitle: tr("任务", "Task"),
        icon: "tasks",
        onSelect: () => {
          onSelectBrowserMatter?.(m);
          openSidebarTab("tasks", { initialMatterId: m.task.id });
        },
      });
    }
    for (const agent of roster.slice(0, 2)) {
      items.push({
        id: `rec:partner:${agent.id}`,
        title: agent.name,
        subtitle: agent.roleTitle || tr("伙伴对话", "Partner Chat"),
        icon: "partners",
        onSelect: () => {
          onSelectBrowserPartner?.(agent);
          openSidebarTab("partners", { initialPartnerId: agent.id });
        },
      });
    }
    for (const tool of browserToolsExt.enabledTools.slice(0, 2)) {
      items.push({
        id: `rec:tool:${tool.id}`,
        title: tool.title,
        subtitle: tr("小工具", "Tool"),
        icon: "tools",
        keywords: `${tool.slug} ${tool.description ?? ""}`,
        onSelect: () => {
          const next: ConversationSidebarToolHandoff = { toolId: tool.id };
          setSelectedToolHandoff(next);
          openSidebarTab("tools", { tool: next, title: tool.title });
        },
      });
    }
    return items;
  }, [workspaceTasks, roster, browserToolsExt.enabledTools, onSelectBrowserMatter, onSelectBrowserPartner, openSidebarTab, tr]);

  const handleNewTab = useCallback(() => {
    setTabGroup((prev) => openNewBlankSidebarTab(prev));
    setLauncherFocusNonce((n) => n + 1);
  }, []);

  const handleCloseTab = useCallback((tabId: string) => {
    setTabGroup((prev) => {
      const { next, shouldCollapseSidebar } = closeSidebarTab(prev, tabId);
      if (shouldCollapseSidebar) {
        queueMicrotask(() => sidebar.setOpen(false));
      }
      return next;
    });
  }, [sidebar]);

  return (
    <div className="pp-browser-ws-shell">
      <DeskHeader
        leading={headerLeading}
        title={tr("浏览器", "Browser")}
        actions={onOpenSettings ? (
          <Tooltip content={tr("内置浏览器设置", "Built-in browser settings")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-topbar-icon-btn"
              aria-label={tr("内置浏览器设置", "Built-in browser settings")}
              onClick={onOpenSettings}
            >
              <SidebarSettingsGlyph />
            </button>
          )} />
        ) : undefined}
        sidePane={{
          open: sidebar.open,
          width: paneLayout.rightWidth,
          fullscreen: sidebar.fullscreen,
          resizing: sidebar.resizing,
          onSlotChange: sidebar.setHeaderSlotEl,
        }}
        pinnedActions={(
          <ConversationSidebarToggle
            open={sidebar.open}
            ariaLabelOpen={tr("展开侧栏", "Expand sidebar")}
            ariaLabelClose={tr("收起侧栏", "Collapse sidebar")}
            onToggle={() => sidebar.setOpen(!sidebar.open)}
          />
        )}
      />

      <div
        ref={contentRef}
        className="pp-browser-ws-content"
        style={{ "--pp-ws-sidebar-width": `${paneLayout.rightWidth}px` } as CSSProperties}
      >
        <div className="pp-browser-ws-main">
          <EmbeddedBrowserView
            snapshot={snapshot}
            onSnapshotChange={onSnapshotChange}
            onDisplayedTabChange={setDisplayedTab}
            scope={browserQuoteTarget.scope}
            standalone
            canQuote={browserQuoteTarget.canQuote}
            fullscreen={false}
            occluded={occluded || (sidebar.open && sidebar.fullscreen)}
            preferredTabId={preferredTabId}
            onOpenSettings={onOpenSettings}
          />
        </div>

        <ConversationSidebarDrawer
          open={sidebar.open}
          fullscreen={sidebar.fullscreen}
          resizing={sidebar.resizing}
        >
          <ConversationSidebar
            open={sidebar.open}
            contextLabel={tr("浏览器", "Browser")}
            extensions={extensions}
            tabGroup={tabGroup}
            onSelectTab={handleSelectSidebarTab}
            onNewTab={handleNewTab}
            onCloseTab={handleCloseTab}
            onOpenExtensionInTab={(extId) => openSidebarTab(extId)}
            onOpenUrlInTab={openUrlInMainBrowser}
            launcherRecommendations={launcherRecommendations}
            launcherFocusNonce={launcherFocusNonce}
            headerSlot={sidebar.headerSlotEl}
            width={paneLayout.rightWidth}
            minWidth={TOOL_SIDEBAR_MIN}
            maxWidth={paneLayout.maxRight}
            onWidthChange={(next) => sidebar.persistWidth(next, paneLayout.maxRight)}
            onResizingChange={sidebar.setResizing}
            onResetWidth={() => sidebar.resetWidth(paneLayout.maxRight)}
            fullscreen={sidebar.fullscreen}
            onToggleFullscreen={sidebar.toggleFullscreen}
          />
        </ConversationSidebarDrawer>
      </div>
    </div>
  );
});
