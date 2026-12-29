import { tr } from "./i18n.ts";

export type AppearanceMode = "system" | "light" | "dark";
export type ResolvedAppearance = "light" | "dark";
export type ThemeAccent = "system" | string;
export type PrimaryButtonStyle = "monochrome" | "accent" | string;
export type ThemeBorderStrength = "subtle" | "normal" | "strong";

export interface ThemePalette {
  /** Main window / editor / paper canvas background */
  canvas: string;
  /** Floating sidebar / footer / secondary chrome background */
  sidebar: string;
  /** Controls, inputs, subtle pills and secondary surfaces */
  surface: string;
  /** Primary readable ink */
  textPrimary: string;
  /** Muted secondary ink */
  textSecondary: string;
  /** Accent color: "system" follows OS accent, or explicit #rrggbb */
  accent: ThemeAccent;
  /** Primary action button fill: "monochrome", "accent", or explicit #rrggbb */
  primaryButton?: PrimaryButtonStyle;
  /** Divider / border contrast strength */
  borderStrength?: ThemeBorderStrength;
  /** Optional semantic status color overrides */
  statusSuccess?: string;
  statusWarning?: string;
  statusError?: string;
  statusInfo?: string;
}

export interface ThemeDefinition {
  id: string;
  name: string;
  description?: string;
  tag?: string;
  builtin?: boolean;
  light: ThemePalette;
  dark: ThemePalette;
  createdAt?: number;
  updatedAt?: number;
}

export interface ThemeSettings {
  version: 1;
  appearanceMode: AppearanceMode;
  activeThemeId: string;
  fontScale: number;
  customThemes: ThemeDefinition[];
}

export type FontScalePresetId = "compact" | "default" | "comfortable" | "large" | "xlarge";

export interface FontScalePreset {
  id: FontScalePresetId;
  scale: number;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const DEFAULT_FONT_SCALE = 1;
export const MIN_FONT_SCALE = 0.85;
export const MAX_FONT_SCALE = 1.4;
export const FONT_SCALE_STEP = 0.05;

export const BASE_FONT_SIZE_TOKENS = {
  "--keyline-font-size-micro": 10,
  "--keyline-font-size-caption": 11,
  "--keyline-font-size-label": 12,
  "--keyline-font-size-body": 13,
  "--keyline-font-size-reading": 14,
  "--keyline-font-size-subtitle": 15,
  "--keyline-font-size-title": 16,
  "--keyline-font-size-heading": 20,
} as const;

export const FONT_SCALE_PRESETS: readonly FontScalePreset[] = [
  {
    id: "compact",
    scale: 0.9,
    get label() { return tr("紧凑", "Compact"); },
    get shortLabel() { return tr("紧凑", "Compact"); },
    get description() { return tr("同屏呈现更多信息，适合高密度工作流。", "Fits more content on screen for dense workflows."); },
  },
  {
    id: "default",
    scale: 1,
    get label() { return tr("标准", "Default"); },
    get shortLabel() { return tr("标准", "Default"); },
    get description() { return tr("默认平衡字号与界面密度。", "Balanced default typography and interface density."); },
  },
  {
    id: "comfortable",
    scale: 1.1,
    get label() { return tr("偏大", "Comfortable"); },
    get shortLabel() { return tr("偏大", "Comfort"); },
    get description() { return tr("更宽松舒适的日常阅读字号。", "Slightly larger for relaxed everyday reading."); },
  },
  {
    id: "large",
    scale: 1.2,
    get label() { return tr("大", "Large"); },
    get shortLabel() { return tr("大", "Large"); },
    get description() { return tr("清晰醒目，适合高分屏与长文阅读。", "Crisp and generous for high-DPI displays and long reading."); },
  },
  {
    id: "xlarge",
    scale: 1.3,
    get label() { return tr("特大", "Extra Large"); },
    get shortLabel() { return tr("特大", "XL"); },
    get description() { return tr("最大化可读性与舒适阅读体验。", "Maximum legibility and comfortable reading."); },
  },
];

export function normalizeFontScale(input: unknown): number {
  const num = typeof input === "number"
    ? input
    : typeof input === "string" && input.trim() !== ""
      ? Number(input)
      : Number.NaN;
  if (!Number.isFinite(num)) return DEFAULT_FONT_SCALE;
  const clamped = Math.max(MIN_FONT_SCALE, Math.min(MAX_FONT_SCALE, num));
  const snapped = Math.round(clamped / FONT_SCALE_STEP) * FONT_SCALE_STEP;
  return Math.round(snapped * 100) / 100;
}

export function stepFontScale(current: number, deltaSteps: number): number {
  const base = normalizeFontScale(current);
  const steps = Number.isFinite(deltaSteps) ? Math.trunc(deltaSteps) : 0;
  return normalizeFontScale(base + steps * FONT_SCALE_STEP);
}

export function formatFontScalePercent(scale: number): string {
  return `${Math.round(normalizeFontScale(scale) * 100)}%`;
}

export function findFontScalePreset(scale: number): FontScalePreset | null {
  const normalized = normalizeFontScale(scale);
  return FONT_SCALE_PRESETS.find((preset) => Math.abs(preset.scale - normalized) < 0.001) ?? null;
}

export function formatFontScaleLabel(scale: number): string {
  const normalized = normalizeFontScale(scale);
  const preset = findFontScalePreset(normalized);
  const pct = formatFontScalePercent(normalized);
  return preset
    ? `${preset.label} · ${pct}`
    : `${tr("自定义", "Custom")} · ${pct}`;
}

export interface ThemeExportPackage {
  format: "keyline-theme";
  version: 1;
  theme: Omit<ThemeDefinition, "builtin">;
}

export interface CompiledTheme {
  theme: ThemeDefinition;
  resolvedAppearance: ResolvedAppearance;
  palette: ThemePalette;
  /** True when unmodified built-in Classic theme is active (zero inline overrides needed) */
  isNativeClassic: boolean;
  /** Complete CSS custom property overrides for document.documentElement */
  variables: Record<string, string>;
  /** Subset of public @keyline/ui + base variables forwarded into plugin iframes */
  pluginVariables: Record<string, string>;
  /** Solid color suitable for PWA <meta name="theme-color"> */
  metaThemeColor: string;
}

export const THEME_SETTINGS_STORAGE_KEY = "keyline:theme:v1";
export const DEFAULT_THEME_ID = "classic";
export const MAX_CUSTOM_THEMES = 48;

export const QUICK_ACCENT_SWATCHES: readonly { label: string; value: string }[] = [
  { get label() { return tr("系统蓝", "System Blue"); }, value: "#007aff" },
  { get label() { return tr("钴蓝", "Cobalt Blue"); }, value: "#2563eb" },
  { get label() { return tr("松石绿", "Teal"); }, value: "#0f766e" },
  { get label() { return tr("翡翠绿", "Emerald"); }, value: "#16a34a" },
  { get label() { return tr("暖琥珀", "Warm Amber"); }, value: "#d97706" },
  { get label() { return tr("绯樱红", "Crimson Rose"); }, value: "#e11d48" },
  { get label() { return tr("暮光紫", "Twilight Purple"); }, value: "#7c3aed" },
  { get label() { return tr("石墨灰", "Graphite"); }, value: "#475569" },
];

export const BUILTIN_THEMES: readonly ThemeDefinition[] = [
  {
    id: "classic",
    get name() {
      return tr("经典原生", "Classic Native");
    },
    get description() {
      return tr(
        "Apple 系统设置美学，纯净中性层次与系统强调色。",
        "Apple System Settings aesthetic with crisp neutral layers and system accent.",
      );
    },
    get tag() {
      return tr("默认", "Default");
    },
    builtin: true,
    light: {
      canvas: "#ffffff",
      sidebar: "#f7f7f8",
      surface: "#f2f2f4",
      textPrimary: "#24262b",
      textSecondary: "#686a70",
      accent: "system",
      primaryButton: "monochrome",
      borderStrength: "subtle",
    },
    dark: {
      canvas: "#1c1c1e",
      sidebar: "#252528",
      surface: "#2e2e32",
      textPrimary: "#f2f2f5",
      textSecondary: "#a4a4ac",
      accent: "system",
      primaryButton: "monochrome",
      borderStrength: "subtle",
    },
  },
  {
    id: "paper",
    get name() {
      return tr("暖纸墨韵", "Warm Paper");
    },
    get description() {
      return tr(
        "低眩光象牙书纸与暖炭墨色，适合长时间阅读与写作。",
        "Low-glare ivory paper and warm charcoal ink, tailored for long reading and writing.",
      );
    },
    get tag() {
      return tr("护眼", "Eye Care");
    },
    builtin: true,
    light: {
      canvas: "#f5eedc",
      sidebar: "#e9dec4",
      surface: "#dfd2b4",
      textPrimary: "#2b2117",
      textSecondary: "#60513e",
      accent: "#b45309",
      primaryButton: "#382819",
      borderStrength: "normal",
    },
    dark: {
      canvas: "#211a14",
      sidebar: "#2c231b",
      surface: "#3a2e23",
      textPrimary: "#f5ebd9",
      textSecondary: "#b8a68e",
      accent: "#eb9f3f",
      primaryButton: "#eb9f3f",
      borderStrength: "normal",
    },
  },
  {
    id: "nord",
    get name() {
      return tr("极地靛蓝", "Polar Indigo");
    },
    get description() {
      return tr(
        "冰雾浅蓝与深海靛夜工作台，层次分明、冷静沉稳。",
        "Glacier frost and midnight navy surfaces with crisp Nordic hierarchy.",
      );
    },
    get tag() {
      return tr("冷静", "Calm");
    },
    builtin: true,
    light: {
      canvas: "#e8eff7",
      sidebar: "#d8e3f0",
      surface: "#cbd9ea",
      textPrimary: "#162235",
      textSecondary: "#455873",
      accent: "#1d4ed8",
      primaryButton: "accent",
      borderStrength: "normal",
    },
    dark: {
      canvas: "#111a2c",
      sidebar: "#192640",
      surface: "#223456",
      textPrimary: "#eaf1fd",
      textSecondary: "#95abd0",
      accent: "#60a5fa",
      primaryButton: "accent",
      borderStrength: "normal",
    },
  },
  {
    id: "forest",
    get name() {
      return tr("青松竹影", "Pine Forest");
    },
    get description() {
      return tr(
        "苔藓浅青与深林松绿底色，柔和护眼、沉浸专注。",
        "Misty sage parchment and deep evergreen pine surfaces for calm focus.",
      );
    },
    get tag() {
      return tr("专注", "Focus");
    },
    builtin: true,
    light: {
      canvas: "#e6f1e9",
      sidebar: "#d4e5d9",
      surface: "#c5dccb",
      textPrimary: "#14281f",
      textSecondary: "#415f50",
      accent: "#0d745c",
      primaryButton: "accent",
      borderStrength: "normal",
    },
    dark: {
      canvas: "#0f2019",
      sidebar: "#172f26",
      surface: "#213f34",
      textPrimary: "#e7f5ed",
      textSecondary: "#90b5a4",
      accent: "#34d399",
      primaryButton: "accent",
      borderStrength: "normal",
    },
  },
  {
    id: "rose",
    get name() {
      return tr("绯樱柔雾", "Rose Mist");
    },
    get description() {
      return tr(
        "樱雾浅粉与丝绒暗莓氛围，柔和优雅且层次清晰。",
        "Blossom dawn parchment and velvet dusk plum surfaces with warm poise.",
      );
    },
    get tag() {
      return tr("轻暖", "Warm");
    },
    builtin: true,
    light: {
      canvas: "#f6e8ec",
      sidebar: "#ebd4dc",
      surface: "#e1c5cf",
      textPrimary: "#2e1620",
      textSecondary: "#6b4756",
      accent: "#be185d",
      primaryButton: "accent",
      borderStrength: "normal",
    },
    dark: {
      canvas: "#211524",
      sidebar: "#2e1d33",
      surface: "#3c2742",
      textPrimary: "#f8ebf5",
      textSecondary: "#be9fb8",
      accent: "#f472b6",
      primaryButton: "accent",
      borderStrength: "normal",
    },
  },
  {
    id: "high-contrast",
    get name() {
      return tr("高对比度", "High Contrast");
    },
    get description() {
      return tr(
        "极致文字与分割线辨识度，强光与无障碍阅读首选。",
        "Maximum text and divider clarity for bright environments and accessible reading.",
      );
    },
    get tag() {
      return tr("清晰", "Crisp");
    },
    builtin: true,
    light: {
      canvas: "#ffffff",
      sidebar: "#f0f0f3",
      surface: "#e3e4e9",
      textPrimary: "#000000",
      textSecondary: "#3a3c42",
      accent: "#0044cc",
      primaryButton: "#000000",
      borderStrength: "strong",
    },
    dark: {
      canvas: "#000000",
      sidebar: "#121216",
      surface: "#1f1f26",
      textPrimary: "#ffffff",
      textSecondary: "#ccced6",
      accent: "#5eb5ff",
      primaryButton: "#ffffff",
      borderStrength: "strong",
    },
  },
];

export const BUILTIN_THEME_IDS = new Set(BUILTIN_THEMES.map((t) => t.id));

export const DEFAULT_THEME_SETTINGS: ThemeSettings = {
  version: 1,
  appearanceMode: "system",
  activeThemeId: DEFAULT_THEME_ID,
  fontScale: DEFAULT_FONT_SCALE,
  customThemes: [],
};

/**
 * Normalize #rgb or #rrggbb into canonical lowercase #rrggbb.
 */
export function normalizeHexColor(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const short = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (short) {
    const [r, g, b] = short[1].toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const full = /^#([0-9a-fA-F]{6})$/.exec(trimmed);
  if (full) {
    return `#${full[1].toLowerCase()}`;
  }
  return null;
}

export function hexToRgb(hex: string): [number, number, number] {
  const clean = normalizeHexColor(hex) ?? "#000000";
  return [
    Number.parseInt(clean.slice(1, 3), 16),
    Number.parseInt(clean.slice(3, 5), 16),
    Number.parseInt(clean.slice(5, 7), 16),
  ];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h * 360, s, l];
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const lig = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

/**
 * Blend color `a` and color `b`. `weightA` in [0, 1] is the fraction of `a`.
 */
export function mixHex(a: string, b: string, weightA: number): string {
  const w = Math.max(0, Math.min(1, weightA));
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(
    ar * w + br * (1 - w),
    ag * w + bg * (1 - w),
    ab * w + bb * (1 - w),
  );
}

export function hexWithAlpha(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  const pct = Math.max(0, Math.min(100, Math.round(alpha * 1000) / 10));
  return `rgb(${r} ${g} ${b} / ${pct}%)`;
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(colorA: string, colorB: string): number {
  const la = relativeLuminance(colorA);
  const lb = relativeLuminance(colorB);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

export function pickReadableForeground(
  backgroundHex: string,
  lightInk = "#ffffff",
  darkInk = "#141518",
): string {
  return contrastRatio(lightInk, backgroundHex) >= contrastRatio(darkInk, backgroundHex)
    ? lightInk
    : darkInk;
}

/**
 * Generate a cohesive light or dark palette tinted subtly by a chosen accent hex.
 */
export function generateHarmoniousPaletteFromAccent(
  accentInput: string,
  mode: ResolvedAppearance,
): ThemePalette {
  const baseAccent = normalizeHexColor(accentInput) ?? (mode === "dark" ? "#60a5fa" : "#2563eb");
  const [h, s] = rgbToHsl(...hexToRgb(baseAccent));
  const atmosSat = Math.min(0.42, Math.max(0.14, s * 0.44));
  const inkSat = Math.min(0.32, Math.max(0.08, s * 0.28));

  if (mode === "light") {
    const accent = hslToHex(h, Math.max(0.58, Math.min(0.88, s)), 0.42);
    return {
      canvas: hslToHex(h, atmosSat * 0.85, 0.935),
      sidebar: hslToHex(h, atmosSat, 0.88),
      surface: hslToHex(h, atmosSat * 1.05, 0.835),
      textPrimary: hslToHex(h, inkSat, 0.14),
      textSecondary: hslToHex(h, inkSat * 0.9, 0.35),
      accent,
      primaryButton: "accent",
      borderStrength: "normal",
    };
  }

  const accent = hslToHex(h, Math.max(0.62, Math.min(0.92, s)), 0.65);
  return {
    canvas: hslToHex(h, atmosSat * 0.95, 0.115),
    sidebar: hslToHex(h, atmosSat * 1.05, 0.165),
    surface: hslToHex(h, atmosSat * 1.1, 0.22),
    textPrimary: hslToHex(h, inkSat * 0.75, 0.94),
    textSecondary: hslToHex(h, inkSat * 0.85, 0.68),
    accent,
    primaryButton: "accent",
    borderStrength: "normal",
  };
}

/**
 * Derive a harmonized opposite-mode palette (Light -> Dark or Dark -> Light)
 * preserving the source palette's hue & atmospheric depth.
 */
export function deriveOppositeModePalette(
  source: ThemePalette,
  targetMode: ResolvedAppearance,
): ThemePalette {
  const sourceAccent = normalizeHexColor(source.accent);
  const [canvasH, canvasS] = rgbToHsl(...hexToRgb(source.canvas));
  const [accentH, accentS] = sourceAccent
    ? rgbToHsl(...hexToRgb(sourceAccent))
    : [canvasH, canvasS];

  const baseHue = canvasS > 0.04 ? canvasH : accentH;
  const tintSat = canvasS > 0.04 ? Math.min(0.42, canvasS * 0.95) : Math.min(0.24, accentS * 0.3);
  const inkSat = Math.min(0.28, tintSat * 0.78);

  const primaryStyle: PrimaryButtonStyle =
    source.primaryButton === "accent"
      ? "accent"
      : source.primaryButton === "monochrome" || !source.primaryButton
        ? "monochrome"
        : targetMode === "dark"
          ? "#f1f2f5"
          : "#18191c";

  if (targetMode === "dark") {
    return {
      canvas: hslToHex(baseHue, tintSat * 0.95, 0.115),
      sidebar: hslToHex(baseHue, tintSat * 1.05, 0.165),
      surface: hslToHex(baseHue, tintSat * 1.1, 0.22),
      textPrimary: hslToHex(baseHue, inkSat * 0.7, 0.94),
      textSecondary: hslToHex(baseHue, inkSat * 0.8, 0.68),
      accent: sourceAccent ? hslToHex(accentH, Math.max(0.55, accentS), 0.66) : "system",
      primaryButton: primaryStyle,
      borderStrength: source.borderStrength ?? "normal",
      ...(source.statusSuccess ? { statusSuccess: source.statusSuccess } : {}),
      ...(source.statusWarning ? { statusWarning: source.statusWarning } : {}),
      ...(source.statusError ? { statusError: source.statusError } : {}),
      ...(source.statusInfo ? { statusInfo: source.statusInfo } : {}),
    };
  }

  return {
    canvas: hslToHex(baseHue, tintSat * 0.85, 0.935),
    sidebar: hslToHex(baseHue, tintSat, 0.88),
    surface: hslToHex(baseHue, tintSat * 1.05, 0.835),
    textPrimary: hslToHex(baseHue, inkSat, 0.14),
    textSecondary: hslToHex(baseHue, inkSat * 0.9, 0.35),
    accent: sourceAccent ? hslToHex(accentH, Math.max(0.55, accentS), 0.43) : "system",
    primaryButton: primaryStyle,
    borderStrength: source.borderStrength ?? "normal",
    ...(source.statusSuccess ? { statusSuccess: source.statusSuccess } : {}),
    ...(source.statusWarning ? { statusWarning: source.statusWarning } : {}),
    ...(source.statusError ? { statusError: source.statusError } : {}),
    ...(source.statusInfo ? { statusInfo: source.statusInfo } : {}),
  };
}

export function normalizeAppearanceMode(value: unknown): AppearanceMode {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function resolveAppearance(
  mode: AppearanceMode,
  systemPrefersDark: boolean,
): ResolvedAppearance {
  if (mode === "light") return "light";
  if (mode === "dark") return "dark";
  return systemPrefersDark ? "dark" : "light";
}

function normalizePalette(raw: unknown, fallback: ThemePalette): ThemePalette {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const accentRaw = rec.accent;
  const accent: ThemeAccent =
    accentRaw === "system"
      ? "system"
      : normalizeHexColor(accentRaw) ?? fallback.accent;

  const primaryRaw = rec.primaryButton;
  const primaryButton: PrimaryButtonStyle =
    primaryRaw === "monochrome" || primaryRaw === "accent"
      ? primaryRaw
      : normalizeHexColor(primaryRaw) ?? fallback.primaryButton ?? "monochrome";

  const borderStrength: ThemeBorderStrength =
    rec.borderStrength === "subtle" || rec.borderStrength === "normal" || rec.borderStrength === "strong"
      ? rec.borderStrength
      : fallback.borderStrength ?? "normal";

  const statusSuccess = normalizeHexColor(rec.statusSuccess) ?? undefined;
  const statusWarning = normalizeHexColor(rec.statusWarning) ?? undefined;
  const statusError = normalizeHexColor(rec.statusError) ?? undefined;
  const statusInfo = normalizeHexColor(rec.statusInfo) ?? undefined;

  return {
    canvas: normalizeHexColor(rec.canvas) ?? fallback.canvas,
    sidebar: normalizeHexColor(rec.sidebar) ?? fallback.sidebar,
    surface: normalizeHexColor(rec.surface) ?? fallback.surface,
    textPrimary: normalizeHexColor(rec.textPrimary) ?? fallback.textPrimary,
    textSecondary: normalizeHexColor(rec.textSecondary) ?? fallback.textSecondary,
    accent,
    primaryButton,
    borderStrength,
    ...(statusSuccess ? { statusSuccess } : {}),
    ...(statusWarning ? { statusWarning } : {}),
    ...(statusError ? { statusError } : {}),
    ...(statusInfo ? { statusInfo } : {}),
  };
}

export function sanitizeThemeId(raw: unknown, fallbackPrefix = "custom"): string {
  if (typeof raw === "string") {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (cleaned && !BUILTIN_THEME_IDS.has(cleaned)) {
      return cleaned;
    }
  }
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${fallbackPrefix}-${Date.now().toString(36)}-${suffix}`;
}

export function normalizeCustomTheme(raw: unknown): ThemeDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const nameRaw = typeof rec.name === "string" ? rec.name.trim().slice(0, 40) : "";
  if (!nameRaw) return null;

  const classic = BUILTIN_THEMES[0];
  const hasLight = Boolean(rec.light && typeof rec.light === "object");
  const hasDark = Boolean(rec.dark && typeof rec.dark === "object");

  let light: ThemePalette;
  let dark: ThemePalette;
  if (hasLight && hasDark) {
    light = normalizePalette(rec.light, classic.light);
    dark = normalizePalette(rec.dark, classic.dark);
  } else if (hasLight) {
    light = normalizePalette(rec.light, classic.light);
    dark = deriveOppositeModePalette(light, "dark");
  } else if (hasDark) {
    dark = normalizePalette(rec.dark, classic.dark);
    light = deriveOppositeModePalette(dark, "light");
  } else {
    light = { ...classic.light };
    dark = { ...classic.dark };
  }

  const description = typeof rec.description === "string" ? rec.description.trim().slice(0, 120) : undefined;
  const tag = typeof rec.tag === "string" ? rec.tag.trim().slice(0, 12) : undefined;

  return {
    id: sanitizeThemeId(rec.id),
    name: nameRaw,
    ...(description ? { description } : {}),
    ...(tag ? { tag } : {}),
    builtin: false,
    light,
    dark,
    ...(typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? { createdAt: rec.createdAt } : {}),
    ...(typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? { updatedAt: rec.updatedAt } : {}),
  };
}

export function normalizeThemeSettings(raw: unknown): ThemeSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_THEME_SETTINGS, customThemes: [] };
  }
  const rec = raw as Record<string, unknown>;
  const appearanceMode = normalizeAppearanceMode(rec.appearanceMode);
  const fontScale = normalizeFontScale(rec.fontScale);

  const seenIds = new Set<string>(BUILTIN_THEME_IDS);
  const customThemes: ThemeDefinition[] = [];
  if (Array.isArray(rec.customThemes)) {
    for (const item of rec.customThemes) {
      if (customThemes.length >= MAX_CUSTOM_THEMES) break;
      const parsed = normalizeCustomTheme(item);
      if (!parsed) continue;
      let id = parsed.id;
      let n = 2;
      while (seenIds.has(id)) {
        id = `${parsed.id}-${n++}`;
      }
      seenIds.add(id);
      customThemes.push({ ...parsed, id });
    }
  }

  const requestedId = typeof rec.activeThemeId === "string" ? rec.activeThemeId.trim() : "";
  const validId = seenIds.has(requestedId) ? requestedId : DEFAULT_THEME_ID;

  return {
    version: 1,
    appearanceMode,
    activeThemeId: validId,
    fontScale,
    customThemes,
  };
}

export function listAllThemes(settings: ThemeSettings): ThemeDefinition[] {
  return [...BUILTIN_THEMES, ...settings.customThemes];
}

export function findActiveTheme(settings: ThemeSettings): ThemeDefinition {
  const all = listAllThemes(settings);
  return all.find((item) => item.id === settings.activeThemeId) ?? BUILTIN_THEMES[0];
}

export function cloneThemeForCustomization(
  base: ThemeDefinition,
  existingThemes: readonly ThemeDefinition[],
  customName?: string,
): ThemeDefinition {
  const existingNames = new Set(existingThemes.map((t) => t.name.trim().toLowerCase()));
  const cleanedBaseName = base.name
    .trim()
    .replace(/(?:\s*·\s*(?:自定义|Custom)(?:\s+\d+)?|\s+(?:副本|Copy)(?:\s+\d+)?|\s*\(\d+\))+$/iu, "")
    .trim() || base.name.trim();
  const seedName = (
    customName?.trim() || tr("{name} · 自定义", "{name} · Custom", { name: cleanedBaseName })
  ).slice(0, 40);
  let name = seedName;
  let counter = 2;
  while (existingNames.has(name.toLowerCase())) {
    name = `${seedName.slice(0, 34)} ${counter++}`;
  }
  const now = Date.now();
  return {
    id: sanitizeThemeId(`custom-${base.id}-${now.toString(36)}`),
    name,
    description: base.description || tr("基于预设创建的自定义主题", "Custom theme created from a preset"),
    tag: tr("自定义", "Custom"),
    builtin: false,
    light: { ...base.light },
    dark: { ...base.dark },
    createdAt: now,
    updatedAt: now,
  };
}

export function serializeThemeExport(theme: ThemeDefinition): string {
  const { builtin: _ignored, ...rest } = theme;
  const pkg: ThemeExportPackage = {
    format: "keyline-theme",
    version: 1,
    theme: {
      ...rest,
      id: BUILTIN_THEME_IDS.has(rest.id) ? sanitizeThemeId(`custom-${rest.id}`) : rest.id,
      light: { ...rest.light },
      dark: { ...rest.dark },
    },
  };
  return JSON.stringify(pkg, null, 2);
}

export function parseImportedThemeJson(
  jsonText: string,
  existingThemes: readonly ThemeDefinition[],
): { ok: true; theme: ThemeDefinition } | { ok: false; error: string } {
  const trimmed = jsonText.trim();
  if (!trimmed) {
    return { ok: false, error: tr("主题 JSON 内容为空。", "Theme JSON is empty.") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: tr("JSON 格式无法解析，请检查语法后重试。", "Invalid JSON syntax. Please check the formatting and try again."),
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: tr("主题 JSON 必须是一个对象。", "Theme JSON must be a JSON object.") };
  }

  const root = parsed as Record<string, unknown>;
  const candidate =
    root.format === "keyline-theme" && root.theme && typeof root.theme === "object"
      ? root.theme
      : root.theme && typeof root.theme === "object"
        ? root.theme
        : root;

  const candObj = candidate as Record<string, unknown>;
  if (typeof candObj.name !== "string" || !candObj.name.trim()) {
    return { ok: false, error: tr("主题缺少有效的 name 字段。", "Theme is missing a valid name field.") };
  }
  if (
    (!candObj.light || typeof candObj.light !== "object")
    && (!candObj.dark || typeof candObj.dark !== "object")
  ) {
    return {
      ok: false,
      error: tr("主题至少需要包含 light 或 dark 配色对象。", "Theme must include at least a light or dark palette object."),
    };
  }

  const normalized = normalizeCustomTheme(candObj);
  if (!normalized) {
    return {
      ok: false,
      error: tr(
        "无法解析主题配色，请确认颜色值为标准 HEX（如 #ffffff）。",
        "Could not parse theme colors. Make sure colors use valid HEX values (e.g. #ffffff).",
      ),
    };
  }

  const usedIds = new Set<string>([...BUILTIN_THEME_IDS, ...existingThemes.map((t) => t.id)]);
  let id = normalized.id;
  if (usedIds.has(id)) {
    let n = 2;
    while (usedIds.has(`${normalized.id}-${n}`)) n++;
    id = `${normalized.id}-${n}`;
  }

  const usedNames = new Set(existingThemes.map((t) => t.name.trim().toLowerCase()));
  let name = normalized.name;
  if (usedNames.has(name.toLowerCase())) {
    let n = 2;
    while (usedNames.has(`${normalized.name} (${n})`.toLowerCase())) n++;
    name = `${normalized.name.slice(0, 34)} (${n})`;
  }

  const now = Date.now();
  return {
    ok: true,
    theme: {
      ...normalized,
      id,
      name,
      builtin: false,
      tag: normalized.tag || tr("导入", "Imported"),
      createdAt: normalized.createdAt ?? now,
      updatedAt: now,
    },
  };
}

function roundScaledPx(px: number): string {
  const rounded = Math.round(px * 100) / 100;
  return `${rounded}px`;
}

function compileFontScaleVariables(fontScale: number): {
  rootVars: Record<string, string>;
  pluginVars: Record<string, string>;
} {
  const normalized = normalizeFontScale(fontScale);
  if (Math.abs(normalized - DEFAULT_FONT_SCALE) < 0.001) {
    return { rootVars: {}, pluginVars: {} };
  }
  const scaleStr = String(normalized);
  const pluginVars: Record<string, string> = {
    "--keyline-font-scale": scaleStr,
  };
  for (const [token, basePx] of Object.entries(BASE_FONT_SIZE_TOKENS)) {
    pluginVars[token] = roundScaledPx(basePx * normalized);
  }
  return {
    rootVars: { "--keyline-font-scale": scaleStr },
    pluginVars,
  };
}

/**
 * Compile all CSS custom properties for a theme in a specific resolved appearance.
 */
export function compileThemeCssVariables(
  theme: ThemeDefinition,
  resolvedAppearance: ResolvedAppearance,
  fontScale: number = DEFAULT_FONT_SCALE,
): CompiledTheme {
  const palette = resolvedAppearance === "dark" ? theme.dark : theme.light;
  const isDark = resolvedAppearance === "dark";
  const fontVars = compileFontScaleVariables(fontScale);

  const isNativeClassic =
    theme.id === DEFAULT_THEME_ID
    && Boolean(theme.builtin)
    && palette.accent === "system"
    && (palette.primaryButton === "monochrome" || !palette.primaryButton)
    && !palette.statusSuccess
    && !palette.statusWarning
    && !palette.statusError
    && !palette.statusInfo;

  if (isNativeClassic) {
    return {
      theme,
      resolvedAppearance,
      palette,
      isNativeClassic: true,
      variables: fontVars.rootVars,
      pluginVariables: fontVars.pluginVars,
      metaThemeColor: isDark ? "#1c1c1e" : "#ffffff",
    };
  }

  const borderStrength = palette.borderStrength ?? "normal";
  const ink = palette.textPrimary;

  const hairlineAlpha =
    borderStrength === "strong"
      ? (isDark ? 0.24 : 0.2)
      : borderStrength === "subtle"
        ? (isDark ? 0.06 : 0.05)
        : (isDark ? 0.095 : 0.075);

  const hairlineStrongAlpha =
    borderStrength === "strong"
      ? (isDark ? 0.42 : 0.36)
      : borderStrength === "subtle"
        ? (isDark ? 0.11 : 0.09)
        : (isDark ? 0.16 : 0.13);

  const hairline = hexWithAlpha(ink, hairlineAlpha);
  const hairlineStrong = hexWithAlpha(ink, hairlineStrongAlpha);

  const accentHex = normalizeHexColor(palette.accent);
  const accentCss = accentHex ?? `var(--desktop-accent, ${isDark ? "#64a9ff" : "#007aff"})`;

  let primaryBg: string;
  let primaryHover: string;
  let primaryFg: string;
  if (palette.primaryButton === "accent") {
    if (accentHex) {
      primaryBg = accentHex;
      primaryHover = mixHex(accentHex, isDark ? "#ffffff" : "#000000", 0.86);
      primaryFg = pickReadableForeground(accentHex);
    } else {
      primaryBg = "var(--keyline-accent)";
      primaryHover = `color-mix(in srgb, var(--keyline-accent) 88%, ${isDark ? "#ffffff" : "#000000"})`;
      primaryFg = "#ffffff";
    }
  } else if (palette.primaryButton && palette.primaryButton !== "monochrome") {
    const customBtn = normalizeHexColor(palette.primaryButton) ?? (isDark ? "#f1f2f5" : "#18191c");
    primaryBg = customBtn;
    primaryHover = mixHex(customBtn, isDark ? "#ffffff" : "#000000", 0.86);
    primaryFg = pickReadableForeground(customBtn);
  } else {
    primaryBg = isDark ? "#f1f2f5" : "#18191c";
    primaryHover = isDark ? "#ffffff" : "#2d3038";
    primaryFg = isDark ? "#141518" : "#ffffff";
  }

  const surfaceSubtle = mixHex(palette.canvas, palette.sidebar, 0.36);
  const dialogBg = isDark
    ? mixHex(palette.sidebar, palette.surface, 0.5)
    : mixHex(palette.canvas, "#ffffff", 0.7);
  const popoverBg = hexWithAlpha(
    isDark ? mixHex(palette.sidebar, palette.surface, 0.4) : palette.sidebar,
    isDark ? 0.96 : 0.95,
  );
  const editorSurface = isDark
    ? mixHex(palette.sidebar, palette.surface, 0.45)
    : mixHex(palette.canvas, "#ffffff", 0.58);
  const cardSurface = isDark
    ? mixHex(palette.canvas, palette.sidebar, 0.42)
    : mixHex(palette.canvas, palette.sidebar, 0.52);
  const switchTrack = mixHex(palette.surface, palette.textSecondary, isDark ? 0.36 : 0.28);

  const sidebarShadow = borderStrength === "strong"
    ? `0 0 0 1px ${hairlineStrong}`
    : isDark
      ? `0 4px 20px rgb(0 0 0 / 34%), 0 0 0 0.5px ${hairline}`
      : `0 2px 14px rgb(0 0 0 / 5.5%), 0 0 0 0.5px ${hairline}`;

  const statusVars: Record<string, string> = {};
  if (palette.statusSuccess) {
    statusVars["--keyline-status-success"] = palette.statusSuccess;
    statusVars["--keyline-status-success-dot"] = palette.statusSuccess;
    statusVars["--keyline-status-success-bg"] = hexWithAlpha(palette.statusSuccess, isDark ? 0.16 : 0.11);
  }
  if (palette.statusWarning) {
    statusVars["--keyline-status-warning"] = palette.statusWarning;
    statusVars["--keyline-status-warning-dot"] = palette.statusWarning;
    statusVars["--keyline-status-warning-bg"] = hexWithAlpha(palette.statusWarning, isDark ? 0.16 : 0.11);
  }
  if (palette.statusError) {
    statusVars["--keyline-status-error"] = palette.statusError;
    statusVars["--keyline-status-destructive"] = palette.statusError;
    statusVars["--keyline-destructive-fill"] = palette.statusError;
    statusVars["--keyline-status-error-dot"] = palette.statusError;
    statusVars["--keyline-status-error-bg"] = hexWithAlpha(palette.statusError, isDark ? 0.16 : 0.11);
    statusVars["--keyline-status-destructive-bg"] = hexWithAlpha(palette.statusError, isDark ? 0.16 : 0.11);
  }
  if (palette.statusInfo) {
    statusVars["--keyline-status-info"] = palette.statusInfo;
    statusVars["--keyline-status-info-dot"] = palette.statusInfo;
    statusVars["--keyline-status-info-bg"] = hexWithAlpha(palette.statusInfo, isDark ? 0.16 : 0.11);
  }

  const basePluginVariables: Record<string, string> = {
    "--keyline-text-primary": palette.textPrimary,
    "--keyline-text-secondary": palette.textSecondary,
    "--keyline-surface-canvas": palette.canvas,
    "--keyline-surface-sidebar": palette.sidebar,
    "--keyline-surface-editor": editorSurface,
    "--keyline-surface-control": palette.surface,
    "--keyline-surface-input": palette.surface,
    "--keyline-surface-card": cardSurface,
    "--keyline-surface-popover": popoverBg,
    "--keyline-surface-dialog": dialogBg,
    "--keyline-surface-border": hairline,
    "--keyline-dialog-border": hairlineStrong,
    "--keyline-switch-track": switchTrack,
    "--keyline-state-hover": hexWithAlpha(ink, isDark ? 0.08 : 0.055),
    "--keyline-state-selected": hexWithAlpha(ink, isDark ? 0.13 : 0.085),
    "--keyline-state-focus": hexWithAlpha(ink, isDark ? 0.19 : 0.14),
    "--keyline-accent": accentCss,
    "--keyline-focus-ring": "var(--keyline-accent)",
    "--keyline-text-selection": "color-mix(in srgb, var(--keyline-accent) 28%, transparent)",
    ...statusVars,
  };

  const pluginVariables: Record<string, string> = {
    ...basePluginVariables,
    ...fontVars.pluginVars,
  };

  const variables: Record<string, string> = {
    ...basePluginVariables,
    ...fontVars.rootVars,

    // Workspace & Command Desk (--pp-*)
    "--pp-window-bg": palette.canvas,
    "--pp-onboarding-bg": palette.sidebar,
    "--pp-sidebar-bg": palette.sidebar,
    "--pp-sidebar-shadow": sidebarShadow,
    "--pp-paper-bg": palette.canvas,
    "--pp-paper-rail-bg": palette.canvas,
    "--pp-hairline": hairline,
    "--pp-hairline-strong": hairlineStrong,
    "--pp-surface-strong": isDark ? palette.sidebar : palette.canvas,
    "--pp-surface-subtle": surfaceSubtle,
    "--pp-surface-control": palette.surface,
    "--pp-nav-hover-bg": hexWithAlpha(ink, isDark ? 0.055 : 0.04),
    "--pp-nav-active-bg": hexWithAlpha(ink, isDark ? 0.105 : 0.075),
    "--pp-sidebar-cta-bg": hexWithAlpha(ink, isDark ? 0.075 : 0.05),
    "--pp-sidebar-cta-hover": hexWithAlpha(ink, isDark ? 0.12 : 0.085),
    "--pp-row-hover": hexWithAlpha(ink, isDark ? 0.04 : 0.03),
    "--pp-row-selected": hexWithAlpha(ink, isDark ? 0.075 : 0.055),
    "--pp-accent-soft": `color-mix(in srgb, var(--keyline-accent) ${isDark ? 18 : 11}%, transparent)`,
    "--pp-glass-ink-muted": `color-mix(in srgb, var(--keyline-text-primary) ${isDark ? 68 : 70}%, transparent)`,
    "--pp-ink-faint": `color-mix(in srgb, var(--keyline-text-primary) ${isDark ? 54 : 65}%, transparent)`,
    "--pp-primary-bg": primaryBg,
    "--pp-primary-hover": primaryHover,
    "--pp-accent-fg": primaryFg,
    "--pp-badge-bg": primaryBg,
    "--pp-badge-fg": primaryFg,

    // Management / Settings window (--settings-*)
    "--settings-canvas": palette.canvas,
    "--settings-sidebar": palette.sidebar,
    "--settings-separator": hairline,

    // Quick Dispatch Launcher (--dl-*)
    "--dl-surface": palette.canvas,
    "--dl-footer-bg": palette.sidebar,
    "--dl-subtle-bg": surfaceSubtle,
    "--dl-control-bg": palette.surface,
    "--dl-track-bg": hexWithAlpha(ink, isDark ? 0.08 : 0.055),
    "--dl-tab-active-bg": isDark ? mixHex(palette.surface, "#ffffff", 0.9) : palette.canvas,
    "--dl-hover-bg": hexWithAlpha(ink, isDark ? 0.065 : 0.045),
    "--dl-row-selected": hexWithAlpha(ink, isDark ? 0.095 : 0.065),
    "--dl-hairline": hairline,
    "--dl-hairline-strong": hairlineStrong,
    "--dl-ink": palette.textPrimary,
    "--dl-ink-secondary": palette.textSecondary,
    "--dl-ink-faint": hexWithAlpha(ink, isDark ? 0.54 : 0.65),
    "--dl-primary-bg": primaryBg,
    "--dl-primary-hover": primaryHover,
    "--dl-primary-fg": primaryFg,
    "--dl-kbd-bg": isDark ? palette.surface : palette.canvas,

    // Context Panel (--ctx-*)
    "--ctx-surface": hexWithAlpha(palette.canvas, 0.93),
    "--ctx-surface-subtle": hexWithAlpha(ink, isDark ? 0.065 : 0.045),
    "--ctx-tile-bg": hexWithAlpha(ink, isDark ? 0.075 : 0.05),
    "--ctx-tile-hover": hexWithAlpha(ink, isDark ? 0.13 : 0.095),
    "--ctx-row-hover": hexWithAlpha(ink, isDark ? 0.09 : 0.065),
    "--ctx-hairline": hairline,
    "--ctx-hairline-strong": hairlineStrong,
    "--ctx-ink": palette.textPrimary,
    "--ctx-ink-secondary": palette.textSecondary,
    "--ctx-ink-faint": hexWithAlpha(ink, isDark ? 0.54 : 0.65),
    "--ctx-primary-bg": primaryBg,
    "--ctx-primary-hover": primaryHover,
    "--ctx-primary-fg": primaryFg,

    // Fallback base window chrome
    "--desktop-fallback": palette.sidebar,
  };

  return {
    theme,
    resolvedAppearance,
    palette,
    isNativeClassic: false,
    variables,
    pluginVariables,
    metaThemeColor: palette.canvas,
  };
}

/**
 * List of every CSS custom property that the theme engine may write to :root.
 * Used to cleanly remove properties when switching back to Native Classic.
 */
export const MANAGED_THEME_CSS_VARS: readonly string[] = Object.keys(
  compileThemeCssVariables(
    {
      ...BUILTIN_THEMES[1],
      light: {
        ...BUILTIN_THEMES[1].light,
        statusSuccess: "#22c55e",
        statusWarning: "#f59e0b",
        statusError: "#ef4444",
        statusInfo: "#3b82f6",
      },
    },
    "light",
    1.1,
  ).variables,
).filter((name) => !Object.prototype.hasOwnProperty.call(BASE_FONT_SIZE_TOKENS, name));
