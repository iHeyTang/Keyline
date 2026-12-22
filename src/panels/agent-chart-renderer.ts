import { compile, type TopLevelSpec } from "vega-lite";
import { loader, parse, View } from "vega";
import { expressionInterpreter } from "vega-interpreter";
import { getIntlLocale, tr } from "../shared/i18n.ts";
import { prepareXAxis } from "./agent-chart-axis";
import { attachPathHover, type ChartTooltip } from "./agent-chart-hover";
import { readChart, resolveChartHeight } from "./agent-visual-source";

export interface VisualPalette { ink: string; muted: string; accent: string; canvas: string; font: string }

const chartPadding = 8;

export async function renderChart(
  source: string,
  width: number,
  palette: VisualPalette,
  container: HTMLElement,
  onTooltip: ChartTooltip,
  height?: number,
) {
  const { title, ...input } = readChart(source);
  const caption = typeof title === "string" ? title : undefined;
  const spec: TopLevelSpec = {
    ...input, width: Math.max(120, width), height: resolveChartHeight(width, height),
    autosize: { type: "fit", contains: "padding", resize: false }, padding: chartPadding, background: "transparent",
  };
  const { spec: compiled } = compile(spec, { config: {
    locale: /^zh(?:-|$)/i.test(getIntlLocale()) ? { time: {
      dateTime: "%x %A %X", date: "%Y年%-m月%-d日", time: "%H:%M:%S", periods: ["上午", "下午"],
      days: ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"],
      shortDays: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
      months: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
      shortMonths: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
    } } : undefined,
    font: palette.font, view: { stroke: null },
    axis: { gridColor: palette.muted, gridOpacity: 0.20, domainColor: palette.muted, tickColor: palette.muted,
      labelColor: palette.muted, titleColor: palette.ink, labelFontSize: 11, titleFontSize: 11, titlePadding: 8 },
    axisX: { labelAngle: 0 },
    legend: { labelColor: palette.muted, titleColor: palette.ink, orient: "bottom", labelLimit: 170 },
    mark: { color: palette.accent, tooltip: true },
  } });
  const fitXAxis = prepareXAxis(compiled);
  const offline = loader();
  offline.load = offline.sanitize = async () => { throw new Error(tr("图表仅使用内联数据。", "Charts only support inline data.")); };
  const extractMarkType = (mark: unknown) => (typeof mark === "string" ? mark : (mark && typeof mark === "object" && "type" in mark ? String((mark as { type?: unknown }).type ?? "") : ""));
  const markTypes = "layer" in input && Array.isArray(input.layer)
    ? input.layer.map((layer) => ("mark" in layer ? extractMarkType(layer.mark) : "")).filter(Boolean)
    : ("mark" in input ? [extractMarkType(input.mark)].filter(Boolean) : []);
  const continuous = markTypes.length > 0 && markTypes.every((m) => m === "line" || m === "area");
  const label = caption || input.description || tr("统计图表", "Chart");
  const view = new View(parse(compiled, undefined, { ast: true }), {
    renderer: "canvas", loader: offline, expr: expressionInterpreter,
    tooltip: (_handler, event, _item, value) => { if (!continuous) onTooltip(event, value); },
  });
  try {
    await view.initialize(container).description(label).runAsync();
    await fitXAxis?.(view);
    const detach = continuous ? attachPathHover(view, container, chartPadding, onTooltip) : undefined;
    return { caption, label, dispose() { detach?.(); view.finalize(); } };
  } catch (error) {
    view.finalize();
    throw error;
  }
}
