import { tr } from "../shared/i18n.ts";

export interface TaskRailFilterProjectLike {
  id: string;
  name: string;
  color: string;
  archived?: boolean;
}

export interface TaskRailFilterAgentLike {
  id: string;
  name: string;
}

export type TaskRailSourceFilter = "all" | "manual" | "automated";

export interface TaskRailFilterChip {
  id: "project" | "agent" | "source";
  label: string;
  color?: string;
  title?: string;
}

export function countActiveTaskRailFilters(
  projectFilter: string,
  agentFilter: string,
  options?: { ignoreProject?: boolean; sourceFilter?: TaskRailSourceFilter },
): number {
  let count = 0;
  if (!options?.ignoreProject && projectFilter && projectFilter !== "all") count += 1;
  if (agentFilter && agentFilter !== "all") count += 1;
  if (options?.sourceFilter && options.sourceFilter !== "all") count += 1;
  return count;
}

export function toggleTaskRailFilterValue(currentValue: string, nextValue: string): string {
  if (nextValue === "all") return "all";
  return currentValue === nextValue ? "all" : nextValue;
}

export function buildTaskRailFilterChips({
  projectFilter,
  agentFilter,
  sourceFilter = "all",
  selectedProject,
  activeFilterAgent,
  hideProjectChip = false,
}: {
  projectFilter: string;
  agentFilter: string;
  sourceFilter?: TaskRailSourceFilter;
  selectedProject?: TaskRailFilterProjectLike | null;
  activeFilterAgent?: TaskRailFilterAgentLike | null;
  hideProjectChip?: boolean;
}): TaskRailFilterChip[] {
  const chips: TaskRailFilterChip[] = [];

  if (!hideProjectChip) {
    if (projectFilter === "unassigned") {
      chips.push({
        id: "project",
        label: tr("未分类", "Uncategorized"),
        title: tr("仅显示未分类任务", "Show only uncategorized tasks"),
      });
    } else if (projectFilter !== "all" && selectedProject) {
      chips.push({
        id: "project",
        label: selectedProject.name,
        color: selectedProject.color,
        title: selectedProject.archived
          ? tr("已归档项目 · {name}", "Archived project · {name}", { name: selectedProject.name })
          : tr("项目 · {name}", "Project · {name}", { name: selectedProject.name }),
      });
    }
  }

  if (agentFilter !== "all" && activeFilterAgent) {
    chips.push({
      id: "agent",
      label: activeFilterAgent.name,
      title: tr("伙伴 · {name}", "Partner · {name}", { name: activeFilterAgent.name }),
    });
  }

  if (sourceFilter === "manual") {
    chips.push({
      id: "source",
      label: tr("手动任务", "Manual tasks"),
      title: tr("仅显示手动发起与已接管的任务", "Show only manual and followed-up tasks"),
    });
  } else if (sourceFilter === "automated") {
    chips.push({
      id: "source",
      label: tr("定时与自动化", "Scheduled & Automated"),
      title: tr("仅显示定时与自动化触发的任务", "Show only scheduled and automated tasks"),
    });
  }

  return chips;
}

export interface PopoverRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface PopoverViewportLike {
  width: number;
  height: number;
}

export interface PopoverPositionStyle {
  top: number;
  left: number;
  maxHeight: number;
}

export function computeTaskFilterPopoverPosition(
  anchorRect: PopoverRectLike,
  viewport: PopoverViewportLike,
  popoverWidth = 236,
  maxPopoverHeight = 420,
): PopoverPositionStyle {
  const edgeGap = 10;
  const top = Math.max(edgeGap, Math.round(anchorRect.bottom + 6));
  const preferredLeft = Math.round(anchorRect.right - popoverWidth);
  const maxLeft = Math.max(edgeGap, viewport.width - popoverWidth - edgeGap);
  const left = Math.max(edgeGap, Math.min(preferredLeft, maxLeft));
  const availableHeight = viewport.height - top - 14;
  const maxHeight = Math.max(180, Math.min(maxPopoverHeight, Math.round(availableHeight)));
  return { top, left, maxHeight };
}
