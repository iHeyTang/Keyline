/** Positions include the gap after each row, so either spacer can replace
 * any number of adjacent rows without changing the space between bubbles. */
export interface VirtualRow {
  key: string;
  estimate: number;
  promptId?: string;
  spaceBefore?: boolean;
  taskId?: string;
  foldedTaskIds?: string[];
  /** Row keys absorbed into this row (e.g. when a chain collapses), so scroll anchoring falls back smoothly. */
  absorbsKeys?: string[];
}

export interface RowAnchor {
  key: string;
  top: number;
  /** Scroll-invariant document offset (`rect.top - streamTop + scrollTop`) for exact anchor restoration. */
  docTop?: number;
}

export function threadLayout(rows: readonly VirtualRow[], sizes: ReadonlyMap<string, number>, gap: number) {
  const offsets = [0];
  const indices = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    indices.set(row.key, i);
    offsets.push(offsets[i]! + (sizes.get(row.key) ?? row.estimate) + gap);
  }
  return { offsets, indices, total: Math.max(0, offsets[rows.length]! - gap) };
}

export function rowAtOffset(offsets: readonly number[], top: number) {
  let lo = 0, hi = offsets.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= top) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function threadWindow(
  layout: ReturnType<typeof threadLayout>,
  top: number,
  height: number,
  buffer = Math.max(480, height),
) {
  const { offsets } = layout;
  const count = offsets.length - 1;
  const start = rowAtOffset(offsets, top - buffer);
  const end = Math.min(count, rowAtOffset(offsets, top + height + buffer) + 1);
  return { start, end, before: offsets[start]!, after: offsets[count]! - offsets[end]! };
}

/**
 * Resolve the first surviving anchor from a priority list of visible rows.
 * If the topmost anchor disappeared (e.g. a system notice absorbed on page prepend or a
 * step collapsed into its chain tail), fall back to the next visible row or the absorbing row
 * instead of resetting the viewport to the bottom.
 */
export function resolveVirtualAnchor(
  layout: ReturnType<typeof threadLayout>,
  anchors: RowAnchor | readonly RowAnchor[] | null | undefined,
  rows?: readonly VirtualRow[],
): { index: number; anchor: RowAnchor } | null {
  const list = !anchors ? [] : Array.isArray(anchors) ? anchors : [anchors];
  if (list.length === 0) return null;
  for (const candidate of list) {
    const index = layout.indices.get(candidate.key);
    if (index !== undefined) return { index, anchor: candidate };
  }
  if (rows) {
    for (const candidate of list) {
      const absorber = rows.findIndex((row) => row.absorbsKeys?.includes(candidate.key));
      if (absorber >= 0) {
        return {
          index: absorber,
          anchor: {
            key: rows[absorber]!.key,
            top: candidate.top,
            ...(typeof candidate.docTop === "number" ? { docTop: candidate.docTop } : {}),
          },
        };
      }
    }
  }
  return null;
}

// The browser can clamp a jump at either end of the stream. Use the same
// bounded reading position for rendering and for checking the measured range.
export function windowTop(
  layout: ReturnType<typeof threadLayout>,
  height: number,
  anchor: RowAnchor | readonly RowAnchor[] | null,
  focusKey?: string,
  rows?: readonly VirtualRow[],
) {
  const focus = focusKey ? layout.indices.get(focusKey) : undefined;
  const resolved = resolveVirtualAnchor(layout, anchor, rows);
  const bottom = Math.max(0, layout.total - height);
  const top = focus !== undefined ? layout.offsets[focus]! - Math.min(100, height * 0.22)
    : resolved ? layout.offsets[resolved.index]! - resolved.anchor.top : bottom;
  return Math.max(0, Math.min(top, bottom));
}
