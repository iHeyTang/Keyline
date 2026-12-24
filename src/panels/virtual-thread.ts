/** Positions include the gap after each row, so either spacer can replace
 * any number of adjacent rows without changing the space between bubbles. */
export interface VirtualRow {
  key: string;
  estimate: number;
  promptId?: string;
  spaceBefore?: boolean;
  taskId?: string;
  foldedTaskIds?: string[];
}

export interface RowAnchor {
  key: string;
  top: number;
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

export function threadWindow(layout: ReturnType<typeof threadLayout>, top: number, height: number) {
  const { offsets } = layout;
  const count = offsets.length - 1;
  const buffer = Math.max(480, height);
  const start = rowAtOffset(offsets, top - buffer);
  const end = Math.min(count, rowAtOffset(offsets, top + height + buffer) + 1);
  return { start, end, before: offsets[start]!, after: offsets[count]! - offsets[end]! };
}

// The browser can clamp a jump at either end of the stream. Use the same
// bounded reading position for rendering and for checking the measured range.
export function windowTop(layout: ReturnType<typeof threadLayout>, height: number, anchor: RowAnchor | null, focusKey?: string) {
  const focus = focusKey ? layout.indices.get(focusKey) : undefined;
  const position = anchor && layout.indices.get(anchor.key);
  const bottom = Math.max(0, layout.total - height);
  const top = focus !== undefined ? layout.offsets[focus]! - Math.min(100, height * 0.22)
    : position != null && anchor ? layout.offsets[position]! - anchor.top : bottom;
  return Math.max(0, Math.min(top, bottom));
}
