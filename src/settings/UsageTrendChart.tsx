import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../shared/i18n";
import {
  buildUsageTrendTooltip,
  computeUsageTooltipPosition,
  formatUsageTokens,
  type UsageChartMetric,
  type UsageTrendPoint,
} from "./usage-trend-chart.ts";

export interface UsageTrendChartProps {
  chartPoints: UsageTrendPoint[];
  chartMetric: UsageChartMetric;
  isHourly: boolean;
  maxChartVal: number;
}

function isScrolledOutOfClipAncestor(element: HTMLElement, rect: DOMRect): boolean {
  const viewport = element.ownerDocument.defaultView;
  if (!viewport) return false;
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = viewport.getComputedStyle(parent);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const pr = parent.getBoundingClientRect();
    if (
      rect.bottom <= pr.top || rect.top >= pr.bottom
      || rect.right <= pr.left || rect.left >= pr.right
    ) {
      return true;
    }
  }
  return false;
}

export function UsageTrendChart({
  chartPoints,
  chartMetric,
  isHourly,
  maxChartVal,
}: UsageTrendChartProps) {
  const { tr, locale } = useI18n();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const colRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();

  const pointsSignature = `${isHourly ? "h" : "d"}:${chartPoints.map((p) => p.key).join(",")}`;
  useEffect(() => {
    setHoveredIndex(null);
    setFocusedIndex(null);
  }, [pointsSignature]);

  colRefs.current.length = chartPoints.length;

  const rawActiveIndex = hoveredIndex ?? focusedIndex;
  const activeIndex = rawActiveIndex !== null && rawActiveIndex >= 0 && rawActiveIndex < chartPoints.length
    ? rawActiveIndex
    : null;
  const activePoint = activeIndex !== null ? chartPoints[activeIndex]! : null;
  const activeTooltip = activePoint ? buildUsageTrendTooltip(activePoint, isHourly, chartMetric) : null;
  const isOpen = activeTooltip !== null;

  const updateTooltipPosition = useCallback(() => {
    const tip = tooltipRef.current;
    const wrap = wrapRef.current;
    if (!tip || !wrap || activeIndex === null) return;
    const col = colRefs.current[activeIndex];
    if (!col || !col.isConnected) return;

    const colRect = col.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    if (colRect.width === 0 && colRect.height === 0) return;

    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    if (
      colRect.bottom <= 0 || colRect.top >= viewportHeight
      || colRect.right <= 0 || colRect.left >= viewportWidth
      || isScrolledOutOfClipAncestor(col, colRect)
    ) {
      setHoveredIndex(null);
      setFocusedIndex(null);
      return;
    }

    const tipRect = tip.getBoundingClientRect();
    const pos = computeUsageTooltipPosition({
      anchor: colRect,
      tooltipWidth: tipRect.width,
      tooltipHeight: tipRect.height,
      bounds: { left: 0, top: 0, right: viewportWidth, bottom: viewportHeight },
      horizontalBounds: { left: wrapRect.left, right: wrapRect.right },
      gap: 8,
      inset: 8,
      preferredSide: "up",
    });

    const usesTopLayer = tip.hasAttribute("popover");
    const x = usesTopLayer ? pos.x : pos.x - wrapRect.left;
    const y = usesTopLayer ? pos.y : pos.y - wrapRect.top;
    tip.style.setProperty("--keyline-tooltip-x", `${Math.round(x)}px`);
    tip.style.setProperty("--keyline-tooltip-y", `${Math.round(y)}px`);
    tip.dataset.tooltipSide = pos.side;
  }, [activeIndex]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const tip = tooltipRef.current;
    if (!tip) return;

    const supportsPopover = typeof tip.showPopover === "function" && typeof tip.hidePopover === "function";
    if (supportsPopover) {
      if (!tip.hasAttribute("popover")) {
        tip.setAttribute("popover", "manual");
      }
      try {
        if (!tip.matches(":popover-open")) {
          tip.showPopover();
        }
      } catch {
        tip.removeAttribute("popover");
      }
    }

    return () => {
      if (supportsPopover) {
        try {
          if (tip.matches(":popover-open")) {
            tip.hidePopover();
          }
        } catch {
          // Ignore if already detached or closed.
        }
      }
    };
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updateTooltipPosition();

    const dismiss = () => {
      setHoveredIndex(null);
      setFocusedIndex(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    window.addEventListener("scroll", updateTooltipPosition, { capture: true, passive: true });
    window.addEventListener("resize", updateTooltipPosition, { passive: true });
    window.addEventListener("blur", dismiss);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", updateTooltipPosition, { capture: true });
      window.removeEventListener("resize", updateTooltipPosition);
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen, updateTooltipPosition, chartPoints, chartMetric, isHourly, locale]);

  if (chartPoints.length === 0) return null;

  return (
    <div
      ref={wrapRef}
      className="usage-chart-wrap"
      data-tooltip-visible={activeTooltip ? "" : undefined}
    >
      <div
        className={`usage-chart-bars${activeIndex !== null ? " has-active" : ""}`}
        role="group"
        aria-label={isHourly ? tr("每小时用量趋势", "Hourly usage trend") : tr("每日用量趋势", "Daily usage trend")}
        onPointerLeave={() => setHoveredIndex(null)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setFocusedIndex(null);
          }
        }}
      >
        {chartPoints.map((pt, index) => {
          const ptTokens = pt.inputTokens + pt.outputTokens;
          const value = chartMetric === "tokens" ? ptTokens : pt.runs;
          const isEmpty = value <= 0;
          const pct = isEmpty ? 0 : Math.max(6, Math.round((value / maxChartVal) * 100));
          const isActive = activeIndex === index;
          const labelModel = buildUsageTrendTooltip(pt, isHourly, chartMetric);
          return (
            <button
              key={pt.key}
              ref={(el) => {
                colRefs.current[index] = el;
              }}
              type="button"
              className={`usage-chart-col${isActive ? " is-active" : ""}${isEmpty ? " is-empty-col" : ""}`}
              aria-label={labelModel.ariaLabel}
              aria-describedby={isActive ? tooltipId : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType === "touch") return;
                setHoveredIndex(index);
              }}
              onPointerMove={(event) => {
                if (event.pointerType === "touch") return;
                if (hoveredIndex !== index) setHoveredIndex(index);
              }}
              onFocus={(event) => {
                try {
                  if (event.currentTarget.matches(":focus-visible")) {
                    setFocusedIndex(index);
                  }
                } catch {
                  setFocusedIndex(index);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" && index > 0) {
                  event.preventDefault();
                  colRefs.current[index - 1]?.focus();
                } else if (event.key === "ArrowRight" && index < chartPoints.length - 1) {
                  event.preventDefault();
                  colRefs.current[index + 1]?.focus();
                } else if (event.key === "Escape") {
                  setHoveredIndex(null);
                  setFocusedIndex(null);
                  event.currentTarget.blur();
                }
              }}
            >
              <span
                className={`usage-chart-bar${isEmpty ? " is-empty" : ""}`}
                style={isEmpty ? undefined : { height: `${pct}%` }}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>

      {activeTooltip && (
        <div
          ref={tooltipRef}
          id={tooltipId}
          className="keyline-tooltip usage-chart-tooltip"
          role="tooltip"
        >
          <div className="usage-chart-tooltip-title">{activeTooltip.title}</div>
          {activeTooltip.emptyLabel ? (
            <div className="usage-chart-tooltip-empty">{activeTooltip.emptyLabel}</div>
          ) : (
            <dl className="usage-chart-tooltip-list">
              {activeTooltip.rows.map((row) => (
                <div
                  key={row.label}
                  className={`usage-chart-tooltip-row${row.emphasized ? " is-emphasized" : ""}`}
                >
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}

      <div className="usage-chart-axis">
        <span>{chartPoints[0]!.axisLabel}</span>
        <span>
          {chartMetric === "tokens"
            ? tr("峰值 {value} tokens", "Peak {value} tokens", { value: formatUsageTokens(maxChartVal) })
            : tr("峰值 {count} 次", "Peak {count} runs", { count: maxChartVal })}
        </span>
        <span>{isHourly ? tr("现在", "Now") : chartPoints[chartPoints.length - 1]!.axisLabel}</span>
      </div>
    </div>
  );
}
