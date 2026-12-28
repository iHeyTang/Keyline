import type { TopLevelSpec } from "vega-lite";
import { tr } from "../shared/i18n.ts";

export type AgentVisualKind = "vega-lite" | "mermaid";
export const visualSourceLimit = { "vega-lite": 192 * 1024, mermaid: 16_384 } as const;
export const chartHeightBounds = { min: 120, max: 1200 } as const;
export interface AgentVisualSpec { kind: AgentVisualKind; source: string }

export class VisualFormatError extends Error {}

export function normalizeChartHeight(height?: number): number | undefined {
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return undefined;
  return Math.round(Math.max(chartHeightBounds.min, Math.min(chartHeightBounds.max, height)));
}

export function resolveChartHeight(width: number, requestedHeight?: number): number {
  return normalizeChartHeight(requestedHeight) ?? (width < 380 ? 210 : 244);
}

export function visualKind(language: string): AgentVisualKind | undefined {
  if (language === "vega-lite" || language === "vegalite") return "vega-lite";
  if (language === "mermaid") return "mermaid";
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function scalar(value: unknown) {
  return value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
}

function fields(value: unknown, allowed: string[]) {
  if (!record(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new VisualFormatError(tr("图表用了当前预览不支持的字段。", "This chart uses fields not supported by the preview."));
  }
  return value;
}

const marks = ["bar", "line", "area", "point", "circle", "tick", "rule", "text", "arc"];
const markKeys = ["type", "point", "line", "filled", "opacity", "interpolate", "innerRadius", "cornerRadius", "strokeWidth",
  "size", "color", "tooltip", "orient", "clip", "strokeDash"];
const channels = ["x", "x2", "y", "y2", "xOffset", "yOffset", "color", "theta", "theta2", "radius", "size", "shape", "opacity",
  "detail", "order", "text", "tooltip", "strokeDash"];
const axisKeys = ["title", "format", "labelAngle", "labelLimit", "labelOverlap", "tickCount", "grid", "ticks", "labels", "domain", "orient"];
const scaleKeys = ["type", "domain", "range", "scheme", "zero", "nice", "reverse", "clamp", "padding", "domainMin", "domainMax"];
const legendKeys = ["title", "format", "orient", "direction", "columns", "labelLimit", "symbolType"];
const maxChartLayers = 4;
const maxChartRows = 5_000;

function checkOption(key: string, value: unknown) {
  if (Array.isArray(value)) {
    if (value.length > 100 || !value.every(scalar)) throw new VisualFormatError(tr("图表选项过大或格式不正确。", "Chart options are too large or invalid."));
    for (const item of value) checkOption("", item);
  } else if (!scalar(value) || (typeof value === "string" && (value.length > 512 || /url\s*\(/i.test(value)))) {
    throw new VisualFormatError(tr("图表选项格式不正确。", "Invalid chart option format."));
  }
  if (["tickCount", "columns", "labelLimit"].includes(key) &&
      (typeof value !== "number" || value < 0 || value > 128)) throw new VisualFormatError(tr("轴或图例过密。", "Axis or legend is too dense."));
  if (key === "format" && typeof value === "string" && /\d{4,}/.test(value)) throw new VisualFormatError(tr("数字格式过长。", "Number format is too long."));
}

function checkEncoding(input: unknown) {
  const definition = fields(input, ["field", "type", "title", "aggregate", "bin", "timeUnit", "stack", "sort", "format", "value",
    "axis", "scale", "legend"]);
  if (!("field" in definition) && !("value" in definition) && definition.aggregate !== "count") {
    throw new VisualFormatError(tr("图表缺少绘制所需的数据字段。", "Chart is missing required data fields for rendering."));
  }
  for (const [key, value] of Object.entries(definition)) {
    const options = key === "axis" ? axisKeys : key === "scale" ? scaleKeys : key === "legend" ? legendKeys : null;
    if (options && value !== null && value !== false) {
      for (const [option, entry] of Object.entries(fields(value, options))) checkOption(option, entry);
    } else {
      checkOption(key, value);
    }
  }
}

function checkInlineData(rawData: unknown): Record<string, unknown>[] {
  const data = fields(rawData, ["values"]);
  if (!Array.isArray(data.values) || !data.values.length || data.values.length > maxChartRows ||
      !data.values.every((row) => record(row) && Object.keys(row).length <= 64 && Object.values(row).every(scalar))) {
    throw new VisualFormatError(tr("图表需要 1 至 5,000 行内联数据。", "Charts require 1 to 5,000 inline data rows."));
  }
  return data.values as Record<string, unknown>[];
}

function checkMarkSpec(rawMark: unknown): Record<string, unknown> {
  const mark = typeof rawMark === "string" ? { type: rawMark } : fields(rawMark, markKeys);
  if (typeof mark.type !== "string" || !marks.includes(mark.type)) {
    throw new VisualFormatError(tr("这种图表类型暂时无法预览。", "This chart type is not supported for preview yet."));
  }
  for (const [key, item] of Object.entries(mark)) checkOption(key, item);
  return mark;
}

function checkEncodingMap(rawEncoding: unknown, allowEmpty = false): Record<string, unknown> {
  const encoding = fields(rawEncoding, channels);
  if (!allowEmpty && !Object.keys(encoding).length) {
    throw new VisualFormatError(tr("图表缺少数据与图形的对应关系。", "Chart is missing data-to-visual encoding mappings."));
  }
  for (const [key, item] of Object.entries(encoding)) {
    if (Array.isArray(item) && ["tooltip", "detail", "order"].includes(key)) {
      if (item.length > 24) throw new VisualFormatError(tr("编码字段过多。", "Too many encoding fields."));
      item.forEach(checkEncoding);
    } else checkEncoding(item);
  }
  return encoding;
}

function checkResolveSpec(rawResolve: unknown): { scale?: Record<string, "independent" | "shared"> } {
  const resolve = fields(rawResolve, ["scale"]);
  if (!resolve.scale) return {};
  const scale = fields(resolve.scale, ["x", "y", "color"]);
  const out: Record<string, "independent" | "shared"> = {};
  for (const [key, val] of Object.entries(scale)) {
    if (val !== "independent" && val !== "shared") {
      throw new VisualFormatError(tr("图表坐标轴融合配置无效。", "Invalid chart scale resolution."));
    }
    out[key] = val;
  }
  return { scale: out };
}

export function readChart(source: string): TopLevelSpec {
  if (source.length > visualSourceLimit["vega-lite"]) throw new VisualFormatError(tr("图表数据太大，请减少数据点。", "Chart data is too large. Please reduce the number of data points."));
  const value = JSON.parse(source, (key, item) => {
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new VisualFormatError(tr("图表字段无效。", "Invalid chart field."));
    return item;
  });
  const spec = fields(value, ["$schema", "description", "title", "data", "width", "height", "mark", "encoding", "layer", "resolve"]);
  const title = typeof spec.title === "string" ? spec.title : undefined;
  const description = typeof spec.description === "string" ? spec.description : undefined;

  if (spec.layer !== undefined) {
    if (spec.mark !== undefined) {
      throw new VisualFormatError(tr("多图层图表不能同时定义顶层 mark。", "Layered charts cannot also define a top-level mark."));
    }
    if (!Array.isArray(spec.layer) || spec.layer.length < 1 || spec.layer.length > maxChartLayers) {
      throw new VisualFormatError(tr("多图层图表支持 1 至 4 个图层。", "Layered charts support 1 to 4 layers."));
    }
    const topDataValues = spec.data !== undefined ? checkInlineData(spec.data) : undefined;
    const sharedEncoding = spec.encoding !== undefined ? checkEncodingMap(spec.encoding, true) : undefined;
    const resolve = spec.resolve !== undefined ? checkResolveSpec(spec.resolve) : undefined;
    let totalRows = topDataValues?.length ?? 0;
    const validatedLayers: Record<string, unknown>[] = [];
    for (const rawLayer of spec.layer) {
      const layerObj = fields(rawLayer, ["data", "mark", "encoding"]);
      const layerDataValues = layerObj.data !== undefined ? checkInlineData(layerObj.data) : undefined;
      if (!layerDataValues && !topDataValues) {
        throw new VisualFormatError(tr("图表需要 1 至 5,000 行内联数据。", "Charts require 1 to 5,000 inline data rows."));
      }
      if (layerDataValues) {
        totalRows += layerDataValues.length;
        if (totalRows > maxChartRows) {
          throw new VisualFormatError(tr("图表需要 1 至 5,000 行内联数据。", "Charts require 1 to 5,000 inline data rows."));
        }
      }
      const mark = checkMarkSpec(layerObj.mark);
      const encoding = layerObj.encoding !== undefined ? checkEncodingMap(layerObj.encoding, Boolean(sharedEncoding && Object.keys(sharedEncoding).length)) : undefined;
      if ((!encoding || !Object.keys(encoding).length) && (!sharedEncoding || !Object.keys(sharedEncoding).length)) {
        throw new VisualFormatError(tr("图表缺少数据与图形的对应关系。", "Chart is missing data-to-visual encoding mappings."));
      }
      validatedLayers.push({
        ...(layerDataValues ? { data: { values: layerDataValues } } : {}),
        mark,
        ...(encoding ? { encoding } : {}),
      });
    }
    return {
      ...(topDataValues ? { data: { values: topDataValues } } : {}),
      ...(sharedEncoding ? { encoding: sharedEncoding } : {}),
      layer: validatedLayers,
      ...(resolve ? { resolve } : {}),
      title,
      description,
    } as unknown as TopLevelSpec;
  }

  const dataValues = checkInlineData(spec.data);
  const mark = checkMarkSpec(spec.mark);
  const encoding = checkEncodingMap(spec.encoding);
  return { data: { values: dataValues }, mark, encoding, title, description } as unknown as TopLevelSpec;
}

export function readDiagram(source: string) {
  if (source.length > visualSourceLimit.mermaid || source.split(/[\n;]/).length > 220) throw new VisualFormatError(tr("图解太大，请拆成几张图。", "Diagram is too large. Please split it into smaller diagrams."));
  const body = source.trim();
  const lines = body.split("\n").filter((line) => !/^\s*%%(?!\{)/.test(line)).join("\n").trim();
  if (!/^(?:flowchart\b|graph\b|sequenceDiagram\b)/.test(lines)) throw new VisualFormatError(tr("目前支持流程图和时序图。", "Only flowcharts and sequence diagrams are currently supported."));
  // Only static diagrams: configuration, style rules, navigation and embedded resources
  // are outside the Agent's diagram format. Never attach Mermaid's interaction callbacks.
  if (/%%\s*\{|^\s*---\s*$/m.test(body) ||
      /(?:^|[;\n])\s*(?:click|link|links|linkStyle|style|classDef|class)\s/im.test(body) ||
      /<\s*\/?\s*[a-z!][^>]*>|@\{|url\s*\(|@import|\$\$/i.test(body)) {
    throw new VisualFormatError(tr("图解只能包含文字、节点和连线。", "Diagrams may only contain text, nodes, and edges."));
  }
  return body;
}
