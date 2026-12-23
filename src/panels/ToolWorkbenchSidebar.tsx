import {
  Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject,
} from "react";
import { isTauri } from "@tauri-apps/api/core";
import { matchAgentMentionQuery } from "../../packages/agent/agent-mention.ts";
import type {
  AgentProfile,
  BrowserWorkspaceSnapshot,
  MatterSummary,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import type { BrowserConversationScope } from "../shared/browser-library";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import {
  getMatterCurrentStateLine, partitionTaskRailMatters, resolveMatterInteractionState,
  resolveMatterStatusIconKind, selectTaskRailMatters,
} from "../shared/matter-disposition";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
import {
  SidebarChevronRightGlyph,
  useConversationSidebar,
  type ConversationSidebarExtension,
  type SidebarLauncherRecommendation,
} from "./ConversationSidebar";
import {
  createAndOpenSidebarBrowserUrl,
  maybeCloseRecycledBrowserTab,
  useConversationBrowserExtension,
} from "./ConversationBrowserExtension";
import {
  activateSidebarTab,
  bindBrowserTabToSidebarTab,
  closeSidebarTab,
  createInitialSidebarTabGroup,
  getActiveSidebarExtensionId,
  openExtensionInSidebarTabs,
  openNewBlankSidebarTab,
  reconcileSidebarTabs,
  type SidebarTabGroupState,
} from "./conversation-sidebar-tabs";
import { PartnerAvatar } from "./PartnerAvatar";
import { buildPluginSidebarExtensions } from "./sidebar-plugin-extensions";
import { ToolConversationContext } from "./ToolConversationContext";
import { useWorkspacePluginContributions } from "./WorkspaceBottomDrawer";
import { WorkHistoryIcon } from "./WorkHistoryIcon";
import "./tool-workbench-sidebar.css";

interface SidebarDetail {
  viewKey: string;
  content: ReactNode;
  onOpen: () => void;
  onClose: () => void;
  onReference: (context: ToolViewContext) => void;
}

export interface ToolWorkbenchTask extends SidebarDetail {
  matterId: string;
}

export interface ToolWorkbenchPartner extends SidebarDetail {
  agentId: string;
  channelId?: string | null;
}

export interface ToolWorkbenchActions {
  onSelectToolMatter?: (tool: ToolRegistryRecord, viewKey: string, matter: MatterSummary) => void;
  onSelectToolPartner?: (tool: ToolRegistryRecord, viewKey: string, partner: AgentProfile) => void;
  onCreateToolTask?: (tool: ToolRegistryRecord, viewKey: string, ownerAgentId?: string, context?: ToolViewContext) => void;
}

const glyphs = {
  expand: "M4 12 12 4M4.5 4H12v7.5",
  back: "m10 3-5 5 5 5",
  plus: "M3 8h10M8 3v10",
  quote: "M2 3h8M2 7v5M5 7h9M5 11h6",
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={glyphs[name]} />
    </svg>
  );
}

function ListSearch({ label, query, onChange, onEnter, children }: {
  label: string;
  query: string;
  onChange: (query: string) => void;
  onEnter?: () => void;
  children?: ReactNode;
}) {
  const { tr } = useI18n();
  const ime = useImeCompositionGuard();
  return (
    <div className="pp-task-rail-search-row">
      <label className="pp-chat-search">
        <WorkHistoryIcon kind="search" />
        <input type="text" value={query} aria-label={label} placeholder={label + "…"} onChange={e => onChange(e.target.value)}
          onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd} onBlur={ime.onBlur}
          onKeyDown={event => {
            if (ime.shouldIgnoreKeyDown(event)) return;
            if (event.key === "Escape") onChange("");
            if (event.key === "Enter" && onEnter) {
              event.preventDefault();
              onEnter();
            }
          }} />
        {query && (
          <button type="button" className="pp-chat-search-clear" onClick={() => onChange("")}
            aria-label={tr("清空搜索", "Clear search")}><WorkHistoryIcon kind="dismiss" /></button>
        )}
      </label>
      {children}
    </div>
  );
}

export function ToolTaskChooser({
  matters, agents, recentId, onSelect, onCreate,
}: {
  matters: readonly MatterSummary[];
  agents: readonly AgentProfile[];
  recentId?: string | null;
  onSelect: (matter: MatterSummary) => void;
  onCreate: () => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const owners = useMemo(() => new Map(agents.map(a => [a.id, a.name])), [agents]);
  const { openOrdered, closed } = useMemo(() => {
    const term = query.trim().toLowerCase();
    const visible = selectTaskRailMatters(matters).filter(m => !term || [
      m.task.title, m.bossSummary, m.task.text, owners.get(m.ownerAgentId),
    ].some(value => value?.toLowerCase().includes(term)));
    const groups = partitionTaskRailMatters(visible);
    groups.openOrdered.sort((a, b) => b.task.updatedAt - a.task.updatedAt);
    return groups;
  }, [matters, query, owners]);

  return (
    <div className="tools-side tools-side-list">
      <ListSearch label={tr("搜索任务", "Search tasks")} query={query} onChange={setQuery}
        onEnter={openOrdered.length + closed.length === 1 ? () => onSelect(openOrdered[0] ?? closed[0]) : undefined}>
        <button type="button" className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
          aria-label={tr("新建任务", "New task")} title={tr("新建任务", "New task")} onClick={onCreate}>
          <Glyph name="plus" />
        </button>
      </ListSearch>
      {[
        { label: tr("最近任务", "Recent tasks"), items: openOrdered },
        { label: tr("已完成", "Completed"), items: closed },
      ].map(({ label, items }) => items.length > 0 && (
        <Fragment key={label}>
          <div className="tools-side-caption">{label}</div>
          {items.map(m => {
            const detail = [owners.get(m.ownerAgentId), getMatterCurrentStateLine(m)].filter(Boolean).join(" · ");
            return (
              <button type="button" className="tools-side-item" key={m.task.id} onClick={() => onSelect(m)}>
                <MatterStatusGlyph kind={resolveMatterStatusIconKind(m)} />
                <span className="tools-side-copy">
                  <b title={m.task.title}>{m.task.title}</b><small title={detail}>{detail}</small>
                </span>
                {m.task.id === recentId ? <em>{tr("刚才", "Recent")}</em> : <SidebarChevronRightGlyph />}
              </button>
            );
          })}
        </Fragment>
      ))}
      {!openOrdered.length && !closed.length && (
        <div className="tools-side-caption">
          {query.trim() ? tr("未找到匹配的任务", "No matching tasks") : tr("暂无任务", "No tasks yet")}
        </div>
      )}
    </div>
  );
}

export function ToolPartnerChooser({ agents, onChoose }: {
  agents: readonly AgentProfile[];
  onChoose: (agent: AgentProfile) => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const visible = agents.filter(agent => !agent.archived && (!term || matchAgentMentionQuery(agent, term) < Infinity));
  return (
    <div className="tools-side tools-side-list">
      <ListSearch label={tr("搜索伙伴", "Search partners")} query={query} onChange={setQuery}
        onEnter={visible.length === 1 ? () => onChoose(visible[0]) : undefined} />
      {visible.map(agent => (
        <button type="button" className="tools-side-item tools-side-partner" key={agent.id}
          onClick={() => onChoose(agent)}>
          <PartnerAvatar agent={agent} size="sm" />
          <span className="tools-side-copy">
            <b>{agent.name}</b>
            <small>{agent.description || agent.roleTitle || tr("自定义伙伴", "Custom partner")}</small>
          </span>
          <SidebarChevronRightGlyph />
        </button>
      ))}
      {visible.length === 0 && (
        <div className="tools-side-caption">
          {term ? tr("未找到匹配的伙伴", "No matching partners") : tr("暂无伙伴", "No partners yet")}
        </div>
      )}
    </div>
  );
}

interface ToolSideState {
  open?: boolean;
  tab?: string;
  tabGroup?: SidebarTabGroupState;
}

// Only the selected tab group and drawer visibility belong to the tool. Task and
// direct-chat drafts live in their normal workspace composers.
export function useToolWorkbenchSession(orgId?: string | null) {
  const [states, setStates] = useState<Record<string, ToolSideState>>({});
  const previousOrg = useRef(orgId);
  useLayoutEffect(() => {
    if (previousOrg.current === orgId) return;
    previousOrg.current = orgId;
    setStates({});
  }, [orgId]);
  const getSide = useCallback((toolId: string): ToolSideState | undefined =>
    states[JSON.stringify([orgId, toolId])], [orgId, states]);
  const patchSide = useCallback((toolId: string, patch: ToolSideState) => {
    const key = JSON.stringify([orgId, toolId]);
    setStates(all => {
      const prev = all[key];
      const next: ToolSideState = { ...prev, ...patch };
      if (patch.tabGroup && patch.tab === undefined) {
        next.tab = getActiveSidebarExtensionId(patch.tabGroup);
      }
      return { ...all, [key]: next };
    });
  }, [orgId]);
  const updateTabGroup = useCallback((
    toolId: string,
    updater: (prev: SidebarTabGroupState) => SidebarTabGroupState,
    fallbackGroup?: SidebarTabGroupState,
  ) => {
    const key = JSON.stringify([orgId, toolId]);
    setStates((all) => {
      const prev = all[key];
      const base = prev?.tabGroup ?? fallbackGroup ?? createInitialSidebarTabGroup("blank");
      const nextGroup = updater(base);
      if (nextGroup === prev?.tabGroup) return all;
      return {
        ...all,
        [key]: {
          ...prev,
          tabGroup: nextGroup,
          tab: getActiveSidebarExtensionId(nextGroup),
        },
      };
    });
  }, [orgId]);
  const showTask = useCallback((toolId: string) => {
    const key = JSON.stringify([orgId, toolId]);
    setStates((all) => {
      const prev = all[key];
      const base = prev?.tabGroup ?? createInitialSidebarTabGroup("blank");
      const nextGroup = openExtensionInSidebarTabs(base, { extensionId: "tasks" });
      return {
        ...all,
        [key]: { ...prev, open: true, tab: "tasks", tabGroup: nextGroup },
      };
    });
  }, [orgId]);
  return { getSide, patchSide, updateTabGroup, showTask };
}

export type ToolWorkbenchSession = {
  getSide: (toolId: string) => ToolSideState | undefined;
  patchSide: (toolId: string, patch: ToolSideState) => void;
  updateTabGroup?: (
    toolId: string,
    updater: (prev: SidebarTabGroupState) => SidebarTabGroupState,
    fallbackGroup?: SidebarTabGroupState,
  ) => void;
  showTask: (toolId: string) => void;
};
export const TOOL_SIDEBAR_MIN = 285;

export function useToolWorkbench({
  tool, viewKey, orgId, agents, matters, recentMatterId, task, partner, captureContext, defaultOpen,
  onSelectToolMatter, onSelectToolPartner, onCreateToolTask, session,
  browserSnapshot, onBrowserSnapshotChange, browserOccluded = false,
  onOpenBrowserSettings, onOpenFullBrowser, onOpenLink,
}: ToolWorkbenchActions & {
  session?: ToolWorkbenchSession;
  tool: ToolRegistryRecord | null;
  viewKey: string;
  orgId?: string;
  agents: readonly AgentProfile[];
  matters: readonly MatterSummary[];
  recentMatterId?: string | null;
  task?: ToolWorkbenchTask;
  partner?: ToolWorkbenchPartner;
  captureContext: RefObject<ToolContextCapture | null>;
  defaultOpen: boolean;
  browserSnapshot?: BrowserWorkspaceSnapshot | null;
  onBrowserSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  browserOccluded?: boolean;
  onOpenBrowserSettings?: () => void;
  onOpenFullBrowser?: (tabId?: string | null) => void;
  onOpenLink?: (url: string) => void;
}) {
  const { tr } = useI18n();
  const notice = useNotice();
  const localSession = useToolWorkbenchSession(orgId);
  const { getSide, patchSide, updateTabGroup } = session ?? localSession;
  const toolId = tool?.id;
  const state = toolId ? getSide(toolId) : undefined;
  const [launcherFocusNonce, setLauncherFocusNonce] = useState(0);
  const [tabMatterIds, setTabMatterIds] = useState<Record<string, string | null>>({});
  const [tabPartnerIds, setTabPartnerIds] = useState<Record<string, string | null>>({});
  const pluginCapture = useRef<ToolContextCapture>(null);

  useEffect(() => {
    setTabMatterIds({});
    setTabPartnerIds({});
  }, [viewKey]);

  const roster = useMemo(() => agents.filter(a => !orgId || !a.orgId || a.orgId === orgId), [orgId, agents]);
  const workspaceTasks = useMemo(() => matters.filter(m => !orgId || !m.task.orgId || m.task.orgId === orgId), [orgId, matters]);
  const current = task?.viewKey === viewKey ? workspaceTasks.find(m => m.task.id === task.matterId) : undefined;
  const agent = partner?.viewKey === viewKey ? roster.find(a => !a.archived && a.id === partner.agentId) : undefined;

  const resolvedTabGroup = useMemo<SidebarTabGroupState>(() => {
    if (state?.tabGroup) return state.tabGroup;
    if (state?.tab) return createInitialSidebarTabGroup(state.tab);
    if (current) return createInitialSidebarTabGroup("tasks");
    return createInitialSidebarTabGroup("blank");
  }, [state?.tabGroup, state?.tab, current]);
  const resolvedTabGroupRef = useRef(resolvedTabGroup);
  resolvedTabGroupRef.current = resolvedTabGroup;
  const activeExtensionId = getActiveSidebarExtensionId(resolvedTabGroup);

  const commitTabGroup = useCallback((updater: (prev: SidebarTabGroupState) => SidebarTabGroupState) => {
    if (!toolId) return;
    if (updateTabGroup) {
      updateTabGroup(toolId, updater, resolvedTabGroupRef.current);
      return;
    }
    const prev = resolvedTabGroupRef.current;
    const next = updater(prev);
    if (next === prev) return;
    resolvedTabGroupRef.current = next;
    patchSide(toolId, { tabGroup: next, tab: getActiveSidebarExtensionId(next) });
  }, [toolId, updateTabGroup, patchSide]);

  const handleOpenExtensionChange = useCallback((extId: string) => {
    commitTabGroup((prev) => openExtensionInSidebarTabs(prev, { extensionId: extId }));
  }, [commitTabGroup]);

  const sidebar = useConversationSidebar({
    widthStorageKey: "keyline.paperclip.toolWorkbenchWidth",
    minWidth: TOOL_SIDEBAR_MIN,
    defaultWidth: 368,
    defaultExtensionId: "blank",
    open: Boolean(tool && (state?.open ?? defaultOpen)),
    onOpenChange: useCallback((open: boolean) => {
      if (toolId) patchSide(toolId, { open });
    }, [toolId, patchSide]),
    activeExtensionId,
    onActiveExtensionChange: handleOpenExtensionChange,
  });
  useLayoutEffect(() => sidebar.setFullscreen(false), [viewKey, sidebar.setFullscreen]);

  const openSidebarTab = useCallback((
    extId: string,
    opts?: { initialMatterId?: string | null; initialPartnerId?: string | null },
  ) => {
    const next = openExtensionInSidebarTabs(resolvedTabGroupRef.current, { extensionId: extId });
    resolvedTabGroupRef.current = next;
    commitTabGroup(() => next);
    const targetTabId = next.activeTabId;
    if (extId === "tasks") {
      if (opts?.initialMatterId !== undefined) {
        setTabMatterIds((all) => ({ ...all, [targetTabId]: opts.initialMatterId ?? null }));
      } else {
        setTabMatterIds((all) => (targetTabId in all ? all : { ...all, [targetTabId]: null }));
      }
    }
    if (extId === "partners") {
      if (opts?.initialPartnerId !== undefined) {
        setTabPartnerIds((all) => ({ ...all, [targetTabId]: opts.initialPartnerId ?? null }));
      } else {
        setTabPartnerIds((all) => (targetTabId in all ? all : { ...all, [targetTabId]: null }));
      }
    }
    sidebar.setOpen(true);
  }, [commitTabGroup, sidebar]);

  const handleSelectTab = useCallback((tabId: string) => {
    const target = resolvedTabGroupRef.current.tabs.find((t) => t.id === tabId);
    commitTabGroup((prev) => activateSidebarTab(prev, tabId));
    if (!target) return;
    if (target.extensionId === "tasks" && tool) {
      const savedMatterId = tabMatterIds[tabId] ?? null;
      if (savedMatterId) {
        const matched = workspaceTasks.find((m) => m.task.id === savedMatterId);
        if (matched && matched.task.id !== current?.task.id) {
          onSelectToolMatter?.(tool, viewKey, matched);
        }
      } else if (tabId in tabMatterIds && task && current) {
        task.onClose();
      }
    } else if (target.extensionId === "partners" && tool) {
      const savedPartnerId = tabPartnerIds[tabId] ?? null;
      if (savedPartnerId) {
        const matched = roster.find((a) => !a.archived && a.id === savedPartnerId);
        if (matched && matched.id !== agent?.id) {
          onSelectToolPartner?.(tool, viewKey, matched);
        }
      } else if (tabId in tabPartnerIds && partner && agent) {
        partner.onClose();
      }
    }
  }, [
    commitTabGroup,
    tool,
    viewKey,
    tabMatterIds,
    tabPartnerIds,
    workspaceTasks,
    roster,
    current,
    agent,
    task,
    partner,
    onSelectToolMatter,
    onSelectToolPartner,
  ]);

  const handleNewTab = useCallback(() => {
    commitTabGroup((prev) => openNewBlankSidebarTab(prev));
    setLauncherFocusNonce((n) => n + 1);
  }, [commitTabGroup]);

  const handleCloseTab = useCallback((tabId: string) => {
    const res = closeSidebarTab(resolvedTabGroupRef.current, tabId);
    resolvedTabGroupRef.current = res.next;
    commitTabGroup(() => res.next);
    maybeCloseRecycledBrowserTab(res.closedTab, res.next.tabs, browserSnapshot, onBrowserSnapshotChange);
    if (res.shouldCollapseSidebar) {
      sidebar.setOpen(false);
    }
  }, [commitTabGroup, browserSnapshot, onBrowserSnapshotChange, sidebar]);

  const openToolBrowserTab = useCallback((browserTabId?: string | null) => {
    const next = openExtensionInSidebarTabs(resolvedTabGroupRef.current, {
      extensionId: "browser",
      ...(browserTabId ? { browserTabId } : {}),
    });
    resolvedTabGroupRef.current = next;
    commitTabGroup(() => next);
    sidebar.setOpen(true);
  }, [commitTabGroup, sidebar]);

  const handleBindToolBrowserTab = useCallback((sidebarTabId: string, browserTabId: string, title?: string) => {
    commitTabGroup((prev) => bindBrowserTabToSidebarTab(prev, sidebarTabId, browserTabId, title));
  }, [commitTabGroup]);

  const closed = current && resolveMatterInteractionState(current) === "closed";
  const inTasks = activeExtensionId === "tasks";
  const inPartners = activeExtensionId === "partners";
  const channelId = inPartners && agent ? partner?.channelId : undefined;
  const matterId = inTasks ? current?.task.id : undefined;
  const returnScope = channelId ? "channel:" + channelId : matterId ? "task:" + matterId : undefined;

  const browserEnabled = Boolean(
    tool && (onBrowserSnapshotChange || onOpenBrowserSettings || onOpenFullBrowser || browserSnapshot !== undefined),
  );
  const browserScope = useMemo<BrowserConversationScope>(() => {
    if (current) return { kind: "matter", taskId: current.task.id };
    if (agent && partner?.channelId) return { kind: "agent", channelId: partner.channelId, agentId: agent.id };
    return { kind: "agent" };
  }, [current, agent, partner?.channelId]);

  const openUrlInSidebarBrowser = useCallback((url: string) => {
    if (!url) return;
    if (!browserEnabled) {
      onOpenLink?.(url);
      return;
    }
    createAndOpenSidebarBrowserUrl({
      url,
      scopeArgs: current
        ? { taskId: current.task.id, rootTaskId: current.task.id }
        : agent && partner?.channelId
          ? { channelId: partner.channelId, agentId: agent.id }
          : undefined,
      onSnapshotChange: onBrowserSnapshotChange,
      onOpenBrowserTab: (createdId) => openToolBrowserTab(createdId),
      onFallbackOpenLink: onOpenLink,
    });
  }, [browserEnabled, current, agent, partner?.channelId, onBrowserSnapshotChange, openToolBrowserTab, onOpenLink]);

  const browserExt = useConversationBrowserExtension({
    enabled: browserEnabled,
    visible: sidebar.open && activeExtensionId === "browser",
    sidebarOpen: sidebar.open,
    sidebarActiveExtensionId: activeExtensionId,
    onPresent: () => openToolBrowserTab(null),
    onBindSidebarBrowserTab: handleBindToolBrowserTab,
    onOpenBrowserTab: (browserTabId) => openToolBrowserTab(browserTabId),
    onRequestNewBrowserTab: (url) => {
      if (url) openUrlInSidebarBrowser(url);
      else handleNewTab();
    },
    onRequestCloseSidebarTab: handleCloseTab,
    scope: browserScope,
    standalone: !current && !(agent && partner?.channelId),
    canQuote: Boolean(current || (agent && partner?.channelId)),
    snapshot: browserSnapshot,
    onSnapshotChange: onBrowserSnapshotChange,
    occluded: browserOccluded,
    onOpenSettings: onOpenBrowserSettings,
    onOpenFullBrowser: onOpenFullBrowser ? (tabId) => onOpenFullBrowser(tabId ?? null) : undefined,
  });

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

  const pluginsEnabled = Boolean(tool && isTauri());
  const workspacePlugins = useWorkspacePluginContributions({
    enabled: pluginsEnabled,
    taskId: current?.task.id,
    rootTaskId: current?.task.id,
    projectId: current?.task.projectId ?? undefined,
    channelId: agent ? (partner?.channelId ?? undefined) : undefined,
    onOpenSidebarPanel: openSidebarPluginPanel,
    onToggleSidebarPanel: toggleSidebarPluginPanel,
  });

  const pluginExtensions = useMemo(
    () => (pluginsEnabled ? buildPluginSidebarExtensions({
      panels: workspacePlugins.sidebarPanels,
      context: workspacePlugins.context,
      captureRef: pluginCapture,
      onOpenBrowserUrl: openUrlInSidebarBrowser,
      onCloseDrawer: () => sidebar.setOpen(false),
      onOpenPanel: workspacePlugins.openPanel,
      onRefreshWorkspace: () => { void workspacePlugins.reload(); },
    }) : []),
    [pluginsEnabled, workspacePlugins, openUrlInSidebarBrowser, sidebar],
  );

  // The other tab may also have an open detail. An asynchronous capture must
  // only go to the destination visible when the user clicked.
  const [capturing, setCapturing] = useState(false);
  const captureTarget = useRef<object | null>(null);
  useLayoutEffect(() => {
    captureTarget.current = {};
    return () => { captureTarget.current = null; };
  }, [viewKey, inTasks, inPartners, returnScope, closed, agent?.id]);

  const quoteLabel = inPartners
    ? agent ? tr("引用到伙伴对话", "Reference in partner chat") : undefined
    : inTasks && current && !closed ? tr("引用到任务", "Reference in task") : tr("引用并新建任务", "New task with reference");
  const quoteDisabled = capturing || (inPartners && !channelId);
  const quoteView = async () => {
    if (!tool || quoteDisabled) return;
    const target = captureTarget.current;
    setCapturing(true);
    const result = await captureContext.current?.().catch(() => undefined);
    setCapturing(false);
    if (!target || captureTarget.current !== target) return;
    if (!result?.selection && !result?.visibleText) {
      notice(tr("当前视图没有可引用的内容。", "There is no content to reference in this view."));
      return;
    }
    if (inPartners && agent && channelId) {
      sidebar.setOpen(true);
      sidebar.setFullscreen(false);
      partner?.onReference(result);
      return;
    }
    if (inTasks && current && !closed) {
      sidebar.setOpen(true);
      sidebar.setFullscreen(false);
      task?.onReference(result);
      return;
    }
    onCreateToolTask?.(tool, viewKey, undefined, result);
  };

  const createTask = (ownerId?: string) => {
    if (tool) onCreateToolTask?.(tool, viewKey, ownerId);
  };
  const newTask = tr("新建任务", "New task");
  const backToTasks = tr("返回任务列表", "Back to task list");
  const backToPartners = tr("返回伙伴列表", "Back to partner list");
  const openPartner = tr("在伙伴页打开", "Open in Partners");
  const extensions: ConversationSidebarExtension[] = [
    {
      id: "tasks",
      label: tr("任务", "Tasks"),
      icon: "tasks",
      resolveTabLabel: (tab) => {
        const mappedId = tab.id in tabMatterIds ? tabMatterIds[tab.id] : current?.task.id;
        const matched = mappedId ? workspaceTasks.find((m) => m.task.id === mappedId) : undefined;
        return matched?.task.title ?? tr("任务", "Tasks");
      },
      renderTabIcon: (tab) => {
        const mappedId = tab.id in tabMatterIds ? tabMatterIds[tab.id] : current?.task.id;
        const matched = mappedId ? workspaceTasks.find((m) => m.task.id === mappedId) : undefined;
        return matched ? <MatterStatusGlyph kind={resolveMatterStatusIconKind(matched)} /> : null;
      },
      onTabReselect: (tab) => {
        if (tabMatterIds[tab.id]) {
          setTabMatterIds((all) => ({ ...all, [tab.id]: null }));
          task?.onClose();
        }
      },
      onReselect: current ? task?.onClose : undefined,
      renderContent: ({ open, tab }) => {
        if (!open) return null;
        const tabKey = tab?.id ?? "default";
        const mappedId = tabKey in tabMatterIds ? tabMatterIds[tabKey] : current?.task.id;
        const showDetail = Boolean(task && current && mappedId === current.task.id);
        return showDetail && task && current ? (
          <div className="tools-side">
            <div className="tools-side-top">
              <button
                type="button"
                className="tools-side-topic"
                aria-label={backToTasks}
                title={backToTasks}
                onClick={() => {
                  setTabMatterIds((all) => ({ ...all, [tabKey]: null }));
                  task.onClose();
                }}
              >
                <Glyph name="back" /><span>{current.task.title}</span>
              </button>
              <button type="button" className="tools-side-action" onMouseDown={e => e.preventDefault()} onClick={task.onOpen}
                title={tr("在任务工作台打开，保留当前工具", "Open task workbench with this tool alongside")}>
                <Glyph name="expand" />{tr("在任务工作台打开", "Open task workbench")}
              </button>
            </div>
            <ToolConversationContext.Provider value={(
              <div className="tools-side-prefill">
                {closed ? <span>{tr("已完成", "Completed")}</span> : (
                  <button type="button" className="tools-side-action" disabled={quoteDisabled}
                    onMouseDown={e => e.preventDefault()} onClick={quoteView}>
                    <Glyph name="quote" />{tr("引用当前视图", "Reference this view")}
                  </button>
                )}
                <button type="button" className="tools-side-action" onClick={() => createTask()}>
                  <Glyph name="plus" />{newTask}
                </button>
              </div>
            )}>
              {task.content}
            </ToolConversationContext.Provider>
          </div>
        ) : (
          <ToolTaskChooser matters={workspaceTasks} agents={roster} recentId={recentMatterId}
            onSelect={matter => {
              setTabMatterIds((all) => ({ ...all, [tabKey]: matter.task.id }));
              if (tool) onSelectToolMatter?.(tool, viewKey, matter);
            }} onCreate={() => createTask()} />
        );
      },
    },
    {
      id: "partners",
      label: tr("伙伴", "Partners"),
      icon: "partners",
      resolveTabLabel: (tab) => {
        const mappedId = tab.id in tabPartnerIds ? tabPartnerIds[tab.id] : agent?.id;
        const matched = mappedId ? roster.find((a) => !a.archived && a.id === mappedId) : undefined;
        return matched?.name ?? tr("伙伴", "Partners");
      },
      renderTabIcon: (tab) => {
        const mappedId = tab.id in tabPartnerIds ? tabPartnerIds[tab.id] : agent?.id;
        const matched = mappedId ? roster.find((a) => !a.archived && a.id === mappedId) : undefined;
        return matched ? <PartnerAvatar agent={matched} size="xs" animated={false} /> : null;
      },
      onTabReselect: (tab) => {
        if (tabPartnerIds[tab.id]) {
          setTabPartnerIds((all) => ({ ...all, [tab.id]: null }));
          partner?.onClose();
        }
      },
      onReselect: agent ? partner?.onClose : undefined,
      renderContent: ({ open, tab }) => {
        if (!open) return null;
        const tabKey = tab?.id ?? "default";
        const mappedId = tabKey in tabPartnerIds ? tabPartnerIds[tabKey] : agent?.id;
        const showDetail = Boolean(partner && agent && mappedId === agent.id);
        return showDetail && partner && agent ? (
          <div className="tools-side tools-side-chat">
            <div className="tools-side-top">
              <button
                type="button"
                className="tools-side-topic"
                aria-label={backToPartners}
                title={backToPartners}
                onClick={() => {
                  setTabPartnerIds((all) => ({ ...all, [tabKey]: null }));
                  partner.onClose();
                }}
              >
                <Glyph name="back" /><PartnerAvatar agent={agent} size="xs" /><span>{agent.name}</span>
              </button>
              <button type="button" className="tools-side-action" onClick={() => createTask(agent.id)}>
                <Glyph name="plus" />{newTask}
              </button>
              <button type="button" className="tools-side-action tools-side-open" disabled={!partner.channelId}
                onClick={partner.onOpen} aria-label={openPartner} title={openPartner}>
                <Glyph name="expand" /><span>{openPartner}</span>
              </button>
            </div>
            {partner.content}
          </div>
        ) : (
          <ToolPartnerChooser agents={roster} onChoose={nextAgent => {
            setTabPartnerIds((all) => ({ ...all, [tabKey]: nextAgent.id }));
            if (tool) onSelectToolPartner?.(tool, viewKey, nextAgent);
          }} />
        );
      },
    },
    ...(browserEnabled ? [browserExt.extension] : []),
    ...pluginExtensions,
  ];

  const availableIdsKey = extensions.map((ext) => ext.id).join("|");
  useEffect(() => {
    if (!toolId || !state?.tabGroup) return;
    const availableIds = new Set(availableIdsKey ? availableIdsKey.split("|") : []);
    const next = reconcileSidebarTabs(
      state.tabGroup,
      availableIds,
      undefined,
      !pluginsEnabled || workspacePlugins.isSettled ? undefined : { keepPendingPrefixes: ["plugin:"] },
    );
    if (next !== state.tabGroup) {
      commitTabGroup(() => next);
    }
  }, [toolId, state?.tabGroup, availableIdsKey, pluginsEnabled, workspacePlugins.isSettled, commitTabGroup]);

  const launcherRecommendations = useMemo<SidebarLauncherRecommendation[]>(() => {
    const items: SidebarLauncherRecommendation[] = [];
    const recentTasks = [...selectTaskRailMatters(workspaceTasks)]
      .sort((a, b) => b.task.updatedAt - a.task.updatedAt)
      .slice(0, 3);
    for (const m of recentTasks) {
      items.push({
        id: `rec:task:${m.task.id}`,
        title: m.task.title,
        subtitle: m.task.id === recentMatterId ? tr("刚才的任务", "Recent task") : tr("任务", "Task"),
        icon: "tasks",
        onSelect: () => {
          if (tool) onSelectToolMatter?.(tool, viewKey, m);
          openSidebarTab("tasks", { initialMatterId: m.task.id });
        },
      });
    }
    for (const a of roster.filter((item) => !item.archived).slice(0, 2)) {
      items.push({
        id: `rec:partner:${a.id}`,
        title: a.name,
        subtitle: a.roleTitle || tr("伙伴对话", "Partner Chat"),
        icon: "partners",
        onSelect: () => {
          if (tool) onSelectToolPartner?.(tool, viewKey, a);
          openSidebarTab("partners", { initialPartnerId: a.id });
        },
      });
    }
    if (browserEnabled && browserExt.hasAwaitingTakeover) {
      items.push({
        id: "rec:browser:takeover",
        title: tr("网页等待人工接管", "Browser page awaits attention"),
        subtitle: tr("内置浏览器", "Built-in Browser"),
        icon: "browser",
        onSelect: () => openToolBrowserTab(browserExt.firstAwaitingTabId),
      });
    }
    return items;
  }, [
    workspaceTasks,
    recentMatterId,
    roster,
    tool,
    viewKey,
    onSelectToolMatter,
    onSelectToolPartner,
    openSidebarTab,
    openToolBrowserTab,
    browserEnabled,
    browserExt.hasAwaitingTakeover,
    browserExt.firstAwaitingTabId,
    tr,
  ]);

  return {
    sidebar,
    extensions,
    tabGroup: resolvedTabGroup,
    onSelectTab: handleSelectTab,
    onNewTab: handleNewTab,
    onCloseTab: handleCloseTab,
    onOpenExtensionInTab: openSidebarTab,
    onOpenUrlInTab: browserEnabled ? openUrlInSidebarBrowser : onOpenLink,
    launcherRecommendations,
    launcherFocusNonce,
    quoteDisabled,
    quoteLabel,
    quoteView,
    returnScope,
  };
}
