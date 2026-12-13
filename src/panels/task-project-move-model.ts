export interface MoveableProjectLike {
  id: string;
  name: string;
  color: string;
  archived?: boolean;
}

export interface RectBoundsLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface ViewportSizeLike {
  width: number;
  height: number;
}

export interface PointLike {
  x: number;
  y: number;
}

export interface FloatingMenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  placement: "down" | "up";
}

export function normalizeTaskProjectId(projectId?: string | null): string | null {
  if (typeof projectId !== "string") return null;
  const trimmed = projectId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isSameTaskProject(
  currentProjectId?: string | null,
  targetProjectId?: string | null,
): boolean {
  return normalizeTaskProjectId(currentProjectId) === normalizeTaskProjectId(targetProjectId);
}

/**
 * Returns active projects in their existing display order, plus the task's
 * current project if it has been archived so users still see its current state.
 */
export function selectMoveTargetProjects<T extends MoveableProjectLike>(
  projects: readonly T[],
  currentProjectId?: string | null,
): T[] {
  const normalizedCurrent = normalizeTaskProjectId(currentProjectId);
  return projects.filter((proj) => !proj.archived || proj.id === normalizedCurrent);
}

export function computeProjectPickerPopoverPosition(
  anchorRect: RectBoundsLike,
  viewport: ViewportSizeLike,
  options?: {
    popoverWidth?: number;
    estimatedHeight?: number;
    maxPopoverHeight?: number;
    align?: "start" | "end";
    edgeGap?: number;
    offset?: number;
  },
): FloatingMenuPosition {
  const popoverWidth = options?.popoverWidth ?? 224;
  const estimatedHeight = options?.estimatedHeight ?? 260;
  const maxPopoverHeight = options?.maxPopoverHeight ?? 360;
  const align = options?.align ?? "end";
  const edgeGap = options?.edgeGap ?? 10;
  const offset = options?.offset ?? 6;

  const preferredLeft = align === "start"
    ? Math.round(anchorRect.left)
    : Math.round(anchorRect.right - popoverWidth);
  const maxLeft = Math.max(edgeGap, viewport.width - popoverWidth - edgeGap);
  const left = Math.max(edgeGap, Math.min(preferredLeft, maxLeft));

  const spaceBelow = viewport.height - anchorRect.bottom - offset - edgeGap;
  const spaceAbove = anchorRect.top - offset - edgeGap;

  if (spaceBelow >= Math.min(estimatedHeight, 220) || spaceBelow >= spaceAbove) {
    const top = Math.max(edgeGap, Math.round(anchorRect.bottom + offset));
    const maxHeight = Math.max(140, Math.min(maxPopoverHeight, Math.round(viewport.height - top - edgeGap)));
    return { left, top, maxHeight, placement: "down" };
  }

  const bottom = Math.max(edgeGap, Math.round(viewport.height - anchorRect.top + offset));
  const maxHeight = Math.max(140, Math.min(maxPopoverHeight, Math.round(viewport.height - bottom - edgeGap)));
  return { left, bottom, maxHeight, placement: "up" };
}

export function computeContextMenuPosition(
  point: PointLike,
  viewport: ViewportSizeLike,
  options?: {
    menuWidth?: number;
    estimatedHeight?: number;
    maxMenuHeight?: number;
    edgeGap?: number;
  },
): FloatingMenuPosition {
  const menuWidth = options?.menuWidth ?? 228;
  const estimatedHeight = options?.estimatedHeight ?? 300;
  const maxMenuHeight = options?.maxMenuHeight ?? 380;
  const edgeGap = options?.edgeGap ?? 10;

  let left: number;
  if (point.x + menuWidth + edgeGap <= viewport.width) {
    left = Math.max(edgeGap, Math.round(point.x));
  } else {
    left = Math.max(edgeGap, Math.round(Math.min(point.x - menuWidth, viewport.width - menuWidth - edgeGap)));
  }

  const spaceBelow = viewport.height - point.y - edgeGap;
  const spaceAbove = point.y - edgeGap;

  if (spaceBelow >= Math.min(estimatedHeight, 220) || spaceBelow >= spaceAbove) {
    const top = Math.max(edgeGap, Math.round(point.y));
    const maxHeight = Math.max(150, Math.min(maxMenuHeight, Math.round(viewport.height - top - edgeGap)));
    return { left, top, maxHeight, placement: "down" };
  }

  const bottom = Math.max(edgeGap, Math.round(viewport.height - point.y));
  const maxHeight = Math.max(150, Math.min(maxMenuHeight, Math.round(viewport.height - bottom - edgeGap)));
  return { left, bottom, maxHeight, placement: "up" };
}

export function shouldActivateTaskDrag(
  start: PointLike,
  current: PointLike,
  thresholdPx = 6,
): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) >= thresholdPx;
}

export function hitTestProjectDropTarget(
  point: PointLike,
  targets: readonly { projectId: string; rect: RectBoundsLike }[],
): string | null {
  for (const target of targets) {
    const { left, right, top, bottom } = target.rect;
    if (point.x >= left && point.x <= right && point.y >= top && point.y <= bottom) {
      return target.projectId;
    }
  }
  return null;
}
