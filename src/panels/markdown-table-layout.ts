export const MIN_MARKDOWN_TABLE_COL_WIDTH = 56;
export const MAX_MARKDOWN_TABLE_COL_WIDTH = 960;

export const MIN_MARKDOWN_TABLE_ZOOM = 0.8;
export const MAX_MARKDOWN_TABLE_ZOOM = 1.6;
export const DEFAULT_MARKDOWN_TABLE_ZOOM = 1;
export const MARKDOWN_TABLE_ZOOM_STEP = 0.1;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function clampMarkdownTableZoom(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MARKDOWN_TABLE_ZOOM;
  const rounded = Math.round(value * 100) / 100;
  return Math.min(MAX_MARKDOWN_TABLE_ZOOM, Math.max(MIN_MARKDOWN_TABLE_ZOOM, rounded));
}

export function stepMarkdownTableZoom(current: number, direction: -1 | 1): number {
  const next = Math.round((current + direction * MARKDOWN_TABLE_ZOOM_STEP) * 10) / 10;
  return clampMarkdownTableZoom(next);
}

export interface ResizeColumnParams {
  startWidths: readonly number[];
  columnIndex: number;
  deltaX: number;
  containerWidth: number;
  minColWidth?: number;
  maxColWidth?: number;
}

/**
 * Computes next column widths (px) during a resize drag or keyboard step in a horizontal-scroll
 * table. Adjusts column `i` independently so widening never crushes sibling columns; when
 * shrinking pulls total width below `containerWidth`, the neighbor absorbs the difference so
 * the table continues to fill its rounded frame cleanly (including in wide/zoomed-out modals
 * where a column naturally exceeds `maxColWidth`).
 */
export function computeResizedColumnWidths(params: ResizeColumnParams): number[] {
  const {
    startWidths,
    columnIndex,
    deltaX,
    containerWidth,
    minColWidth = MIN_MARKDOWN_TABLE_COL_WIDTH,
    maxColWidth = MAX_MARKDOWN_TABLE_COL_WIDTH,
  } = params;

  const count = startWidths.length;
  if (count === 0 || columnIndex < 0 || columnIndex >= count) {
    return [...startWidths];
  }

  const safeContainer = Math.max(0, Math.round(containerWidth));
  const sanitized = startWidths.map((w) => Math.max(1, Math.round(w)));
  const effectiveMin = Math.max(28, minColWidth);
  const effectiveMax = Math.max(maxColWidth, safeContainer);

  const current = sanitized[columnIndex]!;
  const colMax = Math.max(effectiveMax, current);
  const next = [...sanitized];
  next[columnIndex] = Math.round(clamp(current + deltaX, effectiveMin, colMax));

  const sum = next.reduce((acc, w) => acc + w, 0);
  if (safeContainer > 0 && sum < safeContainer) {
    const deficit = safeContainer - sum;
    const absorbIdx = columnIndex < count - 1 ? columnIndex + 1 : columnIndex;
    next[absorbIdx] = Math.round(Math.max(effectiveMin, next[absorbIdx]! + deficit));
  }

  return next;
}
