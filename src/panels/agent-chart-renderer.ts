import { compile, type TopLevelSpec } from "vega-lite";
import { loader, parse, View } from "vega";
import { expressionInterpreter } from "vega-interpreter";
import { readChart } from "./agent-visual-source";

export interface VisualPalette { ink: string; muted: string; accent: string; canvas: string; font: string }

export async function renderChart(source: string, width: number, palette: VisualPalette) {
  const input = readChart(source);
  const spec: TopLevelSpec = {
    ...input, width: Math.max(120, width), height: width < 380 ? 210 : 244,
    autosize: { type: "fit", contains: "padding", resize: false }, padding: 8, background: "transparent",
  };
  const { spec: compiled } = compile(spec, { config: {
    locale: /^zh(?:-|$)/i.test(document.documentElement.lang) ? { time: {
      dateTime: "%x %A %X", date: "%Y年%-m月%-d日", time: "%H:%M:%S", periods: ["上午", "下午"],
      days: ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"],
      shortDays: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
      months: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
      shortMonths: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
    } } : undefined,
    font: palette.font, view: { stroke: null },
    axis: { gridColor: palette.muted, gridOpacity: 0.20, domainColor: palette.muted, tickColor: palette.muted,
      labelColor: palette.muted, titleColor: palette.ink, labelFontSize: 11, titleFontSize: 11, titlePadding: 8 },
    axisX: { labelAngle: 0, labelOverlap: "greedy" },
    title: { color: palette.ink, anchor: "start", offset: 12, fontSize: 14 },
    legend: { labelColor: palette.muted, titleColor: palette.ink, orient: "bottom", labelLimit: 170 },
    mark: { color: palette.accent },
  } });
  const offline = loader();
  offline.load = offline.sanitize = async () => { throw new Error("图表仅使用内联数据。"); };
  const view = new View(parse(compiled, undefined, { ast: true }), {
    renderer: "none", loader: offline, expr: expressionInterpreter,
  });
  try {
    return { svg: await view.toSVG(), label: typeof input.title === "string" ? input.title : input.description || "统计图表" };
  } finally {
    view.finalize();
  }
}
