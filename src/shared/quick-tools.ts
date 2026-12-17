import type { QuickActionTransform } from "../../packages/agent/protocol.ts";
import type { JsonValue } from "../../packages/sdk/index.js";
import { getIntlLocale, tr } from "./i18n.ts";

export interface ClipboardPreview {
  sequence: number;
  kind: "text" | "image" | "empty";
  text?: string;
  imageBase64?: string;
  imageWidth?: number;
  imageHeight?: number;
}

export interface ClipboardQuickSuggestion {
  kind: "color" | "math" | "unit" | "datetime" | "decode" | "timestamp" | "json" | "url" | "image" | "foreign_text" | "text";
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

const TRANSFORM_LABEL_ENTRIES: Record<QuickActionTransform, { zh: string; en: string }> = {
  json_format: { zh: "格式化 JSON 并复制", en: "Format JSON & Copy" },
  json_minify: { zh: "压缩 JSON 并复制", en: "Minify JSON & Copy" },
  strip_formatting: { zh: "去格式纯文本复制", en: "Copy as Plain Text" },
  url_decode: { zh: "URL 解码并复制", en: "URL Decode & Copy" },
  url_encode: { zh: "URL 编码并复制", en: "URL Encode & Copy" },
};

export function getTransformLabel(transform: QuickActionTransform): string {
  const entry = TRANSFORM_LABEL_ENTRIES[transform];
  return tr(entry.zh, entry.en);
}

export function getTransformLabels(): Record<QuickActionTransform, string> {
  return {
    json_format: getTransformLabel("json_format"),
    json_minify: getTransformLabel("json_minify"),
    strip_formatting: getTransformLabel("strip_formatting"),
    url_decode: getTransformLabel("url_decode"),
    url_encode: getTransformLabel("url_encode"),
  };
}

export const TRANSFORM_LABELS: Record<QuickActionTransform, string> = {
  get json_format() { return getTransformLabel("json_format"); },
  get json_minify() { return getTransformLabel("json_minify"); },
  get strip_formatting() { return getTransformLabel("strip_formatting"); },
  get url_decode() { return getTransformLabel("url_decode"); },
  get url_encode() { return getTransformLabel("url_encode"); },
};

export const CURATED_DEFAULT_TOOL_IDS = [
  "keyline.clipboard-history",
  "keyline.json-viewer",
  "keyline.qr-code",
  "keyline.diff",
];

export function formatExtensionStateForAgent(title: string, state: JsonValue | undefined): string {
  if (state === undefined || state === null) return tr("关于「{title}」：", "About \"{title}\":", { title });
  if (typeof state === "string") {
    const trimmed = state.trim();
    return trimmed
      ? `${tr("来自「{title}」的内容：", "Content from \"{title}\":", { title })}\n\n${trimmed.slice(0, 12_000)}`
      : tr("关于「{title}」：", "About \"{title}\":", { title });
  }
  if (typeof state === "object" && !Array.isArray(state)) {
    const record = state as Record<string, JsonValue>;
    const left = typeof record.left === "string" ? record.left.trim() : "";
    const right = typeof record.right === "string" ? record.right.trim() : "";
    if (left || right) {
      return `${tr("来自「{title}」的对比内容：", "Diff content from \"{title}\":", { title })}\n\n${tr("--- 左侧 ---", "--- Left ---")}\n${left.slice(0, 6_000)}\n\n${tr("--- 右侧 ---", "--- Right ---")}\n${right.slice(0, 6_000)}`;
    }
    for (const key of ["input", "text", "content", "json", "source", "query"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        return `${tr("来自「{title}」的内容：", "Content from \"{title}\":", { title })}\n\n${value.trim().slice(0, 12_000)}`;
      }
    }
  }
  try {
    const serialized = JSON.stringify(state, null, 2);
    if (serialized && serialized !== "{}" && serialized !== "[]") {
      return `${tr("来自「{title}」的数据：", "Data from \"{title}\":", { title })}\n\n\`\`\`json\n${serialized.slice(0, 12_000)}\n\`\`\``;
    }
  } catch { /* ignore */ }
  return tr("关于「{title}」：", "About \"{title}\":", { title });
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

export function formatUnixTimestamp(raw: string): { formatted: string; unit: string } | null {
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
  return { formatted, unit: trimmed.length === 10 ? tr("秒", "sec") : tr("毫秒", "ms") };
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

interface UnitSpec {
  group: "length" | "mass" | "data";
  factor: number; // relative to base (m, g, B)
  label: string;
}

const UNIT_TABLE: Record<string, UnitSpec> = {
  mm: { group: "length", factor: 0.001, label: "mm" },
  毫米: { group: "length", factor: 0.001, label: "mm" },
  cm: { group: "length", factor: 0.01, label: "cm" },
  厘米: { group: "length", factor: 0.01, label: "cm" },
  m: { group: "length", factor: 1, label: "m" },
  米: { group: "length", factor: 1, label: "m" },
  km: { group: "length", factor: 1000, label: "km" },
  公里: { group: "length", factor: 1000, label: "km" },
  千米: { group: "length", factor: 1000, label: "km" },
  in: { group: "length", factor: 0.0254, label: "in" },
  inch: { group: "length", factor: 0.0254, label: "in" },
  inches: { group: "length", factor: 0.0254, label: "in" },
  英寸: { group: "length", factor: 0.0254, label: "in" },
  ft: { group: "length", factor: 0.3048, label: "ft" },
  feet: { group: "length", factor: 0.3048, label: "ft" },
  英尺: { group: "length", factor: 0.3048, label: "ft" },
  yd: { group: "length", factor: 0.9144, label: "yd" },
  mi: { group: "length", factor: 1609.344, label: "mi" },
  mile: { group: "length", factor: 1609.344, label: "mi" },
  miles: { group: "length", factor: 1609.344, label: "mi" },
  英里: { group: "length", factor: 1609.344, label: "mi" },
  mg: { group: "mass", factor: 0.001, label: "mg" },
  g: { group: "mass", factor: 1, label: "g" },
  克: { group: "mass", factor: 1, label: "g" },
  kg: { group: "mass", factor: 1000, label: "kg" },
  千克: { group: "mass", factor: 1000, label: "kg" },
  公斤: { group: "mass", factor: 1000, label: "kg" },
  斤: { group: "mass", factor: 500, label: "斤" },
  oz: { group: "mass", factor: 28.349523125, label: "oz" },
  盎司: { group: "mass", factor: 28.349523125, label: "oz" },
  lb: { group: "mass", factor: 453.59237, label: "lb" },
  lbs: { group: "mass", factor: 453.59237, label: "lb" },
  磅: { group: "mass", factor: 453.59237, label: "lb" },
  b: { group: "data", factor: 1, label: "B" },
  byte: { group: "data", factor: 1, label: "B" },
  bytes: { group: "data", factor: 1, label: "B" },
  kb: { group: "data", factor: 1024, label: "KB" },
  mb: { group: "data", factor: 1024 ** 2, label: "MB" },
  gb: { group: "data", factor: 1024 ** 3, label: "GB" },
  tb: { group: "data", factor: 1024 ** 4, label: "TB" },
};

const TEMP_UNIT_ALIASES: Record<string, "C" | "F" | "K"> = {
  c: "C",
  "°c": "C",
  celsius: "C",
  摄氏度: "C",
  f: "F",
  "°f": "F",
  fahrenheit: "F",
  华氏度: "F",
  k: "K",
  kelvin: "K",
  开尔文: "K",
};

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Math.abs(value - Math.round(value)) < 1e-9) return String(Math.round(value));
  return String(Number(value.toFixed(4)));
}

export function evaluateUnitConversion(raw: string): { formatted: string; detail: string; copyText: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const match = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*([a-zA-Z°\u4e00-\u9fff]+)\s*(?:to|in|->|=>|=|转|换算成|换算为|等于)\s*([a-zA-Z°\u4e00-\u9fff]+)$/i);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;
  const fromKey = match[2]!.toLowerCase();
  const toKey = match[3]!.toLowerCase();

  const tempFrom = TEMP_UNIT_ALIASES[fromKey];
  const tempTo = TEMP_UNIT_ALIASES[toKey];
  if (tempFrom && tempTo && tempFrom !== tempTo) {
    const celsius = tempFrom === "C" ? num : tempFrom === "F" ? (num - 32) * (5 / 9) : num - 273.15;
    const target = tempTo === "C" ? celsius : tempTo === "F" ? celsius * (9 / 5) + 32 : celsius + 273.15;
    const out = formatCompactNumber(target);
    const suffix = tempTo === "K" ? " K" : ` °${tempTo}`;
    return {
      formatted: `${out}${suffix}`,
      detail: `${num}${tempFrom === "K" ? " K" : ` °${tempFrom}`} → ${out}${suffix}`,
      copyText: `${out}${suffix}`,
    };
  }

  const fromSpec = UNIT_TABLE[fromKey];
  const toSpec = UNIT_TABLE[toKey];
  if (!fromSpec || !toSpec || fromSpec.group !== toSpec.group || fromSpec.label === toSpec.label) {
    return null;
  }
  const converted = (num * fromSpec.factor) / toSpec.factor;
  const out = formatCompactNumber(converted);
  return {
    formatted: `${out} ${toSpec.label}`,
    detail: `${num} ${fromSpec.label} = ${out} ${toSpec.label}`,
    copyText: `${out} ${toSpec.label}`,
  };
}

const TIMEZONE_KEYWORDS: ReadonlyArray<{ pattern: RegExp; tz: string; labelZh: string; labelEn: string }> = [
  { pattern: /^(?:东京|tokyo|jst)(?:时间|现在几点|\s*time)?$/i, tz: "Asia/Tokyo", labelZh: "东京 (JST)", labelEn: "Tokyo (JST)" },
  { pattern: /^(?:纽约|new\s*york|est|edt|nyc)(?:时间|现在几点|\s*time)?$/i, tz: "America/New_York", labelZh: "纽约", labelEn: "New York" },
  { pattern: /^(?:旧金山|硅谷|洛杉矶|美西|pst|pdt|sf|la)(?:时间|现在几点|\s*time)?$/i, tz: "America/Los_Angeles", labelZh: "美西 (太平洋时间)", labelEn: "US West (Pacific)" },
  { pattern: /^(?:伦敦|英国|london|gmt|bst)(?:时间|现在几点|\s*time)?$/i, tz: "Europe/London", labelZh: "伦敦", labelEn: "London" },
  { pattern: /^(?:新加坡|singapore|sgt)(?:时间|现在几点|\s*time)?$/i, tz: "Asia/Singapore", labelZh: "新加坡", labelEn: "Singapore" },
  { pattern: /^(?:巴黎|柏林|欧洲中部|paris|berlin|cet)(?:时间|现在几点|\s*time)?$/i, tz: "Europe/Paris", labelZh: "欧洲中部", labelEn: "Central Europe" },
  { pattern: /^(?:悉尼|澳洲|sydney|aest)(?:时间|现在几点|\s*time)?$/i, tz: "Australia/Sydney", labelZh: "悉尼", labelEn: "Sydney" },
  { pattern: /^(?:utc|格林威治)(?:时间|现在几点|\s*time)?$/i, tz: "UTC", labelZh: "UTC", labelEn: "UTC" },
];

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function evaluateDateOrTimezone(raw: string, nowMs = Date.now()): { badge: string; title: string; detail: string; copyText: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48) return null;

  if (/^(?:now|timestamp|当前时间戳|时间戳)$/i.test(trimmed)) {
    const sec = Math.floor(nowMs / 1000);
    const iso = new Date(nowMs).toISOString();
    return {
      badge: tr("当前时间戳", "Current Timestamp"),
      title: String(sec),
      detail: tr("{iso} · 毫秒 {ms}", "{iso} · {ms} ms", { iso, ms: nowMs }),
      copyText: String(sec),
    };
  }

  for (const item of TIMEZONE_KEYWORDS) {
    if (item.pattern.test(trimmed)) {
      try {
        const formatted = new Intl.DateTimeFormat(getIntlLocale(), {
          timeZone: item.tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(new Date(nowMs));
        return {
          badge: tr("时区 · {label}", "Time Zone · {label}", { label: tr(item.labelZh, item.labelEn) }),
          title: formatted,
          detail: item.tz,
          copyText: formatted,
        };
      } catch {
        return null;
      }
    }
  }

  const relCn = trimmed.match(/^(\d{1,4})\s*(天|日|周|星期|小时)(后|前|之后|之前)$/);
  if (relCn) {
    const amount = Number(relCn[1]);
    const unit = relCn[2]!;
    const sign = relCn[3]!.startsWith("前") || relCn[3]!.includes("前") ? -1 : 1;
    const msPerUnit = unit === "小时" ? 3_600_000 : unit === "周" || unit === "星期" ? 7 * 86_400_000 : 86_400_000;
    const target = new Date(nowMs + sign * amount * msPerUnit);
    const pad = (n: number) => String(n).padStart(2, "0");
    const dayIdx = target.getDay();
    const weekday = tr(WEEKDAYS_ZH[dayIdx]!, WEEKDAYS_EN[dayIdx]!);
    const dateStr = `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
    const fullStr = unit === "小时"
      ? `${dateStr} ${pad(target.getHours())}:${pad(target.getMinutes())} (${weekday})`
      : `${dateStr} (${weekday})`;
    return {
      badge: tr("日期速算", "Date Calc"),
      title: fullStr,
      detail: trimmed,
      copyText: unit === "小时" ? `${dateStr} ${pad(target.getHours())}:${pad(target.getMinutes())}` : dateStr,
    };
  }

  return null;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToUtf8(b64: string): string | null {
  try {
    const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const binary = atob(normalized + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function evaluateLocalEncoding(raw: string): { badge: string; title: string; detail: string; copyText: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const b64Encode = trimmed.match(/^(?:b64|base64)\s+(.+)$/is);
  if (b64Encode && b64Encode[1]!.trim()) {
    const encoded = utf8ToBase64(b64Encode[1]!);
    return {
      badge: tr("Base64 编码", "Base64 Encode"),
      title: truncateLine(encoded, 54),
      detail: truncateLine(b64Encode[1]!, 48),
      copyText: encoded,
    };
  }

  const b64Decode = trimmed.match(/^(?:unb64|b64d|base64d|decode64)\s+([A-Za-z0-9+/=_-]+)$/i);
  if (b64Decode && b64Decode[1]!.length >= 4) {
    const decoded = base64ToUtf8(b64Decode[1]!);
    if (decoded !== null && decoded.trim()) {
      return {
        badge: tr("Base64 解码", "Base64 Decode"),
        title: truncateLine(decoded, 54),
        detail: truncateLine(b64Decode[1]!, 48),
        copyText: decoded,
      };
    }
  }

  if (/%[0-9A-Fa-f]{2}/.test(trimmed) && trimmed.length <= 2048) {
    try {
      const decoded = decodeURIComponent(trimmed);
      if (decoded !== trimmed) {
        return {
          badge: tr("URL 解码", "URL Decode"),
          title: truncateLine(decoded, 54),
          detail: truncateLine(trimmed, 48),
          copyText: decoded,
        };
      }
    } catch {
      // invalid percent sequence
    }
  }

  return null;
}

export function inspectClipboardPreview(preview: ClipboardPreview | null | undefined): ClipboardQuickSuggestion | null {
  if (!preview || preview.kind === "empty") return null;

  if (preview.kind === "image") {
    const dims = preview.imageWidth && preview.imageHeight
      ? `${preview.imageWidth} × ${preview.imageHeight}`
      : tr("剪贴板图片", "Clipboard Image");
    return {
      kind: "image",
      badge: tr("剪贴板图片", "Clipboard Image"),
      title: tr("已复制图片 ({dims})", "Copied Image ({dims})", { dims }),
      detail: tr("可直接识别二维码，或交给伙伴识别文字与图表", "Scan QR codes directly, or ask a Partner to read text and charts"),
      openExtensionId: "keyline.qr-code",
      openExtensionLabel: tr("二维码识别", "Scan QR Code"),
      agentId: "agent:general",
      agentLabel: tr("交给伙伴识别", "Ask Partner to Analyze"),
      agentPrompt: tr("请识别并整理这张图片中的关键信息。", "Please identify and organize the key information in this image."),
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
      badge: tr("色值", "Color"),
      title: `${color.normalized} · ${color.alt}`,
      detail: tr("剪贴板色值预览，一键复制规范格式", "Clipboard color preview; copy normalized format in one click"),
      swatch: color.swatch,
      copyText: color.normalized === trimmed.toUpperCase() ? color.alt : color.normalized,
      copyLabel: color.normalized === trimmed.toUpperCase()
        ? tr("复制 {value}", "Copy {value}", { value: color.alt })
        : tr("复制 {value}", "Copy {value}", { value: color.normalized }),
    };
  }

  // 2) Arithmetic expression
  const mathResult = evaluateSimpleMath(trimmed);
  if (mathResult !== null) {
    return {
      kind: "math",
      badge: tr("速算", "Calc"),
      title: `= ${mathResult}`,
      detail: truncateLine(trimmed, 48),
      copyText: mathResult,
      copyLabel: tr("复制结果", "Copy Result"),
    };
  }

  // 2.5) Unit conversion (0-Token)
  const unitResult = evaluateUnitConversion(trimmed);
  if (unitResult) {
    return {
      kind: "unit",
      badge: tr("单位换算", "Unit Conversion"),
      title: unitResult.formatted,
      detail: unitResult.detail,
      copyText: unitResult.copyText,
      copyLabel: tr("复制结果", "Copy Result"),
    };
  }

  // 2.6) Date arithmetic & timezone (0-Token)
  const dtResult = evaluateDateOrTimezone(trimmed);
  if (dtResult) {
    return {
      kind: "datetime",
      badge: dtResult.badge,
      title: dtResult.title,
      detail: dtResult.detail,
      copyText: dtResult.copyText,
      copyLabel: tr("复制结果", "Copy Result"),
    };
  }

  // 2.7) Base64 / URL decode (0-Token)
  const encResult = evaluateLocalEncoding(trimmed);
  if (encResult) {
    return {
      kind: "decode",
      badge: encResult.badge,
      title: encResult.title,
      detail: encResult.detail,
      copyText: encResult.copyText,
      copyLabel: tr("复制结果", "Copy Result"),
    };
  }

  // 3) Unix timestamp
  const ts = formatUnixTimestamp(trimmed);
  if (ts) {
    return {
      kind: "timestamp",
      badge: tr("时间戳 ({unit})", "Timestamp ({unit})", { unit: ts.unit }),
      title: ts.formatted,
      detail: trimmed,
      copyText: ts.formatted,
      copyLabel: tr("复制时间", "Copy Time"),
    };
  }

  // 4) JSON object / array
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const pretty = JSON.stringify(parsed, null, 2);
        const fieldCount = Array.isArray(parsed) ? parsed.length : Object.keys(parsed).length;
        const summary = Array.isArray(parsed)
          ? (fieldCount === 1
            ? tr("JSON 数组 · {count} 项", "JSON Array · {count} item", { count: fieldCount })
            : tr("JSON 数组 · {count} 项", "JSON Array · {count} items", { count: fieldCount }))
          : (fieldCount === 1
            ? tr("JSON 对象 · {count} 个字段", "JSON Object · {count} field", { count: fieldCount })
            : tr("JSON 对象 · {count} 个字段", "JSON Object · {count} fields", { count: fieldCount }));
        return {
          kind: "json",
          badge: tr("剪贴板 JSON", "Clipboard JSON"),
          title: summary,
          detail: truncateLine(trimmed, 56),
          copyText: pretty,
          copyLabel: tr("格式化复制", "Copy Formatted"),
          openExtensionId: "keyline.json-viewer",
          openExtensionLabel: tr("JSON 工具", "JSON Viewer"),
          agentId: "agent:coder",
          agentLabel: tr("让 @coder 分析", "Ask @coder to Analyze"),
          agentPrompt: `${tr("请帮我解析并检查这段 JSON 数据：", "Please parse and inspect this JSON data:")}\n\n\`\`\`json\n${pretty.slice(0, 10_000)}\n\`\`\``,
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
      badge: tr("剪贴板链接", "Clipboard URL"),
      title: truncateLine(host, 54),
      detail: tr("一键生成二维码，或交给助手提炼要点", "Generate a QR code in one click, or ask a Partner to summarize key points"),
      openExtensionId: "keyline.qr-code",
      openExtensionLabel: tr("生成二维码", "Generate QR Code"),
      agentId: "agent:general",
      agentLabel: tr("助手提炼", "Summarize"),
      agentPrompt: `${tr("请阅读并提炼这个链接的核心要点：", "Please read and summarize the key points of this link:")}\n${trimmed}`,
    };
  }

  // 6) Foreign / English text -> quick translate via partner
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinCount = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  if (trimmed.length >= 12 && latinCount >= 10 && cjkCount / trimmed.length < 0.1) {
    return {
      kind: "foreign_text",
      badge: tr("剪贴板外文", "Foreign Text"),
      title: truncateLine(trimmed, 56),
      detail: tr("{count} 字符 · 可交给伙伴快速翻译或润色", "{count} chars · Ask a Partner to translate or polish", { count: trimmed.length }),
      agentId: "agent:general",
      agentLabel: tr("翻译并总结", "Translate & Summarize"),
      agentPrompt: `${tr("请将以下内容翻译为自然流畅的中文，并附一句要点总结：", "Please translate or polish the following text naturally and add a one-sentence summary:")}\n\n${trimmed.slice(0, 10_000)}`,
    };
  }

  // 7) General text (>= 18 chars)
  if (trimmed.length >= 18) {
    return {
      kind: "text",
      badge: tr("剪贴板文本", "Clipboard Text"),
      title: truncateLine(trimmed, 56),
      detail: tr("{count} 字符 · 可快速交给伙伴总结或润色", "{count} chars · Ask a Partner to summarize or polish", { count: trimmed.length }),
      agentId: "agent:general",
      agentLabel: tr("3 句话总结", "3-Bullet Summary"),
      agentPrompt: `${tr("请用 3 条简洁要点总结以下内容的核心信息：", "Please summarize the key points of the following text in 3 concise bullets:")}\n\n${trimmed.slice(0, 10_000)}`,
    };
  }

  return null;
}

export function runQuickTransform(transform: QuickActionTransform, rawInput: string): { output: string; feedback: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new Error(tr("当前没有可处理的文本（请先复制或输入内容）。", "No text to transform (copy or enter some text first)."));
  switch (transform) {
    case "json_format": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error(tr("当前文本不是有效的 JSON。", "Current text is not valid JSON."));
      }
      return { output: JSON.stringify(parsed, null, 2), feedback: tr("已格式化 JSON 并复制", "Formatted JSON and copied") };
    }
    case "json_minify": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error(tr("当前文本不是有效的 JSON。", "Current text is not valid JSON."));
      }
      return { output: JSON.stringify(parsed), feedback: tr("已压缩 JSON 并复制", "Minified JSON and copied") };
    }
    case "strip_formatting": {
      const cleaned = rawInput
        .replace(/\r\n?/g, "\n")
        .replace(/[\u200B-\u200D\uFEFF]/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return { output: cleaned, feedback: tr("已清理格式并复制纯文本", "Stripped formatting and copied plain text") };
    }
    case "url_decode": {
      try {
        return { output: decodeURIComponent(trimmed), feedback: tr("已 URL 解码并复制", "URL decoded and copied") };
      } catch {
        throw new Error(tr("当前文本无法作为 URL 解码。", "Current text cannot be URL-decoded."));
      }
    }
    case "url_encode":
      return { output: encodeURIComponent(trimmed), feedback: tr("已 URL 编码并复制", "URL encoded and copied") };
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
