/**
 * Pure 0-Token local utilities shared by built-in A2UI micro-tools (both headless and interactive UI):
 * - Color parsing, HEX/RGB/HSL/WCAG contrast & tint/shade palette generation
 * - Safe recursive-descent math expression evaluator (no eval / no Function)
 * - Unit conversions (length, weight, temperature, storage, time)
 */

export interface ParsedColorInfo {
  hex: string;
  r: number;
  g: number;
  b: number;
  rgb: string;
  hsl: string;
  h: number;
  s: number;
  l: number;
  contrastWhite: number;
  contrastBlack: number;
  wcagOnWhite: string;
  wcagOnBlack: string;
  palette: { step: string; hex: string; rgb: string }[];
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex(r: number, g: number, b: number): string {
  const part = (v: number) => clampByte(v).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sn = Math.max(0, Math.min(100, s)) / 100;
  const ln = Math.max(0, Math.min(100, l)) / 100;
  if (sn === 0) {
    const v = clampByte(ln * 255);
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    clampByte(hue2rgb(hn + 1 / 3) * 255),
    clampByte(hue2rgb(hn) * 255),
    clampByte(hue2rgb(hn - 1 / 3) * 255),
  ];
}

function relativeLuminance(r: number, g: number, b: number): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(l1: number, l2: number): number {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

function wcagGrade(ratio: number): string {
  if (ratio >= 7) return "AAA";
  if (ratio >= 4.5) return "AA";
  if (ratio >= 3) return "AA Large";
  return "Fail";
}

export function parseColorString(raw: string): ParsedColorInfo | null {
  const s = (raw || "").trim();
  if (!s) return null;
  let r: number | null = null;
  let g: number | null = null;
  let b: number | null = null;

  const hexMatch = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(s);
  if (hexMatch) {
    const digits = hexMatch[1]!;
    if (digits.length === 3) {
      r = parseInt(digits[0]! + digits[0]!, 16);
      g = parseInt(digits[1]! + digits[1]!, 16);
      b = parseInt(digits[2]! + digits[2]!, 16);
    } else {
      r = parseInt(digits.slice(0, 2), 16);
      g = parseInt(digits.slice(2, 4), 16);
      b = parseInt(digits.slice(4, 6), 16);
    }
  } else {
    const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(s);
    if (rgbMatch) {
      r = clampByte(Number(rgbMatch[1]));
      g = clampByte(Number(rgbMatch[2]));
      b = clampByte(Number(rgbMatch[3]));
    } else {
      const hslMatch = /^hsla?\(\s*(\d{1,3})\s*,\s*(\d{1,3})%\s*,\s*(\d{1,3})%(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(s);
      if (hslMatch) {
        [r, g, b] = hslToRgb(Number(hslMatch[1]), Number(hslMatch[2]), Number(hslMatch[3]));
      }
    }
  }

  if (r === null || g === null || b === null) return null;
  const [h, sat, light] = rgbToHsl(r, g, b);
  const lum = relativeLuminance(r, g, b);
  const contrastWhite = contrastRatio(lum, 1);
  const contrastBlack = contrastRatio(lum, 0);

  const steps: { step: string; l: number }[] = [
    { step: "100 (最浅)", l: Math.min(96, Math.max(light + 38, 88)) },
    { step: "200 (浅)", l: Math.min(88, Math.max(light + 24, 76)) },
    { step: "300 (偏浅)", l: Math.min(78, light + 12) },
    { step: "500 (基准)", l: light },
    { step: "700 (偏深)", l: Math.max(18, light - 14) },
    { step: "900 (最深)", l: Math.max(8, light - 28) },
  ];
  const palette = steps.map(({ step, l: stepL }) => {
    const [pr, pg, pb] = step === "500 (基准)" ? [r!, g!, b!] : hslToRgb(h, sat, stepL);
    return { step, hex: toHex(pr, pg, pb), rgb: `rgb(${pr}, ${pg}, ${pb})` };
  });

  return {
    hex: toHex(r, g, b),
    r,
    g,
    b,
    rgb: `rgb(${r}, ${g}, ${b})`,
    hsl: `hsl(${h}, ${sat}%, ${light}%)`,
    h,
    s: sat,
    l: light,
    contrastWhite,
    contrastBlack,
    wcagOnWhite: wcagGrade(contrastWhite),
    wcagOnBlack: wcagGrade(contrastBlack),
    palette,
  };
}

/**
 * Safe recursive-descent math expression evaluator supporting +, -, *, /, %, ^, parentheses,
 * constants (pi, e), and functions (sqrt, abs, round, floor, ceil, sin, cos, tan, log, ln, pow, min, max).
 */
export function evaluateSafeMathExpression(raw: string): { ok: true; value: number; formatted: string } | { ok: false; error: string } {
  const input = (raw || "").replace(/×/g, "*").replace(/÷/g, "/").replace(/，/g, ",").trim();
  if (!input) return { ok: false, error: "请输入数学表达式" };
  if (input.length > 240) return { ok: false, error: "表达式过长" };

  type Tok =
    | { t: "num"; v: number }
    | { t: "id"; v: string }
    | { t: "op"; v: string };

  const tokens: Tok[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      let end = i;
      while (end < input.length && /[0-9._]/.test(input[end]!)) end += 1;
      const num = Number(input.slice(i, end).replaceAll("_", ""));
      if (!Number.isFinite(num)) return { ok: false, error: `无效数字：${input.slice(i, end)}` };
      tokens.push({ t: "num", v: num });
      i = end;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let end = i;
      while (end < input.length && /[a-zA-Z0-9_]/.test(input[end]!)) end += 1;
      tokens.push({ t: "id", v: input.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ t: "op", v: ch });
      i += 1;
      continue;
    }
    return { ok: false, error: `不支持的字符：${ch}` };
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  const parseExpr = (): number => parseAddSub();

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (peek()?.t === "op" && (peek()!.v === "+" || peek()!.v === "-")) {
      const op = next()!.v;
      const right = parseMulDiv();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parsePower();
    while (peek()?.t === "op" && (peek()!.v === "*" || peek()!.v === "/" || peek()!.v === "%")) {
      const op = next()!.v;
      const right = parsePower();
      if ((op === "/" || op === "%") && right === 0) throw new Error("除数不能为 0");
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    if (peek()?.t === "op" && peek()!.v === "^") {
      next();
      return Math.pow(base, parsePower());
    }
    return base;
  };

  const parseUnary = (): number => {
    if (peek()?.t === "op" && peek()!.v === "-") { next(); return -parseUnary(); }
    if (peek()?.t === "op" && peek()!.v === "+") { next(); return parseUnary(); }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) throw new Error("表达式不完整");
    if (tok.t === "num") { next(); return tok.v; }
    if (tok.t === "op" && tok.v === "(") {
      next();
      const val = parseExpr();
      if (peek()?.t !== "op" || peek()!.v !== ")") throw new Error("缺少右括号 )");
      next();
      return val;
    }
    if (tok.t === "id") {
      next();
      if (tok.v === "pi") return Math.PI;
      if (tok.v === "e") return Math.E;
      if (peek()?.t === "op" && peek()!.v === "(") {
        next();
        const args: number[] = [];
        if (!(peek()?.t === "op" && peek()!.v === ")")) {
          args.push(parseExpr());
          while (peek()?.t === "op" && peek()!.v === ",") {
            next();
            args.push(parseExpr());
          }
        }
        if (peek()?.t !== "op" || peek()!.v !== ")") throw new Error(`函数 ${tok.v} 缺少右括号`);
        next();
        const a0 = args[0] ?? 0;
        switch (tok.v) {
          case "sqrt": return Math.sqrt(a0);
          case "abs": return Math.abs(a0);
          case "round": return Math.round(a0);
          case "floor": return Math.floor(a0);
          case "ceil": return Math.ceil(a0);
          case "sin": return Math.sin(a0);
          case "cos": return Math.cos(a0);
          case "tan": return Math.tan(a0);
          case "log": return Math.log10(a0);
          case "ln": return Math.log(a0);
          case "pow": return Math.pow(a0, args[1] ?? 1);
          case "min": return Math.min(...args);
          case "max": return Math.max(...args);
          default: throw new Error(`不支持的函数：${tok.v}`);
        }
      }
      throw new Error(`未知标识符：${tok.v}`);
    }
    throw new Error(`意外符号：${String(tok.v)}`);
  };

  try {
    const value = parseExpr();
    if (pos < tokens.length) {
      return { ok: false, error: `表达式结尾有多余内容：${String(tokens[pos]!.v)}` };
    }
    if (!Number.isFinite(value)) {
      return { ok: false, error: "计算结果溢出或无定义" };
    }
    const formatted = Number.isInteger(value)
      ? String(value)
      : Number(value.toPrecision(12)).toString();
    return { ok: true, value, formatted };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "表达式语法错误" };
  }
}

export interface UnitConversionResult {
  category: string;
  inputLabel: string;
  conversions: { unit: string; value: string }[];
}

const LENGTH_TO_METERS: Record<string, number> = {
  mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, mi: 1609.344,
};
const MASS_TO_GRAMS: Record<string, number> = {
  mg: 0.001, g: 1, kg: 1000, oz: 28.349523125, lb: 453.59237, jin: 500,
};
const STORAGE_TO_BYTES: Record<string, number> = {
  b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4,
};

function fmtNum(v: number): string {
  if (Math.abs(v) >= 1_000_000 || (Math.abs(v) > 0 && Math.abs(v) < 0.0001)) {
    return v.toExponential(4);
  }
  return Number(v.toFixed(6)).toString();
}

export function convertUnitBatch(value: number, fromUnit: string): UnitConversionResult | null {
  if (!Number.isFinite(value)) return null;
  const u = fromUnit.trim().toLowerCase();
  if (u in LENGTH_TO_METERS) {
    const meters = value * LENGTH_TO_METERS[u]!;
    return {
      category: "长度",
      inputLabel: `${value} ${u}`,
      conversions: Object.entries(LENGTH_TO_METERS).map(([unit, factor]) => ({
        unit,
        value: fmtNum(meters / factor),
      })),
    };
  }
  if (u in MASS_TO_GRAMS) {
    const grams = value * MASS_TO_GRAMS[u]!;
    return {
      category: "重量",
      inputLabel: `${value} ${u}`,
      conversions: Object.entries(MASS_TO_GRAMS).map(([unit, factor]) => ({
        unit: unit === "jin" ? "斤" : unit,
        value: fmtNum(grams / factor),
      })),
    };
  }
  if (u in STORAGE_TO_BYTES) {
    const bytes = value * STORAGE_TO_BYTES[u]!;
    return {
      category: "存储容量",
      inputLabel: `${value} ${u.toUpperCase()}`,
      conversions: Object.entries(STORAGE_TO_BYTES).map(([unit, factor]) => ({
        unit: unit.toUpperCase(),
        value: fmtNum(bytes / factor),
      })),
    };
  }
  if (u === "c" || u === "f" || u === "k") {
    const c = u === "c" ? value : u === "f" ? (value - 32) * (5 / 9) : value - 273.15;
    return {
      category: "温度",
      inputLabel: `${value} °${u.toUpperCase()}`,
      conversions: [
        { unit: "°C (摄氏)", value: fmtNum(c) },
        { unit: "°F (华氏)", value: fmtNum(c * 1.8 + 32) },
        { unit: "K (开尔文)", value: fmtNum(c + 273.15) },
      ],
    };
  }
  return null;
}
