export interface PartnerItemMetric {
  id: string;
  top: number;
  height: number;
  bottom: number;
}

/**
 * Computes the exact top offset of the dragged item for each candidate target slot `0..n-1`.
 * Strictly monotonic even when items have different heights (e.g. expanded external channels).
 */
export function computeSlotTops(
  metrics: readonly PartnerItemMetric[],
  dragIndex: number,
  gap: number,
): number[] {
  const n = metrics.length;
  if (n === 0 || dragIndex < 0 || dragIndex >= n) return [];
  const safeGap = Math.max(0, gap);
  const slotTops = new Array<number>(n);
  let y = metrics[0]!.top;
  let slot = 0;
  slotTops[slot] = y;
  for (let i = 0; i < n; i += 1) {
    if (i === dragIndex) continue;
    y += metrics[i]!.height + safeGap;
    slot += 1;
    slotTops[slot] = y;
  }
  return slotTops;
}

/**
 * Clamps the dragged item's vertical translate offset to stay cleanly within the partner list bounds.
 */
export function clampDragOffsetY(
  metrics: readonly PartnerItemMetric[],
  dragIndex: number,
  rawDeltaY: number,
  gap: number,
  overscroll = 4,
): number {
  const n = metrics.length;
  if (n <= 1 || dragIndex < 0 || dragIndex >= n) return 0;
  const slotTops = computeSlotTops(metrics, dragIndex, gap);
  const startTop = metrics[dragIndex]!.top;
  const minOffset = slotTops[0]! - startTop - overscroll;
  const maxOffset = slotTops[n - 1]! - startTop + overscroll;
  return Math.max(minOffset, Math.min(maxOffset, rawDeltaY));
}

/**
 * Resolves the target drop index via nearest-slot Voronoi partitioning over static initial metrics.
 * Monotonic in `deltaY`, so target index transitions cannot oscillate even for variable-height rows.
 */
export function computePartnerDropIndex(
  metrics: readonly PartnerItemMetric[],
  dragIndex: number,
  deltaY: number,
  gap: number,
): number {
  const n = metrics.length;
  if (n <= 1 || dragIndex < 0 || dragIndex >= n) return Math.max(0, dragIndex);
  const slotTops = computeSlotTops(metrics, dragIndex, gap);
  const draggedTop = metrics[dragIndex]!.top + deltaY;
  let target = 0;
  for (let k = 0; k < n - 1; k += 1) {
    const midpoint = (slotTops[k]! + slotTops[k + 1]!) / 2;
    if (draggedTop >= midpoint) {
      target = k + 1;
    } else {
      break;
    }
  }
  return target;
}

/**
 * Computes the vertical shift (in px) for non-dragged sibling items while a drag is active.
 */
export function computePartnerShiftY(
  index: number,
  dragIndex: number,
  targetIndex: number,
  dragSlotSize: number,
): number {
  if (index === dragIndex || dragIndex === targetIndex) return 0;
  if (dragIndex < targetIndex && index > dragIndex && index <= targetIndex) {
    return -dragSlotSize;
  }
  if (dragIndex > targetIndex && index >= targetIndex && index < dragIndex) {
    return dragSlotSize;
  }
  return 0;
}

/**
 * Returns a new array with the item at `fromIndex` moved to `toIndex`.
 */
export function moveItemInArray<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const n = items.length;
  if (fromIndex < 0 || fromIndex >= n || toIndex < 0 || toIndex >= n || fromIndex === toIndex) {
    return items.slice();
  }
  const next = items.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

/**
 * Optimistically reorders a list of agent profiles according to `orderedActiveIds`,
 * preserving any active agents not in the list (in their existing relative order) and
 * keeping archived agents intact at the end.
 */
export function applyAgentOrder<T extends { id: string; archived?: boolean; sortOrder?: number }>(
  agents: readonly T[],
  orderedActiveIds: readonly string[],
): T[] {
  const active = agents.filter((agent) => !agent.archived);
  const archived = agents.filter((agent) => agent.archived);
  const activeById = new Map(active.map((agent) => [agent.id, agent]));

  const nextActive: T[] = [];
  const placed = new Set<string>();
  for (const id of orderedActiveIds) {
    const found = activeById.get(id);
    if (found && !placed.has(id)) {
      nextActive.push(found);
      placed.add(id);
    }
  }
  for (const agent of active) {
    if (!placed.has(agent.id)) {
      nextActive.push(agent);
      placed.add(agent.id);
    }
  }

  return [
    ...nextActive.map((agent, index) => ({ ...agent, sortOrder: index })),
    ...archived,
  ];
}
