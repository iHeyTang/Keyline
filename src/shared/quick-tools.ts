import type { QuickActionTransform } from "../../packages/agent/protocol.ts";
import type { JsonValue } from "../../packages/sdk/index.js";

export interface ClipboardPreview {
  sequence: number;
  kind: "text" | "image" | "empty";
  text?: string;
  imageBase64?: string;
  imageWidth?: number;
  imageHeight?: number;
}

export interface ClipboardQuickSuggestion {
  kind: "color" | "math" | "timestamp" | "json" | "url" | "image" | "foreign_text" | "text";
  badge: string;
  title: string;
  detail: string;
  swatch?: string;
  copyText?: string;
  copyLabel?: string;
  openExtensionId?: string;
  openExtensionLabel?: string;
  agentId?: string;
  agentLabel?: string;
  agentPrompt?: string;
  secondaryExtensionId?: string;
  secondaryExtensionLabel?: string;
}

export const TRANSFORM_LABELS: Record<QuickActionTransform, string> = {
  json_format: "格式化 JSON 并复制",
  json_minify: "压缩 JSON 并复制",
  strip_formatting: "去格式纯文本复制",
  url_decode: "URL 解码并复制",
  url_encode: "URL 编码并复制",
};

export const CURATED_DEFAULT_TOOL_IDS = [
  "keyline.clipboard-history",
  "keyline.translation",
  "keyline.snippets",
  "keyline.calculator",
  "keyline.json-viewer",
  "keyline.image-studio",
  "keyline.qr-code",
  "keyline.diff",
  "keyline.local-files",
];

export function formatExtensionStateForAgent(title: string, state: JsonValue | undefined): string {
  if (state === undefined || state === null) return `关于「${title}」：`;
  if (typeof state === "string") {
    const trimmed = state.trim();
    return trimmed ? `来自「${title}」的内容：\n\n${trimmed.slice(0, 12_000)}` : `关于「${title}」：`;
  }
  if (typeof state === "object" && !Array.isArray(state)) {
    const record = state as Record<string, JsonValue>;
    const left = typeof record.left === "string" ? record.left.trim() : "";
    const right = typeof record.right === "string" ? record.right.trim() : "";
    if (left || right) {
      return `来自「${title}」的对比内容：\n\n--- 左侧 ---\n${left.slice(0, 6_000)}\n\n--- 右侧 ---\n${right.slice(0, 6_000)}`;
    }
    for (const key of ["input", "text", "content", "json", "source", "query"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        return `来自「${title}」的内容：\n\n${value.trim().slice(0, 12_000)}`;
      }
    }
  }
  try {
    const serialized = JSON.stringify(state, null, 2);
    if (serialized && serialized !== "{}" && serialized !== "[]") {
      return `来自「${title}」的数据：\n\n\`\`\`json\n${serialized.slice(0, 12_000)}\n\`\`\``;
    }
  } catch { /* ignore */ }
  return `关于「${title}」：`;
}

export function clipboardPreviewImageFile(preview: ClipboardPreview | null | undefined): File | undefined {
  if (!preview || preview.kind !== "image" || !preview.imageBase64) return undefined;
  try {
    const raw = atob(preview.imageBase64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new File([bytes], `clipboard-${preview.sequence || Date.now()}.png`, { type: "image/png" });
  } catch {
    return undefined;
  }
}

function truncateLine(text: string, max = 56): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

// Safe recursive-descent arithmetic evaluator (no eval / Function).
export function evaluateSimpleMath(raw: string): string | null {
  const trimmed = raw.trim().replace(/[×xX]/g, "*").replace(/÷/g, "/").replace(/＝/g, "=").replace(/=$/, "").trim();
  if (!trimmed || trimmed.length > 120) return null;
  if (!/^[0-9+\-*/().%\s]+$/.test(trimmed)) return null;
  // Require at least one binary operator so plain numbers / phone numbers / years aren't treated as equations.
  if (!/[0-9)]\s*[+\-*/%]/.test(trimmed)) return null;
  let pos = 0;
  const skipWs = () => { while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++; };
  const parseExpr = (): number => {
    let left = parseTerm();
    while (true) {
      skipWs();
      const ch = trimmed[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm();
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parseFactor();
    while (true) {
      skipWs();
      const ch = trimmed[pos];
      if (ch === "*" || ch === "/" || ch === "%") {
        pos++;
        const right = parseFactor();
        if ((ch === "/" || ch === "%") && right === 0) return Number.NaN;
        left = ch === "*" ? left * right : ch === "/" ? left / right : left % right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseFactor = (): number => {
    skipWs();
    const ch = trimmed[pos];
    if (ch === "+" || ch === "-") {
      pos++;
      const val = parseFactor();
      return ch === "-" ? -val : val;
    }
    if (ch === "(") {
      pos++;
      const val = parseExpr();
      skipWs();
      if (trimmed[pos] !== ")") return Number.NaN;
      pos++;
      return val;
    }
    const start = pos;
    let sawDigit = false;
    let sawDot = false;
    while (pos < trimmed.length) {
      const c = trimmed[pos];
      if (c >= "0" && c <= "9") {
        sawDigit = true;
        pos++;
      } else if (c === "." && !sawDot) {
        sawDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (!sawDigit) return Number.NaN;
    return Number(trimmed.slice(start, pos));
  };
  const value = parseExpr();
  skipWs();
  if (pos !== trimmed.length || !Number.isFinite(value)) return null;
  const rounded = Math.abs(value - Math.round(value)) < 1e-10
    ? String(Math.round(value))
    : String(Number(value.toFixed(6)));
  return rounded;
}

export function formatUnixTimestamp(raw: string): { formatted: string; unit: "秒" | "毫秒" } | null {
  const trimmed = raw.trim();
  if (!/^\d{10}(\d{3})?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  const ms = trimmed.length === 10 ? num * 1000 : num;
  // Reasonable modern range: 2000-01-01 to 2100-01-01
  if (ms < 946_684_800_000 || ms > 4_102_444_800_000) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const formatted = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return { formatted, unit: trimmed.length === 10 ? "秒" : "毫秒" };
}

function parseColor(raw: string): { swatch: string; normalized: string; alt: string } | null {
  const trimmed = raw.trim();
  const hex = trimmed.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
  if (hex) {
    let body = hex[1];
    if (body.length === 3) body = body.split("").map((c) => c + c).join("");
    const r = parseInt(body.slice(0, 2), 16);
    const g = parseInt(body.slice(2, 4), 16);
    const b = parseInt(body.slice(4, 6), 16);
    const upper = `#${body.toUpperCase()}`;
    return { swatch: upper, normalized: upper, alt: `rgb(${r}, ${g}, ${b})` };
  }
  const rgb = trimmed.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    if (r > 255 || g > 255 || b > 255) return null;
    const toHex = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
    const hexStr = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    return { swatch: trimmed, normalized: hexStr, alt: trimmed };
  }
  return null;
}

export function inspectClipboardPreview(preview: ClipboardPreview | null | undefined): ClipboardQuickSuggestion | null {
  if (!preview || preview.kind === "empty") return null;

  if (preview.kind === "image") {
    const dims = preview.imageWidth && preview.imageHeight
      ? `${preview.imageWidth} × ${preview.imageHeight}`
      : "剪贴板图片";
    return {
      kind: "image",
      badge: "剪贴板图片",
      title: `已复制图片 (${dims})`,
      detail: "可直接用图片工作台处理，或交给智能体识别文字与图表",
      openExtensionId: "keyline.image-studio",
      openExtensionLabel: "图片工作台",
      agentId: "agent:general",
      agentLabel: "交给 Agent 识别",
      agentPrompt: "请识别并整理这张图片中的关键信息。",
    };
  }

  const raw = preview.text ?? "";
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1) Color literal
  const color = parseColor(trimmed);
  if (color) {
    return {
      kind: "color",
      badge: "色值",
      title: `${color.normalized} · ${color.alt}`,
      detail: "剪贴板色值预览，一键复制规范格式",
      swatch: color.swatch,
      copyText: color.normalized === trimmed.toUpperCase() ? color.alt : color.normalized,
      copyLabel: color.normalized === trimmed.toUpperCase() ? `复制 ${color.alt}` : `复制 ${color.normalized}`,
    };
  }

  // 2) Arithmetic expression
  const mathResult = evaluateSimpleMath(trimmed);
  if (mathResult !== null) {
    return {
      kind: "math",
      badge: "速算",
      title: `= ${mathResult}`,
      detail: truncateLine(trimmed, 48),
      copyText: mathResult,
      copyLabel: "复制结果",
      openExtensionId: "keyline.calculator",
      openExtensionLabel: "计算器",
    };
  }

  // 3) Unix timestamp
  const ts = formatUnixTimestamp(trimmed);
  if (ts) {
    return {
      kind: "timestamp",
      badge: `时间戳 (${ts.unit})`,
      title: ts.formatted,
      detail: trimmed,
      copyText: ts.formatted,
      copyLabel: "复制时间",
    };
  }

  // 4) JSON object / array
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const pretty = JSON.stringify(parsed, null, 2);
        const summary = Array.isArray(parsed)
          ? `JSON 数组 · ${parsed.length} 项`
          : `JSON 对象 · ${Object.keys(parsed).length} 个字段`;
        return {
          kind: "json",
          badge: "剪贴板 JSON",
          title: summary,
          detail: truncateLine(trimmed, 56),
          copyText: pretty,
          copyLabel: "格式化复制",
          openExtensionId: "keyline.json-viewer",
          openExtensionLabel: "JSON 查看器",
          agentId: "agent:coder",
          agentLabel: "让 @coder 分析",
          agentPrompt: `请帮我解析并检查这段 JSON 数据：\n\n\`\`\`json\n${pretty.slice(0, 10_000)}\n\`\`\``,
        };
      }
    } catch { /* not valid JSON */ }
  }

  // 5) URL
  if (/^https?:\/\/\S+$/i.test(trimmed) && !/\s/.test(trimmed)) {
    let host = trimmed;
    try {
      const parsed = new URL(trimmed);
      host = `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    } catch { /* ignore */ }
    return {
      kind: "url",
      badge: "剪贴板链接",
      title: truncateLine(host, 54),
      detail: "一键生成二维码，或交给助手提炼要点",
      openExtensionId: "keyline.qr-code",
      openExtensionLabel: "生成二维码",
      agentId: "agent:general",
      agentLabel: "助手提炼",
      agentPrompt: `请阅读并提炼这个链接的核心要点：\n${trimmed}`,
    };
  }

  // 6) Foreign / English text -> quick translate
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinCount = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  if (trimmed.length >= 12 && latinCount >= 10 && cjkCount / trimmed.length < 0.1) {
    return {
      kind: "foreign_text",
      badge: "剪贴板外文",
      title: truncateLine(trimmed, 56),
      detail: `${trimmed.length} 字符 · 可快速翻译或润色`,
      openExtensionId: "keyline.translation",
      openExtensionLabel: "快速翻译",
      agentId: "agent:general",
      agentLabel: "翻译并总结",
      agentPrompt: `请将以下内容翻译为自然流畅的中文，并附一句要点总结：\n\n${trimmed.slice(0, 10_000)}`,
    };
  }

  // 7) General text (>= 18 chars)
  if (trimmed.length >= 18) {
    return {
      kind: "text",
      badge: "剪贴板文本",
      title: truncateLine(trimmed, 56),
      detail: `${trimmed.length} 字符 · 可快速总结、翻译或存为笔记`,
      openExtensionId: "keyline.snippets",
      openExtensionLabel: "存为笔记",
      secondaryExtensionId: "keyline.translation",
      secondaryExtensionLabel: "翻译",
      agentId: "agent:general",
      agentLabel: "3 句话总结",
      agentPrompt: `请用 3 条简洁要点总结以下内容的核心信息：\n\n${trimmed.slice(0, 10_000)}`,
    };
  }

  return null;
}

export function runQuickTransform(transform: QuickActionTransform, rawInput: string): { output: string; feedback: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new Error("当前没有可处理的文本（请先复制或输入内容）。");
  switch (transform) {
    case "json_format": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error("当前文本不是有效的 JSON。");
      }
      return { output: JSON.stringify(parsed, null, 2), feedback: "已格式化 JSON 并复制" };
    }
    case "json_minify": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error("当前文本不是有效的 JSON。");
      }
      return { output: JSON.stringify(parsed), feedback: "已压缩 JSON 并复制" };
    }
    case "strip_formatting": {
      const cleaned = rawInput
        .replace(/\r\n?/g, "\n")
        .replace(/[\u200B-\u200D\uFEFF]/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return { output: cleaned, feedback: "已清理格式并复制纯文本" };
    }
    case "url_decode": {
      try {
        return { output: decodeURIComponent(trimmed), feedback: "已 URL 解码并复制" };
      } catch {
        throw new Error("当前文本无法作为 URL 解码。");
      }
    }
    case "url_encode":
      return { output: encodeURIComponent(trimmed), feedback: "已 URL 编码并复制" };
  }
}

export function renderQuickActionPrompt(template: string, input: string): string {
  const cleanTemplate = template.trim();
  const cleanInput = input.trim();
  if (cleanTemplate.includes("{{input}}")) {
    return cleanTemplate.replaceAll("{{input}}", cleanInput);
  }
  if (!cleanInput) return cleanTemplate;
  return `${cleanTemplate}\n\n${cleanInput}`;
}
