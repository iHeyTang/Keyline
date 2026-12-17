import type { TaskProject, ToolRegistryRecord, ToolScopeMode } from "../../packages/agent/protocol.ts";
import { effectiveToolScopeMode, selectToolsForProjectToolbox } from "../shared/capability-scope.ts";

export interface ConversationSidebarToolsState {
  enabledTools: ToolRegistryRecord[];
  activeTool: ToolRegistryRecord | null;
  activeToolScope: ToolScopeMode | null;
  activeToolProject: TaskProject | null;
}

/**
 * Resolves the tools available inside a conversation's right sidebar (`ConversationToolsExtension`).
 *
 * - In a project task (`project != null`), starts with that project's enabled toolbox tools
 *   (project-dedicated + `project_bound`).
 * - If `selectedToolId` explicitly targets another enabled tool (e.g., a global tool or a tool
 *   from another project opened via a `keyline://tool/<id>` link, or any tool opened inside
 *   Direct Partner Chat / an unassigned task where `project == null`), appends it so it renders
 *   seamlessly inside the conversation sidebar.
 */
export function resolveConversationSidebarTools(options: {
  project: TaskProject | null;
  projects?: readonly TaskProject[];
  tools: readonly ToolRegistryRecord[];
  selectedToolId: string | null;
  selectedProjectId?: string | null;
}): ConversationSidebarToolsState {
  const { project, projects = [], tools, selectedToolId, selectedProjectId } = options;

  const projectEnabledTools = project
    ? selectToolsForProjectToolbox(tools, project.id).allTools.filter((t) => t.enabled)
    : [];

  const normalizedSelected = selectedToolId?.trim() || null;
  const matchedInProject = normalizedSelected
    ? projectEnabledTools.find((t) => t.id === normalizedSelected || t.slug === normalizedSelected) ?? null
    : null;
  const selectedExternalTool = normalizedSelected && !matchedInProject
    ? tools.find((t) => t.enabled && (t.id === normalizedSelected || t.slug === normalizedSelected)) ?? null
    : null;

  const enabledTools = selectedExternalTool
    ? [...projectEnabledTools, selectedExternalTool]
    : projectEnabledTools;

  const activeTool = matchedInProject ?? selectedExternalTool ?? enabledTools[0] ?? null;
  const activeToolScope = activeTool ? effectiveToolScopeMode(activeTool) : null;
  const normalizedSelectedProjectId = selectedProjectId?.trim() || null;
  const explicitProject = normalizedSelectedProjectId
    ? projects.find((p) => p.id === normalizedSelectedProjectId) ?? null
    : null;

  let activeToolProject: TaskProject | null = null;
  if (activeTool && activeToolScope === "project") {
    if (project && activeTool.projectId === project.id) {
      activeToolProject = project;
    } else if (activeTool.projectId) {
      activeToolProject = projects.find((p) => p.id === activeTool.projectId) ?? null;
    }
  } else if (activeTool && activeToolScope === "project_bound") {
    activeToolProject = explicitProject ?? project ?? projects.find((p) => !p.archived) ?? null;
  }

  return {
    enabledTools,
    activeTool,
    activeToolScope,
    activeToolProject,
  };
}

export type ToolInternalLinkDestination =
  | { kind: "partner_sidebar"; toolId: string }
  | { kind: "matter_sidebar"; toolId: string; projectId?: string }
  | { kind: "project_tools"; projectId: string; toolId: string }
  | { kind: "global_tools"; toolId?: string };

/**
 * Decides where clicking a `keyline://tools` or `keyline://tool/<id>` link should open:
 * - `keyline://tools` (no id): always opens the full Tools section.
 * - `keyline://tool/<id>` when the tool is enabled and the user is inside an active conversation
 *   (Direct Partner Chat or a mounted Task/Matter detail view): opens side-by-side in the
 *   conversation's right sidebar.
 * - Otherwise (disabled tool, unknown tool, or clicked outside a conversation such as Project Wiki,
 *   Project Tools, Tools workspace, or Settings): opens in the full Project Tools or Tools page.
 */
export function resolveToolInternalLinkDestination(options: {
  toolId?: string;
  matchedTool?: ToolRegistryRecord;
  section: "chat" | "tasks" | "tools" | "automations" | "marketplace" | "settings";
  partnerConfigOpen: boolean;
  mountedMatterId: string | null;
  projects: readonly TaskProject[];
}): ToolInternalLinkDestination {
  const { toolId, matchedTool, section, partnerConfigOpen, mountedMatterId, projects } = options;

  if (!toolId) {
    return { kind: "global_tools" };
  }

  if (matchedTool?.enabled) {
    if (section === "chat" && !partnerConfigOpen) {
      return { kind: "partner_sidebar", toolId: matchedTool.id };
    }
    if ((section === "tasks" || section === "automations") && mountedMatterId) {
      return {
        kind: "matter_sidebar",
        toolId: matchedTool.id,
        ...(matchedTool.projectId ? { projectId: matchedTool.projectId } : {}),
      };
    }
  }

  if (matchedTool?.projectId && projects.some((p) => p.id === matchedTool.projectId)) {
    return {
      kind: "project_tools",
      projectId: matchedTool.projectId,
      toolId: matchedTool.id,
    };
  }

  return {
    kind: "global_tools",
    toolId: matchedTool?.id ?? toolId,
  };
}
