import { fileExtension } from "./artifact-preview-model.ts";

export interface FileOpenApp {
  id: string;
  name: string;
  bundleId?: string | null;
  icon?: string | null;
  isDefault: boolean;
}

export interface FileOpenAppsResult {
  apps: FileOpenApp[];
  fileManagerIcon: string | null;
}

export interface WorkspaceOpenAppsHint {
  scope: string;
  agentId?: string | null;
  taskId?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  rootKey?: string | null;
  rootPath?: string | null;
  relativePath: string;
}

export interface PopoverRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface PopoverPosition {
  top: number;
  left: number;
  maxHeight: number;
  placement: "up" | "down";
}

export type PrimaryOpenActionMode = "system" | "preview" | "save";

export function normalizeMimeHint(mimeType?: string | null): string {
  const clean = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean || clean === "application/octet-stream") return "";
  return clean;
}

export function openAppsCacheKey(
  fileName: string,
  mimeType?: string | null,
  workspaceHint?: WorkspaceOpenAppsHint | null,
): string {
  const ext = fileExtension(fileName);
  const mime = normalizeMimeHint(mimeType);
  if (workspaceHint && workspaceHint.relativePath) {
    return [
      "ws",
      workspaceHint.scope,
      workspaceHint.agentId ?? "",
      workspaceHint.taskId ?? "",
      workspaceHint.orgId ?? "",
      workspaceHint.projectId ?? "",
      workspaceHint.rootKey ?? "",
      workspaceHint.rootPath ?? "",
      workspaceHint.relativePath,
    ].join("|");
  }
  return `ext:${ext || "_"}|mime:${mime || "_"}`;
}

export function extensionOpenAppsCacheKey(
  fileName: string,
  mimeType?: string | null,
): string {
  const ext = fileExtension(fileName);
  const mime = normalizeMimeHint(mimeType);
  return `ext:${ext || "_"}|mime:${mime || "_"}`;
}

export function normalizeOpenAppsResponse(raw: unknown): FileOpenAppsResult {
  if (!raw || typeof raw !== "object") {
    return { apps: [], fileManagerIcon: null };
  }
  const obj = raw as { apps?: unknown; fileManagerIcon?: unknown };
  const fileManagerIcon = typeof obj.fileManagerIcon === "string" && obj.fileManagerIcon.startsWith("data:image/")
    ? obj.fileManagerIcon
    : null;
  if (!Array.isArray(obj.apps)) {
    return { apps: [], fileManagerIcon };
  }
  const seen = new Set<string>();
  const normalized: FileOpenApp[] = [];
  for (const item of obj.apps) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!id || !name) continue;
    const dedupeKey = id.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const bundleId = typeof rec.bundleId === "string" && rec.bundleId.trim() ? rec.bundleId.trim() : null;
    const icon = typeof rec.icon === "string" && rec.icon.startsWith("data:image/") ? rec.icon : null;
    normalized.push({
      id,
      name,
      bundleId,
      icon,
      isDefault: Boolean(rec.isDefault),
    });
  }
  const defaultIdx = normalized.findIndex((app) => app.isDefault);
  if (defaultIdx > 0) {
    const [def] = normalized.splice(defaultIdx, 1);
    normalized.unshift(def!);
  }
  return { apps: normalized, fileManagerIcon };
}

export function resolvePrimaryActionMode(options: {
  canOpenExternally: boolean;
  isDesktop: boolean;
  hasOpenDefault: boolean;
  hasPreviewFallback: boolean;
  hasSaveCopy: boolean;
}): PrimaryOpenActionMode {
  if (options.isDesktop && options.canOpenExternally && options.hasOpenDefault) {
    return "system";
  }
  if (options.hasPreviewFallback) {
    return "preview";
  }
  if (options.hasSaveCopy) {
    return "save";
  }
  return "system";
}

export function computePopoverPosition(
  anchor: PopoverRect,
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
  options?: { gap?: number; margin?: number; preferUp?: boolean },
): PopoverPosition {
  const gap = options?.gap ?? 8;
  const margin = options?.margin ?? 10;
  const preferUp = options?.preferUp ?? true;

  const width = Math.max(180, Math.min(menu.width, Math.max(180, viewport.width - margin * 2)));
  const desiredHeight = Math.max(48, menu.height);

  const spaceAbove = Math.max(0, anchor.top - gap - margin);
  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - gap - margin);

  let placement: "up" | "down";
  if (preferUp) {
    placement = spaceAbove >= desiredHeight || spaceAbove >= spaceBelow ? "up" : "down";
  } else {
    placement = spaceBelow >= desiredHeight || spaceBelow >= spaceAbove ? "down" : "up";
  }

  const availableVertical = placement === "up" ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(120, Math.min(340, Math.floor(availableVertical)));
  const renderedHeight = Math.min(desiredHeight, maxHeight);

  const rawTop = placement === "up"
    ? anchor.top - gap - renderedHeight
    : anchor.bottom + gap;
  const top = Math.max(margin, Math.min(rawTop, Math.max(margin, viewport.height - margin - renderedHeight)));

  const rawLeft = anchor.right - width;
  const left = Math.max(margin, Math.min(rawLeft, Math.max(margin, viewport.width - margin - width)));

  return {
    top: Math.round(top),
    left: Math.round(left),
    maxHeight,
    placement,
  };
}

export function getNextMenuFocusIndex(
  current: number,
  key: "ArrowDown" | "ArrowUp" | "Home" | "End",
  count: number,
): number {
  if (count <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") {
    return current < 0 ? 0 : (current + 1) % count;
  }
  return current <= 0 ? count - 1 : current - 1;
}
