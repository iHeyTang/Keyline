/**
 * Pure TypeScript, zero-dependency JSON formatter, minifier, nested-string expander,
 * syntax-error locator, and tolerant JSON repair engine.
 */

export type JsonOperation = "format" | "minify" | "expand";

export interface JsonAnalysis {
  ok: boolean;
  formatted: string;
  parsed?: unknown;
  repaired?: boolean;
  repairNotes?: string[];
  error?: {
    message: string;
    line?: number;
    column?: number;
    position?: number;
  };
  stats?: {
    rootType: string;
    entryCount: number;
    depth: number;
    bytes: number;
    lines: number;
  };
}

function locatePosition(source: string, position: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(position, source.length));
  let line = 1;
  let lastBreak = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lastBreak = i;
    }
  }
  return { line, column: clamped - lastBreak };
}

function parseJsonError(source: string, err: unknown): JsonAnalysis["error"] {
  const raw = err instanceof Error ? err.message : String(err);
  const posMatch = raw.match(/position\s+(\d+)/i);
  const lineColMatch = raw.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lineColMatch) {
    return {
      message: raw,
      line: Number(lineColMatch[1]),
      column: Number(lineColMatch[2]),
    };
  }
  if (posMatch) {
    const position = Number(posMatch[1]);
    const loc = locatePosition(source, position);
    return { message: raw, position, ...loc };
  }
  return { message: raw };
}

function measureDepth(value: unknown, current = 0): number {
  if (current > 64 || value === null || typeof value !== "object") return current;
  if (Array.isArray(value)) {
    let max = current + 1;
    for (let i = 0; i < Math.min(value.length, 500); i += 1) {
      const d = measureDepth(value[i], current + 1);
      if (d > max) max = d;
    }
    return max;
  }
  const vals = Object.values(value as Record<string, unknown>);
  let max = current + 1;
  for (let i = 0; i < Math.min(vals.length, 500); i += 1) {
    const d = measureDepth(vals[i], current + 1);
    if (d > max) max = d;
  }
  return max;
}

function describeStats(value: unknown, formatted: string): JsonAnalysis["stats"] {
  let rootType = "Primitive";
  let entryCount = 0;
  if (value === null) {
    rootType = "null";
  } else if (Array.isArray(value)) {
    rootType = "Array";
    entryCount = value.length;
  } else if (typeof value === "object") {
    rootType = "Object";
    entryCount = Object.keys(value as Record<string, unknown>).length;
  } else {
    rootType = typeof value;
  }
  return {
    rootType,
    entryCount,
    depth: measureDepth(value),
    bytes: new TextEncoder().encode(formatted).length,
    lines: formatted ? formatted.split("\n").length : 0,
  };
}

export function expandNestedJsonStrings(value: unknown, depth = 0): unknown {
  if (depth > 8) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
      || (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        const inner = JSON.parse(trimmed);
        return expandNestedJsonStrings(inner, depth + 1);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandNestedJsonStrings(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = expandNestedJsonStrings(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Strip JS comments outside string literals, fix trailing commas, smart quotes,
 * Python True/False/None, single-quoted strings, and unquoted keys.
 */
export function attemptRepairJson(raw: string): { text: string; notes: string[] } {
  const notes: string[] = [];
  let text = raw.replace(/^\uFEFF/, "").trim();

  // Extract from markdown code fence if wrapped
  const fence = text.match(/^```(?:jsonc?|javascript|js)?\s*\n([\s\S]*?)\n?```$/i);
  if (fence) {
    text = fence[1]!.trim();
    notes.push("已剥离 Markdown 代码块标记");
  }

  // Strip // and /* */ comments outside strings
  let stripped = "";
  let inStr: string | null = null;
  let escaped = false;
  let removedComments = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inStr) {
      stripped += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      stripped += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      removedComments = true;
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) stripped += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      removedComments = true;
      i += 2;
      while (i < text.length - 1 && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    stripped += ch;
  }
  if (removedComments) notes.push("已移除注释");
  text = stripped;

  // Smart quotes -> ASCII double quotes
  if (/[“”]/.test(text)) {
    text = text.replace(/[“”]/g, '"');
    notes.push("已替换中文引号");
  }

  // Convert single-quoted string literals to double-quoted (outside double-quoted strings)
  let converted = "";
  let inDouble = false;
  let esc = false;
  let convertedSingle = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inDouble) {
      converted += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      converted += ch;
      continue;
    }
    if (ch === "'") {
      convertedSingle = true;
      converted += '"';
      i += 1;
      let innerEsc = false;
      while (i < text.length) {
        const c = text[i]!;
        if (innerEsc) {
          converted += c === "'" ? "'" : `\\${c}`;
          innerEsc = false;
        } else if (c === "\\") {
          innerEsc = true;
        } else if (c === '"') {
          converted += '\\"';
        } else if (c === "'") {
          break;
        } else {
          converted += c;
        }
        i += 1;
      }
      converted += '"';
      continue;
    }
    converted += ch;
  }
  if (convertedSingle) notes.push("已将单引号转为双引号");
  text = converted;

  // Replace Python literals outside strings
  const beforePy = text;
  text = text.replace(/:\s*\bTrue\b/g, ": true")
    .replace(/:\s*\bFalse\b/g, ": false")
    .replace(/:\s*\bNone\b/g, ": null")
    .replace(/:\s*\bundefined\b/g, ": null");
  if (text !== beforePy) notes.push("已转换 True/False/None/undefined");

  // Quote unquoted object keys like { foo: 1, bar_2: "x" }
  const beforeKeys = text;
  text = text.replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$-]*)(\s*:)/g, '$1"$2"$3');
  if (text !== beforeKeys) notes.push("已为未加引号的键补齐双引号");

  // Strip trailing commas before } or ]
  const beforeCommas = text;
  text = text.replace(/,(\s*[}\]])/g, "$1");
  if (text !== beforeCommas) notes.push("已移除尾随逗号");

  return { text, notes };
}

export function transformJson(
  raw: string,
  options: { operation?: JsonOperation; indent?: "2" | "4" | "tab"; autoRepair?: boolean } = {},
): JsonAnalysis {
  const source = raw.trim();
  if (!source) {
    return { ok: true, formatted: "" };
  }
  const operation = options.operation ?? "format";
  const indentArg = options.indent === "tab" ? "\t" : options.indent === "4" ? 4 : 2;

  const formatParsed = (val: unknown, repaired = false, repairNotes?: string[]): JsonAnalysis => {
    const finalValue = operation === "expand" ? expandNestedJsonStrings(val) : val;
    const formatted = operation === "minify"
      ? JSON.stringify(finalValue)
      : JSON.stringify(finalValue, null, indentArg);
    return {
      ok: true,
      formatted,
      parsed: finalValue,
      ...(repaired ? { repaired: true, repairNotes } : {}),
      stats: describeStats(finalValue, formatted),
    };
  };

  try {
    const parsed = JSON.parse(source);
    return formatParsed(parsed);
  } catch (err) {
    if (options.autoRepair) {
      const repaired = attemptRepairJson(source);
      try {
        const parsed = JSON.parse(repaired.text);
        return formatParsed(parsed, true, repaired.notes);
      } catch {
        // Fall through to original syntax error
      }
    }
    return {
      ok: false,
      formatted: "",
      error: parseJsonError(source, err),
    };
  }
}
