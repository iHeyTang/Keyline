export interface ProjectColorSwatch {
  readonly hex: string;
  readonly label: string;
}

export const DEFAULT_PROJECT_COLOR = "#2563eb";

/**
 * 15 curated macOS-inspired project hues (plus 1 custom color wheel slot = 8x2 grid).
 * Preserves all 6 original ORG_COLORS values so existing projects stay highlighted.
 */
export const PROJECT_COLORS: readonly ProjectColorSwatch[] = [
  { hex: "#dc2626", label: "绯红" },
  { hex: "#ea580c", label: "橘橙" },
  { hex: "#b45309", label: "琥珀" },
  { hex: "#ca8a04", label: "姜黄" },
  { hex: "#16a34a", label: "翠绿" },
  { hex: "#0f766e", label: "青黛" },
  { hex: "#0284c7", label: "天蓝" },
  { hex: "#2563eb", label: "钴蓝" },
  { hex: "#4f46e5", label: "靛蓝" },
  { hex: "#6d28d9", label: "靛紫" },
  { hex: "#a21caf", label: "梅紫" },
  { hex: "#db2777", label: "玫红" },
  { hex: "#64748b", label: "雾灰" },
  { hex: "#334155", label: "石板" },
  { hex: "#18191c", label: "墨黑" },
] as const;

const AUTO_PROJECT_COLOR_ORDER: readonly string[] = [
  "#2563eb",
  "#0f766e",
  "#6d28d9",
  "#ea580c",
  "#16a34a",
  "#db2777",
  "#0284c7",
  "#b45309",
  "#4f46e5",
  "#dc2626",
  "#a21caf",
  "#ca8a04",
  "#64748b",
  "#334155",
  "#18191c",
];

const PROJECT_COLOR_SET = new Set(PROJECT_COLORS.map((swatch) => swatch.hex));

export function normalizeProjectColor(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return /^#[0-9a-f]{6}$/.test(trimmed) ? trimmed : DEFAULT_PROJECT_COLOR;
}

export function isPresetProjectColor(color: string | null | undefined): boolean {
  return PROJECT_COLOR_SET.has(normalizeProjectColor(color));
}

export function pickNextProjectColor(existingColors: readonly (string | null | undefined)[] = []): string {
  const counts = new Map<string, number>();
  for (const hex of AUTO_PROJECT_COLOR_ORDER) {
    counts.set(hex, 0);
  }
  for (const raw of existingColors) {
    const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (counts.has(normalized)) {
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }
  let bestHex = DEFAULT_PROJECT_COLOR;
  let bestCount = Number.POSITIVE_INFINITY;
  for (const hex of AUTO_PROJECT_COLOR_ORDER) {
    const count = counts.get(hex) ?? 0;
    if (count < bestCount) {
      bestCount = count;
      bestHex = hex;
      if (count === 0) break;
    }
  }
  return bestHex;
}

export function extractFolderBaseName(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "~" || /^[a-zA-Z]:$/.test(trimmed)) return "";
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1]?.trim() ?? "";
  if (!last || last === "~" || last === "." || last === ".." || /^[a-zA-Z]:$/.test(last)) {
    return "";
  }
  return last.slice(0, 80);
}

export function resolveAutoProjectName(params: {
  currentName: string;
  lastAutoName: string | null;
  nextPath: string;
  isEditing: boolean;
  requireSeparator?: boolean;
}): {
  nextName: string;
  nextAutoName: string | null;
  didAutoFill: boolean;
} {
  const { currentName, lastAutoName, nextPath, isEditing, requireSeparator = false } = params;
  if (isEditing) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  const canReplace = !currentName.trim() || (lastAutoName !== null && currentName === lastAutoName);
  if (!canReplace) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  if (!nextPath.trim()) {
    return {
      nextName: lastAutoName !== null && currentName === lastAutoName ? "" : currentName,
      nextAutoName: null,
      didAutoFill: false,
    };
  }
  if (requireSeparator && !/[\\/]/.test(nextPath)) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  const derived = extractFolderBaseName(nextPath);
  if (!derived) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  return {
    nextName: derived,
    nextAutoName: derived,
    didAutoFill: derived !== currentName,
  };
}

export function isProjectDeleteNameMatched(input: string, projectName: string): boolean {
  const expected = projectName.trim();
  return expected.length > 0 && input.trim() === expected;
}

export function shortProjectDirLabel(fullPath: string): string {
  const normalized = fullPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) {
    return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return fullPath;
}
