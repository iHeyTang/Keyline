import type { ResolvedContextActionContribution } from "../../packages/agent/plugins/types.ts";

export type DeskHeaderActionGroup = "primary" | "plugin" | "context";
export type DeskHeaderActionVisibility = "always" | "overflow_only" | "menu_only";
export type DeskHeaderActionTone = "default" | "danger";

export interface DeskHeaderActionDescriptor {
  id: string;
  group: DeskHeaderActionGroup;
  priority: number;
  /** Whether this action folds into the `⋮` overflow menu in compact mode. */
  collapsible: boolean;
  /**
   * "always" renders inline in expanded headers and folds into overflow if collapsible in compact mode.
   * "overflow_only" renders only inside the compact overflow menu (e.g. secondary actions already exposed inline elsewhere).
   * "menu_only" always renders inside the `⋮` overflow menu in both expanded and compact headers.
   */
  visibility?: DeskHeaderActionVisibility;
  tone?: DeskHeaderActionTone;
  dividerBefore?: boolean;
  label: string;
  menuLabel?: string;
  tooltip?: string;
  active?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  ariaHaspopup?: "menu" | "dialog";
  ariaExpanded?: boolean;
  onSelect: (anchorEl?: HTMLElement | null) => void;
}

const GROUP_RANK: Record<DeskHeaderActionGroup, number> = {
  primary: 0,
  plugin: 1,
  context: 2,
};

export function sortDeskHeaderActions<T extends DeskHeaderActionDescriptor>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    const groupDiff = GROUP_RANK[a.group] - GROUP_RANK[b.group];
    if (groupDiff !== 0) return groupDiff;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id.localeCompare(b.id);
  });
}

export function partitionDeskHeaderActions<T extends DeskHeaderActionDescriptor>(
  items: readonly T[],
  options: { compact: boolean },
): { inline: T[]; overflow: T[] } {
  const ordered = sortDeskHeaderActions(items);
  const inline: T[] = [];
  const overflow: T[] = [];

  for (const item of ordered) {
    const visibility = item.visibility ?? "always";
    if (visibility === "menu_only") {
      overflow.push(item);
      continue;
    }
    if (!options.compact) {
      if (visibility !== "overflow_only") {
        inline.push(item);
      }
      continue;
    }
    if (visibility === "overflow_only" || item.collapsible) {
      overflow.push(item);
    } else {
      inline.push(item);
    }
  }

  overflow.sort((a, b) => {
    const aDanger = a.tone === "danger" ? 1 : 0;
    const bDanger = b.tone === "danger" ? 1 : 0;
    return aDanger - bDanger;
  });

  return { inline, overflow };
}

export function buildPluginDeskHeaderActionDescriptors(
  actions: readonly ResolvedContextActionContribution[],
  onTrigger: (action: ResolvedContextActionContribution) => void,
): DeskHeaderActionDescriptor[] {
  return actions.map((act, index) => ({
    id: `plugin:${act.pluginSlug}:${act.actionId}`,
    group: "plugin",
    priority: index,
    collapsible: true,
    visibility: "always",
    label: act.label,
    menuLabel: act.label,
    tooltip: act.pluginName ? `${act.label} · ${act.pluginName}` : act.label,
    onSelect: () => onTrigger(act),
  }));
}

export type StageContextSubjectKind =
  | "matter"
  | "wiki"
  | "tools"
  | "automations"
  | "external"
  | "empty";

/**
 * Resolves the project associated with the active main stage subject rather than
 * whichever left-rail navigation entry/filter was used to arrive there.
 */
export function resolveStageContextProject<T extends { id: string }>(options: {
  subjectKind: StageContextSubjectKind;
  matterProjectId?: string | null;
  matterLoaded?: boolean;
  scopedProjectId?: string | null;
  wikiOverrideProjectId?: string | null;
  projectsById: ReadonlyMap<string, T>;
}): T | undefined {
  const {
    subjectKind,
    matterProjectId,
    matterLoaded = true,
    scopedProjectId,
    wikiOverrideProjectId,
    projectsById,
  } = options;

  if (wikiOverrideProjectId) {
    const override = projectsById.get(wikiOverrideProjectId);
    if (override) return override;
  }

  if (subjectKind === "matter") {
    if (matterProjectId) {
      const matterProj = projectsById.get(matterProjectId);
      if (matterProj) return matterProj;
    }
    if (!matterLoaded && scopedProjectId) {
      return projectsById.get(scopedProjectId);
    }
    return undefined;
  }

  return scopedProjectId ? projectsById.get(scopedProjectId) : undefined;
}

export interface MatterSwitchSidebarTransition {
  nextOpen: boolean;
  nextFullscreen: boolean;
  nextExtensionId: string;
  resetCompanionTool: boolean;
  resetTransientPreviews: boolean;
}

/**
 * Computes how the right conversation sidebar transitions when switching from one
 * task to another. An open sidebar stays open and follows the newly selected task
 * instead of collapsing; fullscreen split resets so the new task stream is visible.
 */
export function resolveSidebarTransitionOnMatterSwitch(options: {
  prevProjectId: string | null;
  nextProjectId: string | null;
  sidebarOpen: boolean;
  activeExtensionId: string;
  explicitOpenExtension?: "browser" | "files" | "tools" | null;
}): MatterSwitchSidebarTransition {
  const {
    prevProjectId,
    nextProjectId,
    sidebarOpen,
    activeExtensionId,
    explicitOpenExtension = null,
  } = options;

  const sameProjectTools = Boolean(
    sidebarOpen
    && activeExtensionId === "tools"
    && prevProjectId
    && prevProjectId === nextProjectId,
  );

  return {
    nextOpen: explicitOpenExtension ? true : sidebarOpen,
    nextFullscreen: false,
    nextExtensionId: explicitOpenExtension ?? activeExtensionId,
    resetCompanionTool: explicitOpenExtension !== "tools" && !sameProjectTools,
    resetTransientPreviews: true,
  };
}

export function formatHeaderFolderTail(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  return normalized || rawPath;
}
