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
    if (mark.role !== "mark" || (mark.marktype !== "line" && mark.marktype !== "area")) return [];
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
  const points = (view.data("root") as SceneGroup[]).flatMap(observations);
  const [originX, originY] = view.origin().map(value => value + padding);
  const marker = document.createElement("span");
  marker.className = "agent-chart-hover-point";
  marker.setAttribute("aria-hidden", "true");
  marker.hidden = true;
  container.append(marker);
  const leave = () => {
    marker.hidden = true;
    show(null, null);
  };
  const move = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) * canvas.offsetWidth / rect.width - originX;
    const y = (event.clientY - rect.top) * canvas.offsetHeight / rect.height - originY;
    if (x < 0 || x > view.width() || y < 0 || y > view.height()) return leave();
    const point = nearest(points, x, y);
    if (!point) return leave();
    marker.hidden = false;
    marker.style.left = (point.x + originX) + "px";
    marker.style.top = (point.y + originY) + "px";
    const color = point.stroke || point.fill;
    marker.style.backgroundColor = typeof color === "string" ? color : "";
    show(event, point.tooltip);
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerleave", leave);
  canvas.addEventListener("pointercancel", leave);
  return () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerleave", leave);
    canvas.removeEventListener("pointercancel", leave);
    marker.remove();
  };
}
