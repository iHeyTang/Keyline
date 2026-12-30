import { useCallback, useEffect, useState } from "react";

// WebView2 reports client coordinates in CSS pixels, already adjusted for monitor DPI.
export function windowsWorkspaceLayout(width: number) {
  return width < 760 ? "single" : width < 1050 ? "compact" : "wide";
}

/**
 * Tightest conversation stream width that keeps headers, traces, handoff cards,
 * and the 5-control running composer toolbar single-line without wrapping.
 */
export const CONVERSATION_STREAM_MIN_WIDTH = 320;

/** Extra outward pull (px) required to cancel a pending drag-to-collapse gesture. */
export const SIDEBAR_DRAG_COLLAPSE_HYSTERESIS_PX = 16;

/**
 * Default inward overshoot (px) past `minWidth` required to trigger the
 * drag-to-collapse prompt. Keeps minimum-width resizing safe from accidental
 * triggers without forcing the user to drag far past the edge.
 */
export const SIDEBAR_DRAG_COLLAPSE_OVERSHOOT_PX = 48;

/**
 * Computes the raw drag width threshold below which dragging a resizable
 * sidebar enters the collapse-pending state.
 */
export function resolveSidebarCollapseThreshold(
  minWidth: number,
  explicitThreshold?: number,
): number {
  if (!Number.isFinite(minWidth)) return 0;
  const safeMin = Math.max(0, Math.round(minWidth));
  if (safeMin <= 0) return 0;
  if (typeof explicitThreshold === "number" && Number.isFinite(explicitThreshold)) {
    return Math.max(0, Math.min(safeMin - 1, Math.round(explicitThreshold)));
  }
  if (safeMin <= SIDEBAR_DRAG_COLLAPSE_OVERSHOOT_PX * 2) {
    return Math.max(0, Math.min(safeMin - 1, Math.round(safeMin * 0.5)));
  }
  return Math.max(0, Math.min(safeMin - 1, safeMin - SIDEBAR_DRAG_COLLAPSE_OVERSHOOT_PX));
}

/**
 * Evaluates whether a resize drag targeting `rawWidth` should be in the
 * collapse-pending state, applying hysteresis when pulling back wider so
 * the boundary never flickers.
 */
export function evaluateSidebarDragCollapse(input: {
  rawWidth: number;
  minWidth: number;
  currentlyPending: boolean;
  collapseThreshold?: number;
}): boolean {
  if (!Number.isFinite(input.rawWidth) || !Number.isFinite(input.minWidth)) return false;
  const safeMin = Math.max(0, Math.round(input.minWidth));
  if (safeMin <= 0) return false;
  const threshold = resolveSidebarCollapseThreshold(safeMin, input.collapseThreshold);
  if (input.currentlyPending) {
    const exitThreshold = Math.min(safeMin - 1, threshold + SIDEBAR_DRAG_COLLAPSE_HYSTERESIS_PX);
    return input.rawWidth <= exitThreshold;
  }
  return input.rawWidth <= threshold;
}

export interface SplitPaneSpec {
  open: boolean;
  desired: number;
  min: number;
  /** Optional upper bound. When omitted or non-finite, bounded only by live container budget. */
  max?: number;
}

export interface SplitPaneLayoutInput {
  containerWidth: number;
  centerMin: number;
  left?: SplitPaneSpec;
  right?: SplitPaneSpec;
}

export interface SplitPaneLayoutResult {
  leftWidth: number;
  rightWidth: number;
  maxLeft: number;
  maxRight: number;
  centerWidth: number;
  canFitBoth: boolean;
}

function resolvePaneMax(spec?: SplitPaneSpec): number {
  return typeof spec?.max === "number" && Number.isFinite(spec.max)
    ? spec.max
    : Number.POSITIVE_INFINITY;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Solves live widths for 2-pane or 3-pane split layouts while strictly protecting
 * every visible pane's minimum width (especially the primary center content pane).
 */
export function solveSplitPaneWidths(input: SplitPaneLayoutInput): SplitPaneLayoutResult {
  const { containerWidth, centerMin, left, right } = input;
  const leftMax = resolvePaneMax(left);
  const rightMax = resolvePaneMax(right);
  const baseLeft = left ? Math.round(clamp(left.desired, left.min, leftMax)) : 0;
  const baseRight = right ? Math.round(clamp(right.desired, right.min, rightMax)) : 0;

  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      leftWidth: baseLeft,
      rightWidth: baseRight,
      maxLeft: left ? (Number.isFinite(leftMax) ? leftMax : Math.max(left.min, baseLeft)) : 0,
      maxRight: right ? (Number.isFinite(rightMax) ? rightMax : Math.max(right.min, baseRight)) : 0,
      centerWidth: centerMin,
      canFitBoth: true,
    };
  }

  const totalWidth = Math.round(containerWidth);
  const budget = Math.max(0, totalWidth - centerMin);
  const canFitBoth = !left || !right || totalWidth >= left.min + centerMin + right.min;

  const leftOpen = Boolean(left?.open);
  const rightOpen = Boolean(right?.open);

  let leftWidth = baseLeft;
  let rightWidth = baseRight;
  let maxLeft = left ? Math.round(Math.min(leftMax, Math.max(left.min, budget))) : 0;
  let maxRight = right ? Math.round(Math.min(rightMax, Math.max(right.min, budget))) : 0;

  if (left && leftOpen && right && rightOpen) {
    const minSum = left.min + right.min;
    if (baseLeft + baseRight <= budget) {
      leftWidth = baseLeft;
      rightWidth = baseRight;
    } else if (budget >= minSum) {
      const leftExtra = Math.max(0, baseLeft - left.min);
      const rightExtra = Math.max(0, baseRight - right.min);
      const totalExtra = leftExtra + rightExtra;
      const availableExtra = budget - minSum;
      if (totalExtra > 0) {
        leftWidth = Math.round(left.min + (leftExtra / totalExtra) * availableExtra);
        leftWidth = Math.round(clamp(leftWidth, left.min, Math.min(leftMax, budget - right.min)));
        rightWidth = Math.round(clamp(budget - leftWidth, right.min, rightMax));
      } else {
        leftWidth = left.min;
        rightWidth = right.min;
      }
    } else {
      // Extreme narrow container where both minimums + centerMin exceed totalWidth:
      // still protect centerMin by scaling both rails proportionally within budget.
      const ratio = minSum > 0 ? budget / minSum : 0;
      leftWidth = Math.max(0, Math.floor(left.min * ratio));
      rightWidth = Math.max(0, budget - leftWidth);
    }

    maxLeft = budget >= minSum
      ? Math.round(clamp(budget - rightWidth, left.min, leftMax))
      : leftWidth;
    maxRight = budget >= minSum
      ? Math.round(clamp(budget - leftWidth, right.min, rightMax))
      : rightWidth;
  } else if (left && leftOpen) {
    if (budget >= left.min) {
      maxLeft = Math.round(Math.min(leftMax, budget));
      leftWidth = Math.round(clamp(baseLeft, left.min, maxLeft));
    } else {
      maxLeft = budget;
      leftWidth = Math.min(baseLeft, budget);
    }
    if (right) {
      maxRight = Math.round(Math.min(rightMax, Math.max(right.min, budget - leftWidth)));
    }
  } else if (right && rightOpen) {
    if (budget >= right.min) {
      maxRight = Math.round(Math.min(rightMax, budget));
      rightWidth = Math.round(clamp(baseRight, right.min, maxRight));
    } else {
      maxRight = budget;
      rightWidth = Math.min(baseRight, budget);
    }
    if (left) {
      maxLeft = Math.round(Math.min(leftMax, Math.max(left.min, budget - rightWidth)));
    }
  }

  const occupied = (leftOpen ? leftWidth : 0) + (rightOpen ? rightWidth : 0);
  const centerWidth = Math.max(0, totalWidth - occupied);

  return {
    leftWidth,
    rightWidth,
    maxLeft,
    maxRight,
    centerWidth,
    canFitBoth,
  };
}

export interface ResizeObserverBoxSizeLike {
  readonly inlineSize: number;
}

export interface ResizeObserverEntryLike {
  readonly borderBoxSize?: ResizeObserverBoxSizeLike | readonly ResizeObserverBoxSizeLike[] | null;
  readonly contentRect?: { readonly width: number } | null;
}

/**
 * Resolves an observed container's CSS border-box width so responsive layout
 * thresholds never couple to the element's own padding (e.g. `padding-right`
 * transitions on `.pp-shell-main-head`).
 */
export function resolveObservedBorderBoxWidth(
  entry: ResizeObserverEntryLike | undefined,
  element: { getBoundingClientRect(): { readonly width: number } },
): number {
  const rawBorderBox = entry?.borderBoxSize;
  const borderInlineSize = Array.isArray(rawBorderBox)
    ? rawBorderBox[0]?.inlineSize
    : rawBorderBox && typeof rawBorderBox === "object" && "inlineSize" in rawBorderBox
      ? (rawBorderBox as ResizeObserverBoxSizeLike).inlineSize
      : undefined;
  if (typeof borderInlineSize === "number" && Number.isFinite(borderInlineSize) && borderInlineSize > 0) {
    return Math.round(borderInlineSize);
  }
  const rectWidth = element.getBoundingClientRect().width;
  if (typeof rectWidth === "number" && Number.isFinite(rectWidth) && rectWidth > 0) {
    return Math.round(rectWidth);
  }
  return 0;
}

export function useContainerWidth<T extends HTMLElement = HTMLDivElement>(): [(el: T | null) => void, number] {
  const [element, setElement] = useState<T | null>(null);
  const [width, setWidth] = useState(0);

  const ref = useCallback((node: T | null) => {
    setElement(node);
  }, []);

  useEffect(() => {
    if (!element) return;

    let pendingWidth = 0;
    const measure = () => {
      const next = resolveObservedBorderBoxWidth(undefined, element);
      if (next > 0) {
        pendingWidth = next;
        setWidth((curr) => (curr === next ? curr : next));
      }
    };

    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }

    let rafId = 0;
    const observer = new ResizeObserver((entries) => {
      const next = resolveObservedBorderBoxWidth(entries[0], element);
      if (next <= 0 || next === pendingWidth) return;
      pendingWidth = next;
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const committed = pendingWidth;
        if (committed > 0) {
          setWidth((curr) => (curr === committed ? curr : committed));
        }
      });
    });
    try {
      observer.observe(element, { box: "border-box" });
    } catch {
      observer.observe(element);
    }
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [element]);

  return [ref, width];
}
