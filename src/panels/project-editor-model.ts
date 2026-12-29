import { tr } from "../shared/i18n.ts";

export interface ProjectColorSwatch {
  readonly hex: string;
  readonly label: string;
}

export const DEFAULT_PROJECT_COLOR = "#2563eb";

interface ProjectColorSpec {
  readonly hex: string;
  readonly zh: string;
  readonly en: string;
}

const PROJECT_COLOR_SPECS: readonly ProjectColorSpec[] = [
  { hex: "#dc2626", zh: "绯红", en: "Crimson" },
  { hex: "#ea580c", zh: "橘橙", en: "Orange" },
  { hex: "#b45309", zh: "琥珀", en: "Amber" },
  { hex: "#ca8a04", zh: "姜黄", en: "Gold" },
  { hex: "#16a34a", zh: "翠绿", en: "Emerald" },
  { hex: "#0f766e", zh: "青黛", en: "Teal" },
  { hex: "#0284c7", zh: "天蓝", en: "Sky Blue" },
  { hex: "#2563eb", zh: "钴蓝", en: "Cobalt" },
  { hex: "#4f46e5", zh: "靛蓝", en: "Indigo" },
  { hex: "#6d28d9", zh: "靛紫", en: "Violet" },
  { hex: "#a21caf", zh: "梅紫", en: "Plum" },
  { hex: "#db2777", zh: "玫红", en: "Rose" },
  { hex: "#64748b", zh: "雾灰", en: "Mist Gray" },
  { hex: "#334155", zh: "石板", en: "Slate" },
  { hex: "#18191c", zh: "墨黑", en: "Ink Black" },
] as const;

/**
 * 15 curated macOS-inspired project hues (plus 1 custom color wheel slot = 8x2 grid).
 * Preserves all 6 original ORG_COLORS values so existing projects stay highlighted.
 */
export const PROJECT_COLORS: readonly ProjectColorSwatch[] = PROJECT_COLOR_SPECS.map((spec) => ({
  hex: spec.hex,
  get label(): string {
    return tr(spec.zh, spec.en);
  },
}));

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

export function formatPeerNodeOsLabel(os?: string): string {
  const norm = (os ?? "").trim().toLowerCase();
  if (norm === "darwin" || norm === "macos") return "macOS";
  if (norm === "win32" || norm === "windows") return "Windows";
  if (norm === "linux") return "Linux";
  return os?.trim() || "Unknown";
}

export function hasMultiDeviceSpacePeers(
  peerNodes: readonly { isCurrentDevice?: boolean }[],
): boolean {
  return peerNodes.some((node) => !node.isCurrentDevice);
}

export function summarizeToolchainTags(
  toolchains?: readonly string[],
  maxVisible = 4,
): { visible: string[]; overflow: number } {
  const clean = (toolchains ?? [])
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.trim());
  const limit = Math.max(1, maxVisible);
  return {
    visible: clean.slice(0, limit),
    overflow: Math.max(0, clean.length - limit),
  };
}

export function canToggleLocalRemoteExec(localCwd: string): boolean {
  return localCwd.trim().length > 0;
}

export function formatSpacePeerSummaryLabel(input: {
  peerNodes: readonly { isCurrentDevice?: boolean; online?: boolean }[];
  queuedCount: number;
  auditCount: number;
}): string {
  const parts: string[] = [];
  if (hasMultiDeviceSpacePeers(input.peerNodes)) {
    const onlineCount = input.peerNodes.filter((n) => n.online).length;
    parts.push(
      tr(
        `${input.peerNodes.length} 台设备（${onlineCount} 在线）`,
        `${input.peerNodes.length} devices (${onlineCount} online)`,
      ),
    );
  }
  if (input.queuedCount > 0) {
    parts.push(tr(`${input.queuedCount} 排队`, `${input.queuedCount} queued`));
  }
  if (input.auditCount > 0) {
    parts.push(tr(`${input.auditCount} 条审计`, `${input.auditCount} audit`));
  }
  return parts.join(" · ");
}

export function formatPeerQueueStatusLabel(status: string): string {
  switch (status) {
    case "queued":
      return tr("等待上线", "Queued");
    case "dispatching":
    case "running":
      return tr("执行中", "Running");
    case "completed":
      return tr("已完成", "Completed");
    case "failed":
      return tr("失败", "Failed");
    case "cancelled":
      return tr("已取消", "Cancelled");
    case "expired":
      return tr("已过期", "Expired");
    default:
      return status;
  }
}

export function formatPeerAuditVerdictLabel(verdict: string): string {
  switch (verdict) {
    case "allowed":
      return tr("已放行", "Allowed");
    case "approved":
      return tr("已审批", "Approved");
    case "denied_signature":
      return tr("验签拦截", "Bad signature");
    case "denied_auth":
      return tr("未授权", "Unauthorized");
    case "denied_path":
      return tr("越界拦截", "Path blocked");
    case "denied_policy":
      return tr("策略拦截", "Policy blocked");
    case "denied_approval":
      return tr("审批拒绝", "Rejected");
    case "aborted":
      return tr("已熔断", "Aborted");
    default:
      return tr("异常", "Error");
  }
}
