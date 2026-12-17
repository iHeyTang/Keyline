export type UsageChartMetric = "tokens" | "runs";
export type UsageRangeDays = 1 | 7 | 30 | 90;

export const DEFAULT_USAGE_RANGE_DAYS: UsageRangeDays = 1;

export interface UsageTrendPoint {
  key: string;
  tooltipLabel: string;
  axisLabel: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface UsageTrendTooltipRow {
  label: string;
  value: string;
  emphasized?: boolean;
}

export interface UsageTrendTooltipModel {
  title: string;
  emptyLabel?: string;
  rows: UsageTrendTooltipRow[];
  ariaLabel: string;
}

export interface TooltipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ComputeTooltipPositionInput {
  anchor: TooltipRect;
  tooltipWidth: number;
  tooltipHeight: number;
  bounds: { left: number; top: number; right: number; bottom: number };
  horizontalBounds?: { left: number; right: number };
  gap?: number;
  inset?: number;
  preferredSide?: "up" | "down";
}

export interface ComputedTooltipPosition {
  x: number;
  y: number;
  side: "up" | "down";
}

export function formatUsageTokens(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatUsageCost(usd: number): string {
  if (!usd || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export function formatUsageShortDate(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length === 3) return `${parts[1]}/${parts[2]}`;
  return isoDate;
}

export function formatUsageHourlyWindow(hourKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/.exec(hourKey.trim());
  if (!match) return hourKey;
  const [, , month, day, hourStr, minuteStr] = match;
  const hour = Number(hourStr);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return hourKey;
  const nextHour = String(hour + 1).padStart(2, "0");
  return `${month}/${day} ${hourStr}:${minuteStr}–${nextHour}:${minuteStr}`;
}

export function buildUsageTrendTooltip(
  point: UsageTrendPoint,
  isHourly: boolean,
  metric: UsageChartMetric,
): UsageTrendTooltipModel {
  const title = isHourly ? formatUsageHourlyWindow(point.tooltipLabel) : point.tooltipLabel;
  const totalTokens = point.inputTokens + point.outputTokens;
  const hasActivity = totalTokens > 0 || point.runs > 0;

  if (!hasActivity) {
    return {
      title,
      emptyLabel: "无调用记录",
      rows: [],
      ariaLabel: `${title}：无调用记录`,
    };
  }

  const rows: UsageTrendTooltipRow[] = [
    {
      label: "Token",
      value: formatUsageTokens(totalTokens),
      emphasized: metric === "tokens",
    },
    {
      label: "输入 / 输出",
      value: `入 ${formatUsageTokens(point.inputTokens)} · 出 ${formatUsageTokens(point.outputTokens)}`,
    },
    {
      label: "调用次数",
      value: `${point.runs} 次`,
      emphasized: metric === "runs",
    },
  ];

  if (point.estimatedCostUsd > 0) {
    rows.push({
      label: "API 费用",
      value: formatUsageCost(point.estimatedCostUsd),
    });
  }

  const costPart = point.estimatedCostUsd > 0 ? `，API 费用 ${formatUsageCost(point.estimatedCostUsd)}` : "";
  return {
    title,
    rows,
    ariaLabel: `${title}：${formatUsageTokens(totalTokens)} tokens（入 ${formatUsageTokens(point.inputTokens)} · 出 ${formatUsageTokens(point.outputTokens)}），${point.runs} 次调用${costPart}`,
  };
}

export function computeUsageTooltipPosition({
  anchor,
  tooltipWidth,
  tooltipHeight,
  bounds,
  horizontalBounds,
  gap = 8,
  inset = 8,
  preferredSide = "up",
}: ComputeTooltipPositionInput): ComputedTooltipPosition {
  const viewportMinX = bounds.left + inset;
  const viewportMaxX = Math.max(viewportMinX, bounds.right - inset - tooltipWidth);

  let minX = viewportMinX;
  let maxX = viewportMaxX;
  if (horizontalBounds) {
    const preferredMinX = Math.max(viewportMinX, horizontalBounds.left);
    const preferredRight = Math.min(bounds.right - inset, horizontalBounds.right);
    if (preferredRight - preferredMinX >= tooltipWidth) {
      minX = preferredMinX;
      maxX = preferredRight - tooltipWidth;
    }
  }

  const centeredX = anchor.left + (anchor.width - tooltipWidth) / 2;
  const x = Math.max(minX, Math.min(centeredX, maxX));

  const fitsAbove = anchor.top - gap - tooltipHeight >= bounds.top + inset;
  const fitsBelow = anchor.bottom + gap + tooltipHeight <= bounds.bottom - inset;
  const side: "up" | "down" = preferredSide === "up"
    ? (fitsAbove || !fitsBelow ? "up" : "down")
    : (fitsBelow || !fitsAbove ? "down" : "up");

  const rawY = side === "up" ? anchor.top - gap - tooltipHeight : anchor.bottom + gap;
  const minY = bounds.top + inset;
  const maxY = Math.max(minY, bounds.bottom - inset - tooltipHeight);
  const y = Math.max(minY, Math.min(rawY, maxY));

  return { x, y, side };
}
