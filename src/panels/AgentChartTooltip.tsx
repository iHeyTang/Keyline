import { useLayoutEffect, useRef } from "react";

export interface ChartHover { x: number; y: number; value: unknown }

export function AgentChartTooltip({ hover, selectionLabel }: { hover: ChartHover; selectionLabel?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = ref.current;
    if (!tip?.parentElement) return;
    const bounds = tip.parentElement.getBoundingClientRect();
    const gap = 12;
    const place = (cursor: number, size: number, start: number, end: number) => {
      const after = cursor + gap;
      const preferred = after + size <= end ? after : cursor - gap - size;
      return Math.max(start, Math.min(preferred, end - size));
    };
    const left = place(hover.x, tip.offsetWidth, Math.max(0, bounds.left), Math.min(innerWidth, bounds.right));
    const top = place(hover.y, tip.offsetHeight, Math.max(0, bounds.top), Math.min(innerHeight, bounds.bottom));
    tip.style.left = `${left - bounds.left}px`;
    tip.style.top = `${top - bounds.top}px`;
  }, [hover]);

  const { value } = hover;
  return <div ref={ref} className="keyline-tooltip agent-chart-tooltip" role="tooltip" data-tool-context-selection={selectionLabel}>
    {value !== null && typeof value === "object"
      ? <dl>{Object.entries(value).map(([label, entry]) => <div key={label}>
          <dt>{label}</dt><dd>{String(entry ?? "—")}</dd>
        </div>)}</dl>
      : String(value ?? "")}
  </div>;
}
