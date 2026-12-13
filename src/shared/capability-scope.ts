import type { QuickAction, TaskProject, ToolRegistryRecord } from "../../packages/agent/protocol.ts";

export interface ScopedProjectToolGroup {
  project: TaskProject;
  tools: ToolRegistryRecord[];
}

export interface ScopedProjectPlaybookGroup {
  project: TaskProject;
  playbooks: QuickAction[];
}

export interface PartitionedToolsByScope {
  globalTools: ToolRegistryRecord[];
  activeProjectTools: ToolRegistryRecord[];
  archivedProjectTools: ToolRegistryRecord[];
  projectGroups: ScopedProjectToolGroup[];
}

export interface PartitionedPlaybooksByScope {
  globalPlaybooks: QuickAction[];
  activeProjectPlaybooks: QuickAction[];
  archivedProjectPlaybooks: QuickAction[];
  projectGroups: ScopedProjectPlaybookGroup[];
}

export function partitionToolsByScope(
  tools: readonly ToolRegistryRecord[],
  projects: readonly TaskProject[],
): PartitionedToolsByScope {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const globalTools: ToolRegistryRecord[] = [];
  const activeProjectTools: ToolRegistryRecord[] = [];
  const archivedProjectTools: ToolRegistryRecord[] = [];
  const byProject = new Map<string, ToolRegistryRecord[]>();

  for (const tool of tools) {
    const pid = tool.sourceKind === "builtin" ? undefined : tool.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalTools.push(tool);
      continue;
    }
    if (proj.archived) {
      archivedProjectTools.push(tool);
      continue;
    }
    activeProjectTools.push(tool);
    const list = byProject.get(proj.id);
    if (list) list.push(tool);
    else byProject.set(proj.id, [tool]);
  }

  const projectGroups: ScopedProjectToolGroup[] = [];
  for (const project of projects) {
    if (project.archived) continue;
    const list = byProject.get(project.id);
    if (list && list.length > 0) {
      projectGroups.push({ project, tools: list });
    }
  }

  return {
    globalTools,
    activeProjectTools,
    archivedProjectTools,
    projectGroups,
  };
}

export function filterToolsForProject(
  tools: readonly ToolRegistryRecord[],
  projectId: string,
): ToolRegistryRecord[] {
  return tools.filter((tool) => tool.sourceKind !== "builtin" && tool.projectId === projectId);
}

export function partitionPlaybooksByScope(
  playbooks: readonly QuickAction[],
  projects: readonly TaskProject[],
): PartitionedPlaybooksByScope {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const globalPlaybooks: QuickAction[] = [];
  const activeProjectPlaybooks: QuickAction[] = [];
  const archivedProjectPlaybooks: QuickAction[] = [];
  const byProject = new Map<string, QuickAction[]>();

  for (const pb of playbooks) {
    const pid = pb.isBuiltin ? undefined : pb.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalPlaybooks.push(pb);
      continue;
    }
    if (proj.archived) {
      archivedProjectPlaybooks.push(pb);
      continue;
    }
    activeProjectPlaybooks.push(pb);
    const list = byProject.get(proj.id);
    if (list) list.push(pb);
    else byProject.set(proj.id, [pb]);
  }

  const projectGroups: ScopedProjectPlaybookGroup[] = [];
  for (const project of projects) {
    if (project.archived) continue;
    const list = byProject.get(project.id);
    if (list && list.length > 0) {
      projectGroups.push({ project, playbooks: list });
    }
  }

  return {
    globalPlaybooks,
    activeProjectPlaybooks,
    archivedProjectPlaybooks,
    projectGroups,
  };
}

export function filterPlaybooksForProject(
  playbooks: readonly QuickAction[],
  projectId: string,
): QuickAction[] {
  return playbooks.filter((pb) => !pb.isBuiltin && pb.projectId === projectId);
}

export function countProjectToolboxItems(
  tools: readonly ToolRegistryRecord[],
  playbooks: readonly QuickAction[],
  projectId: string,
): { enabledTools: number; totalTools: number; playbooks: number; total: number } {
  const scopedTools = filterToolsForProject(tools, projectId);
  const enabledTools = scopedTools.filter((t) => t.enabled).length;
  const scopedPlaybooks = filterPlaybooksForProject(playbooks, projectId);
  return {
    enabledTools,
    totalTools: scopedTools.length,
    playbooks: scopedPlaybooks.length,
    total: enabledTools + scopedPlaybooks.length,
  };
}

/**
 * Selects and orders slash playbooks for the composer `/` and `+` pickers:
 * - Inside a project (`activeProjectId`): project playbooks appear first, followed by global playbooks;
 *   other active projects' playbooks only surface when the user types a non-empty search query.
 * - Outside a project: global playbooks appear by default; active project playbooks only surface when searching.
 * - Archived projects' playbooks are excluded unless `activeProjectId` is that archived project.
 */
export function selectPlaybooksForComposer(
  playbooks: readonly QuickAction[],
  projects: readonly TaskProject[],
  options: { activeProjectId?: string | null; query?: string } = {},
): QuickAction[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const activePid = options.activeProjectId?.trim() || "";
  const hasQuery = Boolean(options.query?.trim());

  const currentProject: QuickAction[] = [];
  const globalItems: QuickAction[] = [];
  const otherActiveProjects: QuickAction[] = [];

  for (const pb of playbooks) {
    const pid = pb.isBuiltin ? undefined : pb.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(pb);
      continue;
    }
    if (activePid && proj.id === activePid) {
      currentProject.push(pb);
      continue;
    }
    if (proj.archived) continue;
    if (hasQuery) {
      otherActiveProjects.push(pb);
    }
  }

  return [...currentProject, ...globalItems, ...otherActiveProjects];
}

/**
 * Selects enabled tools for Launcher (`闪派` floating bar):
 * - Without a search query: only global tools (`!projectId`) so everyday launcher stays clean.
 * - With a search query: global tools plus active (non-archived) project tools so any project tool
 *   like `superun 分支管理` is reachable in 1 second by typing its name.
 */
export function selectToolsForLauncher(
  tools: readonly ToolRegistryRecord[],
  projects: readonly TaskProject[],
  options: { query?: string; activeProjectId?: string | null } = {},
): ToolRegistryRecord[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const hasQuery = Boolean(options.query?.trim());
  const activePid = options.activeProjectId?.trim() || "";

  const matchedProject: ToolRegistryRecord[] = [];
  const globalItems: ToolRegistryRecord[] = [];
  const otherActiveProjects: ToolRegistryRecord[] = [];

  for (const tool of tools) {
    if (!tool.enabled || !tool.showInLauncher) continue;
    const pid = tool.sourceKind === "builtin" ? undefined : tool.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(tool);
      continue;
    }
    if (proj.archived) continue;
    if (activePid && proj.id === activePid) {
      matchedProject.push(tool);
    } else if (hasQuery) {
      otherActiveProjects.push(tool);
    }
  }

  return [...matchedProject, ...globalItems, ...otherActiveProjects];
}

/**
 * Selects playbooks for Flash Dispatch (`ContextPanel` & Launcher `/`):
 * - Without a search query or matched project: strictly global playbooks so project-specific shortcuts
 *   do not crowd out everyday shortcuts.
 * - With a search query (Launcher `/...`): global playbooks + active project playbooks.
 * - With a matched project: matched project playbooks prioritized before global playbooks.
 */
export function selectPlaybooksForFlash(
  playbooks: readonly QuickAction[],
  projects: readonly TaskProject[],
  options: { query?: string; activeProjectId?: string | null } = {},
): QuickAction[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const hasQuery = Boolean(options.query?.trim());
  const activePid = options.activeProjectId?.trim() || "";

  const matchedProject: QuickAction[] = [];
  const globalItems: QuickAction[] = [];
  const otherActiveProjects: QuickAction[] = [];

  for (const pb of playbooks) {
    const pid = pb.isBuiltin ? undefined : pb.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(pb);
      continue;
    }
    if (proj.archived) continue;
    if (activePid && proj.id === activePid) {
      matchedProject.push(pb);
    } else if (hasQuery) {
      otherActiveProjects.push(pb);
    }
  }

  return [...matchedProject, ...globalItems, ...otherActiveProjects];
}

/**
 * Selects enabled micro-tools eligible for ContextPanel matching.
 * Excludes project-scoped tools unless `activeProjectId` matches, and always excludes archived projects.
 */
export function selectToolsForContextPanel(
  tools: readonly ToolRegistryRecord[],
  projects: readonly TaskProject[],
  options: { activeProjectId?: string | null } = {},
): ToolRegistryRecord[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const activePid = options.activeProjectId?.trim() || "";

  const matchedProject: ToolRegistryRecord[] = [];
  const globalItems: ToolRegistryRecord[] = [];

  for (const tool of tools) {
    if (!tool.enabled) continue;
    const pid = tool.sourceKind === "builtin" ? undefined : tool.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(tool);
      continue;
    }
    if (proj.archived) continue;
    if (activePid && proj.id === activePid) {
      matchedProject.push(tool);
    }
  }

  return [...matchedProject, ...globalItems];
}
