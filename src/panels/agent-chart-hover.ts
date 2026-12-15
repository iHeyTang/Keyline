import type { SceneGroup, View } from "vega";

export type ChartTooltip = (event: MouseEvent | null, value: unknown) => void;

interface PathPoint {
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  orient?: string;
  defined?: boolean;
  tooltip?: unknown;
  fill?: unknown;
  stroke?: unknown;
}

function observations(group: SceneGroup): PathPoint[] {
  return group.items.flatMap(mark => {
    if (mark.role === "scope") return mark.items.flatMap(observations);
    // Vega-Lite compiles variable-width lines to trail marks.
    if (mark.role !== "mark" || !["line", "trail", "area"].includes(mark.marktype)) return [];
    return (mark.items as PathPoint[]).filter(point => point.defined !== false && point.tooltip != null
      && Number.isFinite(point.x) && Number.isFinite(point.y));
  });
}

function nearest(points: PathPoint[], x: number, y: number) {
  let result: PathPoint | undefined;
  let minAxis = Infinity;
  let minSeries = Infinity;
  for (const point of points) {
    const horizontal = point.orient === "horizontal";
    const axisDistance = Math.abs(horizontal ? point.y - y : point.x - x);
    if (axisDistance > minAxis) continue;
    const cursor = horizontal ? x : y;
    const start = horizontal ? point.x : point.y;
    const end = (horizontal ? point.x2 : point.y2) ?? start;
    // At a shared month, select the nearest line or the area band under the pointer.
    const seriesDistance = Math.max(Math.min(start, end) - cursor, cursor - Math.max(start, end), 0);
    if (axisDistance < minAxis || seriesDistance < minSeries) {
      result = point;
      minAxis = axisDistance;
      minSeries = seriesDistance;
    }
  }
  return result;
}

export function attachPathHover(view: View, container: HTMLElement, padding: number, show: ChartTooltip) {
  const canvas = container.querySelector("canvas")!;
  // Use the rendered marks so aggregation, stacking, formatting and missing values
  // follow the same Vega dataflow that drew the chart.
  const width = view.width();
  const height = view.height();
  const points = (view.data("root") as SceneGroup[]).flatMap(observations).filter(point => {
    const x2 = point.x2 ?? point.x;
    const y2 = point.y2 ?? point.y;
    return Math.min(point.x, x2) <= width + 1 && Math.max(point.x, x2) >= -1
      && Math.min(point.y, y2) <= height + 1 && Math.max(point.y, y2) >= -1;
  });
  const [originX, originY] = view.origin().map(value => value + padding);
  const previousPosition = container.style.position;
  let forcedRelative = false;
  if (typeof getComputedStyle === "function" && getComputedStyle(container).position === "static") {
    container.style.position = "relative";
    forcedRelative = true;
  }
  const marker = document.createElement("span");
  marker.className = "agent-chart-hover-point";
  marker.setAttribute("aria-hidden", "true");
  marker.hidden = true;
  container.append(marker);
  let active = false;
  const leave = () => {
    if (!active && marker.hidden) return;
    active = false;
    marker.hidden = true;
    show(null, null);
  };
  const move = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return leave();
    const x = (event.clientX - rect.left) * canvas.offsetWidth / rect.width - originX;
    const y = (event.clientY - rect.top) * canvas.offsetHeight / rect.height - originY;
    if (x < -1 || x > width + 1 || y < -1 || y > height + 1) return leave();
    const point = nearest(points, x, y);
    if (!point) return leave();
    active = true;
    marker.hidden = false;
    marker.style.left = (Math.max(0, Math.min(width, point.x)) + originX) + "px";
    marker.style.top = (Math.max(0, Math.min(height, point.y)) + originY) + "px";
    const color = point.stroke || point.fill;
    marker.style.backgroundColor = typeof color === "string" ? color : "";
    show(event, point.tooltip);
  };
  const win = canvas.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerleave", leave);
  canvas.addEventListener("pointercancel", leave);
  win?.addEventListener("scroll", leave, true);
  win?.addEventListener("blur", leave);
  return () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerleave", leave);
    canvas.removeEventListener("pointercancel", leave);
    win?.removeEventListener("scroll", leave, true);
    win?.removeEventListener("blur", leave);
    marker.remove();
    if (forcedRelative) container.style.position = previousPosition;
  };
}
