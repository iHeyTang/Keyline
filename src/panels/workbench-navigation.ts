import type { ConversationSidebarToolHandoff } from "./ConversationToolsExtension";
import type { SidebarTabGroupState } from "./conversation-sidebar-tabs";

export interface TaskSidebarState {
  open: boolean;
  extensionId: string;
  tool: ConversationSidebarToolHandoff | null;
  tabGroup?: SidebarTabGroupState | null;
}

export const defaultTaskSidebar: TaskSidebarState = { open: false, extensionId: "overview", tool: null };

export interface ToolView {
  toolId: string;
  toolTitle: string;
  viewKey: string;
  initialInput?: Record<string, unknown>;
}

interface WorkbenchNavigation {
  orgId: string | null;
  taskSidebars: ReadonlyMap<string, TaskSidebarState>;
  toolMatterIds: ReadonlyMap<string, string>;
  toolPartnerIds: ReadonlyMap<string, string>;
  view: ToolView | null;
  recentMatterId: string | null;
}

export function createWorkbenchNavigation(orgId: string | null): WorkbenchNavigation {
  return { orgId, taskSidebars: new Map(), toolMatterIds: new Map(), toolPartnerIds: new Map(), view: null, recentMatterId: null };
}

type WorkbenchAction =
  | { type: "workspace"; orgId: string | null }
  | { type: "visit"; matterId: string }
  | { type: "sidebar"; matterId: string; patch: Partial<TaskSidebarState> }
  | { type: "promoteTool"; toolId: string; matterId: string }
  | { type: "view"; view: ToolView | null }
  | { type: "partner"; view: ToolView; agentId: string | null }
  | { type: "task"; view: ToolView; matterId: string | null };

export function navigateWorkbench(state: WorkbenchNavigation, action: WorkbenchAction): WorkbenchNavigation {
  switch (action.type) {
    case "workspace":
      return createWorkbenchNavigation(action.orgId);
    case "visit":
      return state.recentMatterId === action.matterId ? state : { ...state, recentMatterId: action.matterId };
    case "sidebar": {
      const prior = state.taskSidebars.get(action.matterId) ?? defaultTaskSidebar;
      const next = { ...prior, ...action.patch };
      if (
        next.tool === prior.tool
        && next.open === prior.open
        && next.extensionId === prior.extensionId
        && next.tabGroup === prior.tabGroup
      ) return state;
      if (next.tool?.returnOrgId && next.tool.returnOrgId !== state.orgId) return state;
      if (next.tool?.returnScope && next.tool.returnScope !== "task:" + action.matterId) return state;
      return { ...state, taskSidebars: new Map(state.taskSidebars).set(action.matterId, next) };
    }
    case "promoteTool":
      return { ...state, toolMatterIds: new Map(state.toolMatterIds).set(action.toolId, action.matterId) };
    case "view":
      if (action.view?.viewKey === state.view?.viewKey && action.view?.toolTitle === state.view?.toolTitle) return state;
      return { ...state, view: action.view };
    case "partner": {
      if (state.view !== action.view) return state;
      const toolPartnerIds = new Map(state.toolPartnerIds);
      if (action.agentId) toolPartnerIds.set(action.view.toolId, action.agentId);
      else toolPartnerIds.delete(action.view.toolId);
      return { ...state, toolPartnerIds, view: { ...state.view } };
    }
    case "task": {
      // A late creation must not replace a more recent tool, task or partner selection.
      if (state.view !== action.view) return state;
      const toolMatterIds = new Map(state.toolMatterIds);
      if (action.matterId) toolMatterIds.set(action.view.toolId, action.matterId);
      else toolMatterIds.delete(action.view.toolId);
      return { ...state, toolMatterIds, view: { ...state.view } };
    }
  }
}
