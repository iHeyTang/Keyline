/// <reference lib="webworker" />

import { UndirectedGraph } from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";

const worker = self as unknown as DedicatedWorkerGlobalScope;
type LayoutGraph = UndirectedGraph<{ x: number; y: number }>;

function arrange(graph: LayoutGraph) {
  if (graph.order < 2) return;
  // Keep layout work off the UI thread and use the Barnes–Hut approximation on larger maps.
  forceAtlas2.assign(graph, {
    iterations: graph.order > 8_000 ? 45 : graph.order > 1_500 ? 75 : 110,
    settings: { ...forceAtlas2.inferSettings(graph.order), barnesHutOptimize: graph.order >= 400 },
  });
}

function componentLayout(graph: LayoutGraph) {
  const remaining = new Set(graph.nodes());
  const groups: string[][] = [];
  for (const root of remaining) {
    const nodes = [root];
    remaining.delete(root);
    for (let index = 0; index < nodes.length; index++) {
      graph.forEachNeighbor(nodes[index], (neighbor) => {
        if (remaining.delete(neighbor)) nodes.push(neighbor);
      });
    }
    groups.push(nodes);
  }
  if (groups.length === 1) {
    arrange(graph);
    return;
  }

  // Independent components can be laid out on their own, then packed without overlap.
  groups.sort((a, b) => b.length - a.length);
  const radiusOf = (size: number) => 8.5 * Math.sqrt(size) + 7;
  let ringRadius = 0;
  let outerRadius = 0;
  let slots = 1;
  let slot = 0;
  let ring = 0;
  for (const [index, ids] of groups.entries()) {
    const radius = radiusOf(ids.length);
    if (index === 0) outerRadius = radius;
    if (slot === slots) {
      ringRadius = outerRadius + radius;
      outerRadius += radius * 2;
      slots = Math.min(groups.length - index, Math.floor(Math.PI / Math.asin(radius / ringRadius)));
      ring++;
      slot = 0;
    }
    const angle = (2 * Math.PI * slot++) / slots + ring * Math.PI * (3 - Math.sqrt(5));
    const centerX = ringRadius * Math.cos(angle);
    const centerY = ringRadius * Math.sin(angle);
    if (ids.length === 1) {
      graph.mergeNodeAttributes(ids[0], { x: centerX, y: centerY });
      continue;
    }

    const component: LayoutGraph = new UndirectedGraph();
    for (const id of ids) component.addNode(id, graph.getNodeAttributes(id));
    for (const id of ids) graph.forEachNeighbor(id, (neighbor) => {
      if (id < neighbor) component.addUndirectedEdge(id, neighbor);
    });
    arrange(component);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    component.forEachNode((_id, { x, y }) => {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    });
    const originX = (minX + maxX) / 2;
    const originY = (minY + maxY) / 2;
    let extent = 1;
    component.forEachNode((_id, { x, y }) => { extent = Math.max(extent, Math.hypot(x - originX, y - originY)); });
    const scale = (radius - 6) / extent;
    component.forEachNode((id, { x, y }) => graph.mergeNodeAttributes(id, {
      x: centerX + (x - originX) * scale,
      y: centerY + (y - originY) * scale,
    }));
  }
}

worker.onmessage = ({ data }: MessageEvent<{ positions: Float32Array; links: Uint32Array }>) => {
  const { positions, links } = data;
  const order = positions.length / 2;
  const graph = new UndirectedGraph<{ x: number; y: number }>();
  for (let index = 0; index < order; index++) {
    graph.addNode(index, { x: positions[index * 2], y: positions[index * 2 + 1] });
  }
  for (let index = 0; index < links.length; index += 2) {
    graph.mergeUndirectedEdge(links[index], links[index + 1]);
  }

  componentLayout(graph);
  graph.forEachNode((id, { x, y }) => {
    const index = Number(id) * 2;
    if (Number.isFinite(x) && Number.isFinite(y)) {
      positions[index] = x;
      positions[index + 1] = y;
    }
  });
  worker.postMessage(positions, [positions.buffer]);
};
