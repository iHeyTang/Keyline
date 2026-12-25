export type MarkdownTableLayoutMode = "scroll" | "fit" | "bleed";

export const MARKDOWN_TABLE_LAYOUT_MODES: readonly MarkdownTableLayoutMode[] = [
  "scroll",
  "fit",
  "bleed",
];

export const MARKDOWN_TABLE_LAYOUT_STORAGE_KEY = "keyline.markdownTable.layoutMode";
export const DEFAULT_MARKDOWN_TABLE_LAYOUT_MODE: MarkdownTableLayoutMode = "scroll";

export const MIN_MARKDOWN_TABLE_COL_WIDTH = 56;
export const MAX_MARKDOWN_TABLE_COL_WIDTH = 960;

export const MIN_MARKDOWN_TABLE_ZOOM = 0.8;
export const MAX_MARKDOWN_TABLE_ZOOM = 1.6;
export const DEFAULT_MARKDOWN_TABLE_ZOOM = 1;
export const MARKDOWN_TABLE_ZOOM_STEP = 0.1;

export function clampMarkdownTableZoom(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MARKDOWN_TABLE_ZOOM;
  const rounded = Math.round(value * 100) / 100;
  return Math.min(MAX_MARKDOWN_TABLE_ZOOM, Math.max(MIN_MARKDOWN_TABLE_ZOOM, rounded));
}

export function stepMarkdownTableZoom(current: number, direction: -1 | 1): number {
  const next = Math.round((current + direction * MARKDOWN_TABLE_ZOOM_STEP) * 10) / 10;
  return clampMarkdownTableZoom(next);
}

export function normalizeMarkdownTableLayoutMode(raw: unknown): MarkdownTableLayoutMode {
  if (raw === "scroll" || raw === "fit" || raw === "bleed") return raw;
  return DEFAULT_MARKDOWN_TABLE_LAYOUT_MODE;
}

export function readMarkdownTableLayoutMode(
  storage?: Pick<Storage, "getItem"> | null,
): MarkdownTableLayoutMode {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return normalizeMarkdownTableLayoutMode(store?.getItem(MARKDOWN_TABLE_LAYOUT_STORAGE_KEY));
  } catch {
    return DEFAULT_MARKDOWN_TABLE_LAYOUT_MODE;
  }
}

export function writeMarkdownTableLayoutMode(
  mode: MarkdownTableLayoutMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const normalized = normalizeMarkdownTableLayoutMode(mode);
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(MARKDOWN_TABLE_LAYOUT_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota/access failures
  }
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export interface ResizeColumnParams {
  mode: MarkdownTableLayoutMode;
  startWidths: readonly number[];
  columnIndex: number;
  deltaX: number;
  containerWidth: number;
  minColWidth?: number;
  maxColWidth?: number;
}

/**
 * Computes next column widths (px) during a resize drag or keyboard step.
 * - `fit`: redistributes width between column `i` and `i + 1` so total width stays fixed at 100%.
 * - `scroll` / `bleed`: adjusts column `i` independently so widening never crushes sibling columns;
 *   when shrinking pulls total width below `containerWidth`, the neighbor absorbs the difference so
 *   the table continues to fill its rounded frame cleanly.
 */
export function computeResizedColumnWidths(params: ResizeColumnParams): number[] {
  const {
    mode,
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

  if (mode === "fit") {
    if (columnIndex >= count - 1) return sanitized;
    const effectiveMin = safeContainer > 0
      ? Math.min(minColWidth, Math.max(28, Math.floor(safeContainer / count)))
      : minColWidth;
    const leftStart = sanitized[columnIndex]!;
    const rightStart = sanitized[columnIndex + 1]!;
    const pairTotal = leftStart + rightStart;
    const pairMin = Math.min(effectiveMin, Math.floor(pairTotal / 2));
    const nextLeft = Math.round(clamp(leftStart + deltaX, pairMin, Math.max(pairMin, pairTotal - pairMin)));
    const nextRight = Math.max(pairMin, pairTotal - nextLeft);
    const next = [...sanitized];
    next[columnIndex] = nextLeft;
    next[columnIndex + 1] = nextRight;
    return next;
  }

  const effectiveMin = Math.max(28, minColWidth);
  const current = sanitized[columnIndex]!;
  const next = [...sanitized];
  const target = Math.round(clamp(current + deltaX, effectiveMin, maxColWidth));
  next[columnIndex] = target;

  const sum = next.reduce((acc, w) => acc + w, 0);
  if (safeContainer > 0 && sum < safeContainer) {
    const deficit = safeContainer - sum;
    if (columnIndex < count - 1) {
      next[columnIndex + 1] = Math.round(clamp(next[columnIndex + 1]! + deficit, effectiveMin, maxColWidth));
    } else {
      next[columnIndex] = Math.round(clamp(next[columnIndex]! + deficit, effectiveMin, maxColWidth));
    }
  }

  return next;
}

export function computeFitColumnPercentages(widths: readonly number[]): number[] {
  if (widths.length === 0) return [];
  const positive = widths.map((w) => Math.max(1, w));
  const total = positive.reduce((acc, w) => acc + w, 0);
  if (total <= 0) {
    const eq = 100 / positive.length;
    return positive.map(() => eq);
  }
  return positive.map((w) => (w / total) * 100);
}

export interface BleedLayoutParams {
  shellLeft: number;
  shellWidth: number;
  boundsLeft: number;
  boundsClientWidth: number;
  safeLeft: number;
  safeRight: number;
  desiredWidth: number;
}

export interface BleedLayoutResult {
  maxBleedWidth: number;
  frameWidth: number;
  marginLeft: number;
  canBleed: boolean;
  isBleeding: boolean;
}

/**
 * Computes symmetric left/right overflow ("bleed") geometry for a Markdown table inside a
 * centered conversation stream, keeping the frame strictly within `[boundsLeft + safeLeft,
 * boundsLeft + boundsClientWidth - safeRight]` and compensating for asymmetric indents
 * (such as MatterXrayView's `--pp-turn-body-indent`).
 */
export function computeBleedLayout(params: BleedLayoutParams): BleedLayoutResult {
  const {
    shellLeft,
    shellWidth,
    boundsLeft,
    boundsClientWidth,
    safeLeft,
    safeRight,
    desiredWidth,
  } = params;

  const baseWidth = Math.max(0, shellWidth);
  const usableLeft = boundsLeft + Math.max(0, safeLeft);
  const usableRight = boundsLeft + Math.max(0, boundsClientWidth) - Math.max(0, safeRight);
  const usableWidth = Math.max(0, Math.floor(usableRight - usableLeft));
  const maxBleedWidth = Math.max(Math.round(baseWidth), usableWidth);
  const canBleed = maxBleedWidth > baseWidth + 8;

  const clampedDesired = Math.min(maxBleedWidth, Math.max(baseWidth, Math.ceil(desiredWidth)));
  const frameWidth = Math.round(clampedDesired);
  const isBleeding = canBleed && frameWidth > baseWidth + 2;

  if (!isBleeding) {
    return {
      maxBleedWidth,
      frameWidth: Math.round(baseWidth),
      marginLeft: 0,
      canBleed,
      isBleeding: false,
    };
  }

  const boundsCenter = usableLeft + (usableRight - usableLeft) / 2;
  const idealLeft = boundsCenter - frameWidth / 2;
  const minLeft = usableLeft;
  const maxLeft = Math.max(minLeft, usableRight - frameWidth);
  const frameLeft = clamp(idealLeft, minLeft, maxLeft);
  const marginLeft = Math.round(frameLeft - shellLeft);

  return {
    maxBleedWidth,
    frameWidth,
    marginLeft,
    canBleed,
    isBleeding: true,
  };
}

export interface DragBleedOffsetParams {
  startMarginLeft: number;
  shellLeft: number;
  frameWidth: number;
  boundsLeft: number;
  boundsClientWidth: number;
  safeLeft: number;
  safeRight: number;
}

/**
 * While actively dragging a column divider in `bleed` mode, keep the table's left edge anchored
 * so the divider tracks the pointer 1:1, shifting left only if the right edge hits `usableRight`.
 * Re-centering happens smoothly after pointer release.
 */
export function clampBleedOffsetForDrag(params: DragBleedOffsetParams): number {
  const {
    startMarginLeft,
    shellLeft,
    frameWidth,
    boundsLeft,
    boundsClientWidth,
    safeLeft,
    safeRight,
  } = params;

  const usableLeft = boundsLeft + Math.max(0, safeLeft);
  const usableRight = boundsLeft + Math.max(0, boundsClientWidth) - Math.max(0, safeRight);
  const startLeft = shellLeft + startMarginLeft;
  const minLeft = usableLeft;
  const maxLeft = Math.max(minLeft, usableRight - frameWidth);
  const clampedLeft = clamp(startLeft, minLeft, maxLeft);
  return Math.round(clampedLeft - shellLeft);
}
