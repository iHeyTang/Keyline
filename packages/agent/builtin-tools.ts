import type { BuiltinToolSyncItem } from "./protocol.ts";
import { transformJson, type JsonOperation } from "./json-tools.ts";
import { convertUnitBatch, evaluateSafeMathExpression, parseColorString } from "./local-utilities.ts";
import { encodeQrSvg } from "./qr-encode.ts";
import { computeTextDiff } from "./text-diff.ts";

export interface BuiltinA2UIToolDefinition {
  id: string;
  slug: string;
  title: string;
  description: string;
  keywords: string[];
  icon: "clipboard" | "json" | "qr" | "diff" | "color" | "calc" | "image" | "files";
  defaultWindowSize: { width: number; height: number };
  permissions: string[];
  inputSchema: Record<string, unknown>;
}

export const BUILTIN_A2UI_TOOLS: readonly BuiltinA2UIToolDefinition[] = [
  {
    id: "keyline.clipboard-history",
    slug: "clipboard-history",
    title: "剪贴板历史",
    description: "浏览、搜索、预览并一键回填本机复制过的文本与图片记录（0 Token）。",
    keywords: ["剪贴板", "剪切板", "复制历史", "clipboard", "paste", "history"],
    icon: "clipboard",
    defaultWindowSize: { width: 880, height: 600 },
    permissions: ["clipboard:read", "clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", title: "搜索关键词", description: "按文本内容筛选历史记录" },
      },
    },
  },
  {
    id: "keyline.json-viewer",
    slug: "json-viewer",
    title: "JSON 工具",
    description: "本地格式化、压缩、展开嵌套 JSON 字符串、容错修复与树形检查（0 Token）。",
    keywords: ["json", "格式化", "美化", "压缩", "序列化", "树形", "format"],
    icon: "json",
    defaultWindowSize: { width: 960, height: 640 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", title: "JSON 文本", description: "需要格式化、压缩或展开的原始 JSON" },
        operation: {
          type: "string",
          title: "操作",
          enum: ["format", "minify", "expand"],
          default: "format",
          description: "format（美化）/ minify（压缩）/ expand（展开嵌套 JSON 字符串）",
        },
        autoRepair: {
          type: "boolean",
          title: "自动容错修复",
          default: false,
          description: "尝试自动修复注释、尾逗号、单引号或未加引号的键",
        },
      },
      required: ["text"],
    },
  },
  {
    id: "keyline.qr-code",
    slug: "qr-code",
    title: "二维码",
    description: "纯本地离线生成高清二维码（SVG/PNG），并支持拖入或粘贴图片识别二维码（0 Token）。",
    keywords: ["二维码", "生成二维码", "识别二维码", "扫码", "qr", "qrcode"],
    icon: "qr",
    defaultWindowSize: { width: 860, height: 580 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", title: "编码内容", description: "需要编码成二维码的网址或文字（最多 669 UTF-8 字节）" },
      },
      required: ["text"],
    },
  },
  {
    id: "keyline.diff",
    slug: "diff",
    title: "文本对比",
    description: "本地行级对比两段文本，支持并排差异、统一补丁与忽略空白（0 Token）。",
    keywords: ["diff", "对比", "差异", "文本对比", "比较", "compare"],
    icon: "diff",
    defaultWindowSize: { width: 980, height: 660 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        before: { type: "string", title: "原文本", description: "修改前的原始文本" },
        after: { type: "string", title: "新文本", description: "修改后的目标文本" },
        ignoreWhitespace: { type: "boolean", title: "忽略空白差异", default: false },
      },
      required: ["before", "after"],
    },
  },
  {
    id: "keyline.color-picker",
    slug: "color-picker",
    title: "屏幕取色与色板",
    description: "唤起系统原生屏幕取色器，即时换算 HEX / RGB / HSL、检测 WCAG 对比度并生成阶梯色板（0 Token）。",
    keywords: ["取色", "吸管", "颜色", "色板", "color", "picker", "hex", "rgb", "hsl", "wcag"],
    icon: "color",
    defaultWindowSize: { width: 820, height: 580 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        color: { type: "string", title: "颜色值", description: "HEX / RGB / HSL 色值，例如 #2563EB 或 rgb(37, 99, 235)" },
      },
    },
  },
  {
    id: "keyline.calc-converter",
    slug: "calc-converter",
    title: "计算与单位换算",
    description: "纯本地科学计算、长度/重量/温度/存储单位批量换算、时间戳与 Base64/URL 编解码（0 Token）。",
    keywords: ["计算器", "单位换算", "时间戳", "base64", "calc", "converter", "math", "unit", "timestamp"],
    icon: "calc",
    defaultWindowSize: { width: 840, height: 600 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string", title: "数学表达式", description: "例如 (1280 * 0.75) + sqrt(144)" },
        value: { type: "number", title: "换算数值" },
        unit: { type: "string", title: "源单位", description: "如 km / mi / kg / lb / gb / mb / c / f" },
      },
    },
  },
  {
    id: "keyline.image-compressor",
    slug: "image-compressor",
    title: "图片压缩与转换",
    description: "纯本地离线图片压缩、尺寸缩放与 PNG / JPEG / WebP 格式转换，实时对比压缩率（0 Token）。",
    keywords: ["图片压缩", "格式转换", "webp", "png", "jpeg", "image", "compress", "resize"],
    icon: "image",
    defaultWindowSize: { width: 920, height: 640 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["webp", "jpeg", "png"], default: "webp", title: "目标格式" },
        quality: { type: "number", default: 82, title: "压缩质量 (10-100)" },
      },
    },
  },
  {
    id: "keyline.quick-files",
    slug: "quick-files",
    title: "本地文件速查",
    description: "快速检索常用目录中的本地文件与文件夹，支持表格筛选、一键打开、定位与复制路径（0 Token）。",
    keywords: ["文件搜索", "本地文件", "速查", "finder", "files", "search", "locate"],
    icon: "files",
    defaultWindowSize: { width: 900, height: 600 },
    permissions: ["clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", title: "文件名关键词" },
      },
    },
  },
];

export const BUILTIN_TOOL_SYNC_ITEMS: BuiltinToolSyncItem[] = BUILTIN_A2UI_TOOLS.map((tool) => ({
  id: tool.id,
  title: tool.title,
  description: tool.description,
  hasCustomView: true,
  inputSchema: tool.inputSchema,
  permissions: [...tool.permissions],
  enabled: true,
}));

export function findBuiltinTool(idOrSlug: string): BuiltinA2UIToolDefinition | undefined {
  const key = idOrSlug.trim().toLowerCase();
  return BUILTIN_A2UI_TOOLS.find(
    (t) => t.id.toLowerCase() === key || t.slug.toLowerCase() === key,
  );
}

export interface HeadlessBuiltinRunResult {
  output: unknown;
  artifacts: { name: string; mimeType: string; text?: string; base64?: string }[];
  durationMs: number;
}

/**
 * Pure 0-Token headless execution for built-in tools (used by Agent MCP `keyline_run_tool`
 * and non-UI scheduled/automation pipelines).
 */
export function runBuiltinToolHeadless(
  idOrSlug: string,
  input: Record<string, unknown>,
): HeadlessBuiltinRunResult {
  const startedAt = Date.now();
  const def = findBuiltinTool(idOrSlug);
  if (!def) {
    throw new Error(`未找到内置工具：${idOrSlug}`);
  }

  if (def.id === "keyline.json-viewer") {
    const text = typeof input.text === "string" ? input.text : "";
    const operation: JsonOperation =
      input.operation === "minify" || input.operation === "expand" ? input.operation : "format";
    const autoRepair = Boolean(input.autoRepair);
    const res = transformJson(text, { operation, autoRepair });
    if (!res.ok) {
      throw new Error(
        res.error?.line
          ? `JSON 语法错误（第 ${res.error.line} 行第 ${res.error.column ?? 1} 列）：${res.error.message}`
          : `JSON 语法错误：${res.error?.message ?? "格式无效"}`,
      );
    }
    return {
      output: {
        formatted: res.formatted,
        repaired: Boolean(res.repaired),
        repairNotes: res.repairNotes ?? [],
        stats: res.stats ?? null,
      },
      artifacts: res.formatted
        ? [{ name: "formatted.json", mimeType: "application/json", text: res.formatted }]
        : [],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  if (def.id === "keyline.diff") {
    const before = typeof input.before === "string" ? input.before : "";
    const after = typeof input.after === "string" ? input.after : "";
    const ignoreWhitespace = Boolean(input.ignoreWhitespace);
    const res = computeTextDiff(before, after, { ignoreWhitespace });
    return {
      output: {
        stats: res.stats,
        unified: res.unified,
      },
      artifacts: res.unified
        ? [{ name: "changes.diff", mimeType: "text/plain", text: res.unified }]
        : [],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  if (def.id === "keyline.qr-code") {
    const text = typeof input.text === "string" ? input.text : "";
    if (!text.trim()) {
      throw new Error("请提供要编码为二维码的文本内容。");
    }
    const svg = encodeQrSvg(text);
    return {
      output: {
        text,
        byteLength: new TextEncoder().encode(text).length,
        format: "image/svg+xml",
      },
      artifacts: [{ name: "qrcode.svg", mimeType: "image/svg+xml", text: svg }],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  if (def.id === "keyline.clipboard-history") {
    return {
      output: {
        notice: "剪贴板历史为桌面交互面板工具，请在 Keyline 桌面界面打开查看。",
      },
      artifacts: [],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  if (def.id === "keyline.color-picker") {
    const raw = typeof input.color === "string" && input.color.trim() ? input.color.trim() : "#2563EB";
    const parsed = parseColorString(raw);
    if (!parsed) throw new Error(`无法识别的颜色格式：${raw}（支持 HEX / RGB / HSL）`);
    return {
      output: parsed,
      artifacts: [],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  if (def.id === "keyline.calc-converter") {
    const expr = typeof input.expression === "string" ? input.expression.trim() : "";
    if (expr) {
      const evaluated = evaluateSafeMathExpression(expr);
      if (!evaluated.ok) throw new Error(evaluated.error);
      return {
        output: { expression: expr, value: evaluated.value, formatted: evaluated.formatted },
        artifacts: [],
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    }
    const val = Number(input.value);
    const unit = typeof input.unit === "string" ? input.unit.trim() : "";
    if (Number.isFinite(val) && unit) {
      const converted = convertUnitBatch(val, unit);
      if (!converted) throw new Error(`不支持的单位：${unit}`);
      return {
        output: converted,
        artifacts: [],
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    }
    throw new Error("请提供 expression 数学表达式，或同时提供 value 与 unit 进行单位换算。");
  }

  if (def.id === "keyline.image-compressor" || def.id === "keyline.quick-files") {
    return {
      output: {
        notice: `「${def.title}」为桌面交互面板工具，请在 Keyline 桌面界面打开使用。`,
      },
      artifacts: [],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  throw new Error(`内置工具「${def.title}」暂不支持无界面运行。`);
}
