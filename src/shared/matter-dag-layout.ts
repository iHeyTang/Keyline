import type { BackgroundTask, MatterEdge } from "../../packages/agent/protocol.ts";

export interface DagNodeLayout {
  id: string;
  task: BackgroundTask;
  layer: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  upstreamIds: string[];
  downstreamIds: string[];
}

export interface DagEdgeLayout {
  key: string;
  fromTaskId: string;
  toTaskId: string;
  kind: "dependency" | "review";
  path: string;
}

export interface DagGraphLayout {
  nodes: DagNodeLayout[];
  edges: DagEdgeLayout[];
  width: number;
  height: number;
  layerCount: number;
}

export interface DagLineage {
  upstream: Set<string>;
  downstream: Set<string>;
  edgeKeys: Set<string>;
}

const NODE_WIDTH = 228;
const NODE_HEIGHT = 86;
const COL_GAP = 72;
const ROW_GAP = 22;
const PAD_X = 24;
const PAD_Y = 24;

export function formatDurationMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1_000) return "<1s";
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

/**
 * Compute a deterministic left-to-right layered DAG layout for a Matter's subtasks.
 * - Uses longest-path topological layering so prerequisites always sit strictly left of dependents.
 * - Applies single-pass barycenter ordering within each layer to minimize edge crossings.
 * - Synthesizes dashed QA review edges for `taskKind === "review"` nodes pointing from `parentTaskId`.
 */
export function computeMatterDagLayout(
  subtasks: BackgroundTask[],
  rawEdges: MatterEdge[],
): DagGraphLayout {
  if (subtasks.length === 0) {
    return { nodes: [], edges: [], width: 0, height: 0, layerCount: 0 };
  }

  const nodeById = new Map<string, BackgroundTask>();
  for (const t of subtasks) nodeById.set(t.id, t);

  const combinedEdges: { fromTaskId: string; toTaskId: string; kind: "dependency" | "review" }[] = [];
  const seenEdge = new Set<string>();

  for (const e of rawEdges) {
    if (e.fromTaskId === e.toTaskId) continue;
    if (!nodeById.has(e.fromTaskId) || !nodeById.has(e.toTaskId)) continue;
    const key = `${e.fromTaskId}->${e.toTaskId}`;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    combinedEdges.push({ fromTaskId: e.fromTaskId, toTaskId: e.toTaskId, kind: "dependency" });
  }

  // Link review tasks to the subtask they review so QA loops appear cleanly in the graph.
  for (const t of subtasks) {
    if (t.taskKind === "review" && t.parentTaskId && nodeById.has(t.parentTaskId) && t.parentTaskId !== t.id) {
      const key = `${t.parentTaskId}->${t.id}`;
      if (!seenEdge.has(key)) {
        seenEdge.add(key);
        combinedEdges.push({ fromTaskId: t.parentTaskId, toTaskId: t.id, kind: "review" });
      }
    }
  }

  const inMap = new Map<string, string[]>();
  const outMap = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const t of subtasks) {
    inMap.set(t.id, []);
    outMap.set(t.id, []);
    inDegree.set(t.id, 0);
  }
  for (const e of combinedEdges) {
    outMap.get(e.fromTaskId)!.push(e.toTaskId);
    inMap.get(e.toTaskId)!.push(e.fromTaskId);
    inDegree.set(e.toTaskId, (inDegree.get(e.toTaskId) ?? 0) + 1);
  }

  // Kahn's topological sort + longest-path layering
  const layerOf = new Map<string, number>();
  const queue: string[] = [];
  for (const t of subtasks) {
    if ((inDegree.get(t.id) ?? 0) === 0) {
      layerOf.set(t.id, 0);
      queue.push(t.id);
    }
  }
  // Keep deterministic creation order for roots
  queue.sort((a, b) => (nodeById.get(a)!.createdAt - nodeById.get(b)!.createdAt));

  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited.add(id);
    const curLayer = layerOf.get(id) ?? 0;
    for (const next of outMap.get(id) ?? []) {
      const proposed = curLayer + 1;
      if ((layerOf.get(next) ?? 0) < proposed) layerOf.set(next, proposed);
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }

  // Fallback for any defensive edge case (e.g. unexpected cycle in legacy DB)
  for (const t of subtasks) {
    if (!visited.has(t.id)) {
      const parentLayers = (inMap.get(t.id) ?? []).map((p) => layerOf.get(p) ?? 0);
      layerOf.set(t.id, parentLayers.length ? Math.min(subtasks.length, Math.max(...parentLayers) + 1) : 0);
    }
  }

  let maxLayer = 0;
  const columns = new Map<number, BackgroundTask[]>();
  for (const t of subtasks) {
    const layer = layerOf.get(t.id) ?? 0;
    if (layer > maxLayer) maxLayer = layer;
    const col = columns.get(layer) ?? [];
    col.push(t);
    columns.set(layer, col);
  }

  // Barycenter ordering within each column to minimize crossings
  const rowIndex = new Map<string, number>();
  for (let layer = 0; layer <= maxLayer; layer++) {
    const col = columns.get(layer) ?? [];
    col.sort((a, b) => {
      if (layer > 0) {
        const avg = (id: string) => {
          const parents = inMap.get(id) ?? [];
          if (!parents.length) return Number.MAX_SAFE_INTEGER;
          let sum = 0;
          for (const p of parents) sum += rowIndex.get(p) ?? 0;
          return sum / parents.length;
        };
        const diff = avg(a.id) - avg(b.id);
        if (Math.abs(diff) > 0.001) return diff;
      }
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });
    col.forEach((item, idx) => rowIndex.set(item.id, idx));
  }

  let maxColSize = 1;
  for (const col of columns.values()) {
    if (col.length > maxColSize) maxColSize = col.length;
  }

  const contentHeight = maxColSize * NODE_HEIGHT + Math.max(0, maxColSize - 1) * ROW_GAP;
  const totalWidth = PAD_X * 2 + (maxLayer + 1) * NODE_WIDTH + maxLayer * COL_GAP;
  const totalHeight = PAD_Y * 2 + contentHeight;

  const layouts: DagNodeLayout[] = [];
  const layoutById = new Map<string, DagNodeLayout>();

  for (let layer = 0; layer <= maxLayer; layer++) {
    const col = columns.get(layer) ?? [];
    const colHeight = col.length * NODE_HEIGHT + Math.max(0, col.length - 1) * ROW_GAP;
    const offsetY = PAD_Y + Math.round((contentHeight - colHeight) / 2);
    const x = PAD_X + layer * (NODE_WIDTH + COL_GAP);

    col.forEach((task, row) => {
      const y = offsetY + row * (NODE_HEIGHT + ROW_GAP);
      const node: DagNodeLayout = {
        id: task.id,
        task,
        layer,
        row,
        x,
        y,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        upstreamIds: inMap.get(task.id) ?? [],
        downstreamIds: outMap.get(task.id) ?? [],
      };
      layouts.push(node);
      layoutById.set(task.id, node);
    });
  }

  const edgeLayouts: DagEdgeLayout[] = [];
  for (const e of combinedEdges) {
    const src = layoutById.get(e.fromTaskId);
    const dst = layoutById.get(e.toTaskId);
    if (!src || !dst) continue;
    const x1 = src.x + src.width;
    const y1 = src.y + src.height / 2;
    const x2 = dst.x;
    const y2 = dst.y + dst.height / 2;
    const span = Math.max(1, dst.layer - src.layer);
    const dx = Math.max(32, (x2 - x1) * (span > 1 ? 0.36 : 0.48));
    // Add subtle vertical lift when an edge skips across intermediate layers with the same Y
    const lift = span > 1 && Math.abs(y2 - y1) < 12 ? -34 : 0;
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1 + lift}, ${x2 - dx} ${y2 + lift}, ${x2} ${y2}`;
    edgeLayouts.push({
      key: `${e.fromTaskId}->${e.toTaskId}`,
      fromTaskId: e.fromTaskId,
      toTaskId: e.toTaskId,
      kind: e.kind,
      path,
    });
  }

  return {
    nodes: layouts,
    edges: edgeLayouts,
    width: totalWidth,
    height: totalHeight,
    layerCount: maxLayer + 1,
  };
}

/**
 * Collect all transitive upstream & downstream node IDs and edge keys connected to `selectedId`.
 */
export function collectDagLineage(selectedId: string | null, edges: Pick<DagEdgeLayout, "key" | "fromTaskId" | "toTaskId">[]): DagLineage {
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  const edgeKeys = new Set<string>();
  if (!selectedId) return { upstream, downstream, edgeKeys };

  const inEdges = new Map<string, Pick<DagEdgeLayout, "key" | "fromTaskId" | "toTaskId">[]>();
  const outEdges = new Map<string, Pick<DagEdgeLayout, "key" | "fromTaskId" | "toTaskId">[]>();
  for (const e of edges) {
    (outEdges.get(e.fromTaskId) ?? (() => { const a: typeof edges = []; outEdges.set(e.fromTaskId, a); return a; })()).push(e);
    (inEdges.get(e.toTaskId) ?? (() => { const a: typeof edges = []; inEdges.set(e.toTaskId, a); return a; })()).push(e);
  }

  const upQueue = [selectedId];
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    for (const e of inEdges.get(cur) ?? []) {
      edgeKeys.add(e.key);
      if (!upstream.has(e.fromTaskId) && e.fromTaskId !== selectedId) {
        upstream.add(e.fromTaskId);
        upQueue.push(e.fromTaskId);
      }
    }
  }

  const downQueue = [selectedId];
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    for (const e of outEdges.get(cur) ?? []) {
      edgeKeys.add(e.key);
      if (!downstream.has(e.toTaskId) && e.toTaskId !== selectedId) {
        downstream.add(e.toTaskId);
        downQueue.push(e.toTaskId);
      }
    }
  }

  return { upstream, downstream, edgeKeys };
}
