export const TASK_RAIL_TOOLS_MAX_HEIGHT_KEY = "keyline.paperclip.taskRailToolsMaxHeight";
export const DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT = 180;
export const MIN_TASK_RAIL_TOOLS_HEIGHT = 34;
export const MIN_TASK_RAIL_TASKS_HEIGHT = 120;
const FALLBACK_MAX_TOOLS_HEIGHT = 560;

export function clampTaskRailToolsMaxHeight(desired: number, containerHeight = 0): number {
  const safeDesired = Number.isFinite(desired) ? desired : DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT;
  const ceiling = containerHeight > 0
    ? Math.max(MIN_TASK_RAIL_TOOLS_HEIGHT, Math.floor(containerHeight - MIN_TASK_RAIL_TASKS_HEIGHT))
    : FALLBACK_MAX_TOOLS_HEIGHT;
  return Math.round(Math.max(MIN_TASK_RAIL_TOOLS_HEIGHT, Math.min(ceiling, safeDesired)));
}

export function computeBottomToolsPaneDragHeight(
  startHeight: number,
  startY: number,
  currentY: number,
  containerHeight = 0,
): number {
  // Bottom-docked pane expands when dragging upward (currentY < startY)
  // and shrinks when dragging downward (currentY > startY).
  return clampTaskRailToolsMaxHeight(startHeight + (startY - currentY), containerHeight);
}

export function readTaskRailToolsMaxHeight(
  storage?: Pick<Storage, "getItem"> | null,
): number {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = store?.getItem(TASK_RAIL_TOOLS_MAX_HEIGHT_KEY);
    if (raw == null || raw === "") return DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT;
    return clampTaskRailToolsMaxHeight(parsed);
  } catch {
    return DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT;
  }
}

export function writeTaskRailToolsMaxHeight(
  height: number,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const clamped = clampTaskRailToolsMaxHeight(height);
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(TASK_RAIL_TOOLS_MAX_HEIGHT_KEY, String(clamped));
  } catch {
    // Ignore storage quota/access failures
  }
}
