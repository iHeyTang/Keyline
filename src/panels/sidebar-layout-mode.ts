import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MatterSummary, TaskProject } from "../../packages/agent/protocol.ts";
import { CONVERSATION_STREAM_MIN_WIDTH } from "./pane-layout";

export type SidebarLayoutMode = "auto" | "single" | "dual";
export type ResolvedSidebarLayoutMode = "single" | "dual";

export const DEFAULT_SIDEBAR_LAYOUT_MODE: SidebarLayoutMode = "auto";
export const SIDEBAR_LAYOUT_MODE_STORAGE_KEY = "keyline.workspace.sidebarLayoutMode";
export const SIDEBAR_LAYOUT_MODE_SYNC_EVENT = "keyline:sidebar-layout-mode";

/**
 * Window width threshold (px) at or above which `auto` mode resolves to `dual`
 * sidebars. Uses hysteresis (`AUTO_SIDEBAR_HYSTERESIS_PX`) when narrowing so
 * resizing near the boundary never flickers between layouts.
 */
export const AUTO_SIDEBAR_DUAL_MIN_WIDTH = 1200;
export const AUTO_SIDEBAR_HYSTERESIS_PX = 40;

export const UNIFIED_SIDEBAR_WIDTH_STORAGE_KEY = "keyline.workspace.unifiedSidebarWidth";
export const UNIFIED_SIDEBAR_OPEN_STORAGE_KEY = "keyline.workspace.unifiedSidebarOpen";
export const UNIFIED_SIDEBAR_EXPANDED_SPACES_STORAGE_KEY = "keyline.workspace.unifiedExpandedSpaces";

export const UNIFIED_SIDEBAR_DEFAULT_WIDTH = 268;
export const UNIFIED_SIDEBAR_MIN_WIDTH = 220;
export const UNIFIED_SIDEBAR_MAX_WIDTH = 380;
export const UNIFIED_SIDEBAR_RIGHT_DRAWER_MIN_WIDTH = 280;
export const UNIFIED_SIDEBAR_AUTO_YIELD_MIN_WIDTH =
  UNIFIED_SIDEBAR_MIN_WIDTH + CONVERSATION_STREAM_MIN_WIDTH + UNIFIED_SIDEBAR_RIGHT_DRAWER_MIN_WIDTH;

export function parseSidebarLayoutMode(raw: unknown): SidebarLayoutMode {
  return raw === "auto" || raw === "dual" || raw === "single"
    ? raw
    : DEFAULT_SIDEBAR_LAYOUT_MODE;
}

export function nextSidebarLayoutMode(mode: SidebarLayoutMode): SidebarLayoutMode {
  if (mode === "auto") return "single";
  if (mode === "single") return "dual";
  return "auto";
}

export function resolveSidebarLayoutMode(
  mode: SidebarLayoutMode,
  containerWidth: number,
  previousResolved?: ResolvedSidebarLayoutMode,
): ResolvedSidebarLayoutMode {
  if (mode === "single" || mode === "dual") return mode;
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return previousResolved ?? "single";
  }
  if (previousResolved === "dual") {
    return containerWidth < AUTO_SIDEBAR_DUAL_MIN_WIDTH - AUTO_SIDEBAR_HYSTERESIS_PX
      ? "single"
      : "dual";
  }
  return containerWidth >= AUTO_SIDEBAR_DUAL_MIN_WIDTH ? "dual" : "single";
}

export function useResolvedSidebarLayoutMode(
  mode: SidebarLayoutMode,
  containerWidth: number,
): ResolvedSidebarLayoutMode {
  const prevRef = useRef<ResolvedSidebarLayoutMode | undefined>(undefined);
  const effectiveWidth = Number.isFinite(containerWidth) && containerWidth > 0
    ? containerWidth
    : (prevRef.current === undefined && typeof window !== "undefined" ? window.innerWidth : 0);
  const resolved = resolveSidebarLayoutMode(mode, effectiveWidth, prevRef.current);
  useEffect(() => {
    prevRef.current = resolved;
  }, [resolved]);
  return resolved;
}

export function readSidebarLayoutMode(): SidebarLayoutMode {
  if (typeof localStorage === "undefined") return DEFAULT_SIDEBAR_LAYOUT_MODE;
  try {
    return parseSidebarLayoutMode(localStorage.getItem(SIDEBAR_LAYOUT_MODE_STORAGE_KEY));
  } catch {
    return DEFAULT_SIDEBAR_LAYOUT_MODE;
  }
}

export function writeSidebarLayoutMode(mode: SidebarLayoutMode): void {
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(SIDEBAR_LAYOUT_MODE_STORAGE_KEY, mode);
    } catch {
      /* ignore storage quota / private mode errors */
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<{ mode: SidebarLayoutMode }>(SIDEBAR_LAYOUT_MODE_SYNC_EVENT, {
      detail: { mode },
    }));
  }
}

export function useSidebarLayoutMode(): {
  mode: SidebarLayoutMode;
  setMode: (next: SidebarLayoutMode) => void;
  toggleMode: () => void;
} {
  const [mode, setModeState] = useState<SidebarLayoutMode>(() => readSidebarLayoutMode());
  const modeRef = useRef<SidebarLayoutMode>(mode);
  modeRef.current = mode;

  const setMode = useCallback((next: SidebarLayoutMode) => {
    const resolved = parseSidebarLayoutMode(next);
    modeRef.current = resolved;
    setModeState(resolved);
    writeSidebarLayoutMode(resolved);
  }, []);

  const toggleMode = useCallback(() => {
    const next = nextSidebarLayoutMode(modeRef.current);
    modeRef.current = next;
    setModeState(next);
    writeSidebarLayoutMode(next);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ mode?: SidebarLayoutMode }>).detail;
      if (!detail?.mode) return;
      const resolved = parseSidebarLayoutMode(detail.mode);
      setModeState((curr) => (curr === resolved ? curr : resolved));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SIDEBAR_LAYOUT_MODE_STORAGE_KEY) return;
      const resolved = parseSidebarLayoutMode(event.newValue);
      setModeState((curr) => (curr === resolved ? curr : resolved));
    };
    window.addEventListener(SIDEBAR_LAYOUT_MODE_SYNC_EVENT, onSync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SIDEBAR_LAYOUT_MODE_SYNC_EVENT, onSync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return useMemo(() => ({ mode, setMode, toggleMode }), [mode, setMode, toggleMode]);
}

export function clampUnifiedSidebarWidth(
  width: number,
  minWidth = UNIFIED_SIDEBAR_MIN_WIDTH,
  maxWidth = UNIFIED_SIDEBAR_MAX_WIDTH,
): number {
  if (!Number.isFinite(width)) return UNIFIED_SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.max(minWidth, Math.min(maxWidth, width)));
}

export function readUnifiedSidebarWidth(): number {
  if (typeof localStorage === "undefined") return UNIFIED_SIDEBAR_DEFAULT_WIDTH;
  try {
    const saved = Number(localStorage.getItem(UNIFIED_SIDEBAR_WIDTH_STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= UNIFIED_SIDEBAR_MIN_WIDTH && saved <= UNIFIED_SIDEBAR_MAX_WIDTH) {
      return Math.round(saved);
    }
  } catch {
    /* ignore */
  }
  return UNIFIED_SIDEBAR_DEFAULT_WIDTH;
}

export function writeUnifiedSidebarWidth(width: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(UNIFIED_SIDEBAR_WIDTH_STORAGE_KEY, String(clampUnifiedSidebarWidth(width)));
  } catch {
    /* ignore */
  }
}

export function readUnifiedSidebarOpen(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    const saved = localStorage.getItem(UNIFIED_SIDEBAR_OPEN_STORAGE_KEY);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    /* ignore */
  }
  return true;
}

export function writeUnifiedSidebarOpen(open: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(UNIFIED_SIDEBAR_OPEN_STORAGE_KEY, open ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function readExpandedSpaceMap(): Record<string, boolean> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(UNIFIED_SIDEBAR_EXPANDED_SPACES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === "boolean") out[key] = val;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeExpandedSpaceMap(map: Record<string, boolean>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(UNIFIED_SIDEBAR_EXPANDED_SPACES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

export interface UnifiedSidebarWidthBudgetInput {
  containerWidth: number;
  desiredWidth: number;
  rightSidebarOpen: boolean;
  centerMin?: number;
  rightMin?: number;
  minWidth?: number;
  maxWidth?: number;
}

export interface UnifiedSidebarWidthBudget {
  width: number;
  maxWidth: number;
  shouldAutoYield: boolean;
}

/**
 * Coordinates the single-sidebar width against the live window width and right
 * extension drawer so the primary conversation stream always keeps at least
 * `centerMin` pixels. On very narrow windows where left + center + right cannot
 * coexist, signals `shouldAutoYield` so the left sidebar yields temporarily
 * until the right drawer closes.
 */
export function computeUnifiedSidebarWidthBudget({
  containerWidth,
  desiredWidth,
  rightSidebarOpen,
  centerMin = CONVERSATION_STREAM_MIN_WIDTH,
  rightMin = UNIFIED_SIDEBAR_RIGHT_DRAWER_MIN_WIDTH,
  minWidth = UNIFIED_SIDEBAR_MIN_WIDTH,
  maxWidth = UNIFIED_SIDEBAR_MAX_WIDTH,
}: UnifiedSidebarWidthBudgetInput): UnifiedSidebarWidthBudget {
  const clampedDesired = clampUnifiedSidebarWidth(desiredWidth, minWidth, maxWidth);
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      width: clampedDesired,
      maxWidth,
      shouldAutoYield: false,
    };
  }

  const reserved = centerMin + (rightSidebarOpen ? rightMin : 0);
  const available = Math.round(containerWidth - reserved);
  const shouldAutoYield = rightSidebarOpen && available < minWidth;
  const effectiveMax = Math.round(Math.max(minWidth, Math.min(maxWidth, available)));
  const effectiveWidth = available >= minWidth
    ? Math.round(Math.max(minWidth, Math.min(effectiveMax, clampedDesired)))
    : minWidth;

  return {
    width: effectiveWidth,
    maxWidth: effectiveMax,
    shouldAutoYield,
  };
}

export interface UnifiedSpaceTaskBucket {
  active: MatterSummary[];
  waiting: MatterSummary[];
  closed: MatterSummary[];
}

export interface UnifiedSidebarTaskPartitions {
  unassigned: UnifiedSpaceTaskBucket;
  byProjectId: Map<string, UnifiedSpaceTaskBucket>;
}

function createEmptyBucket(): UnifiedSpaceTaskBucket {
  return { active: [], waiting: [], closed: [] };
}

export function partitionMattersForUnifiedTree({
  projects,
  primaryActiveMatters,
  waitingMatters,
  closedMatters,
}: {
  projects: readonly TaskProject[];
  primaryActiveMatters: readonly MatterSummary[];
  waitingMatters: readonly MatterSummary[];
  closedMatters: readonly MatterSummary[];
}): UnifiedSidebarTaskPartitions {
  const validProjectIds = new Set(projects.map((p) => p.id));
  const byProjectId = new Map<string, UnifiedSpaceTaskBucket>();
  for (const project of projects) {
    byProjectId.set(project.id, createEmptyBucket());
  }
  const unassigned = createEmptyBucket();

  const bucketFor = (matter: MatterSummary): UnifiedSpaceTaskBucket => {
    const pid = matter.task.projectId;
    if (pid && validProjectIds.has(pid)) {
      return byProjectId.get(pid) ?? unassigned;
    }
    return unassigned;
  };

  for (const m of primaryActiveMatters) bucketFor(m).active.push(m);
  for (const m of waitingMatters) bucketFor(m).waiting.push(m);
  for (const m of closedMatters) bucketFor(m).closed.push(m);

  return { unassigned, byProjectId };
}

export function resolveUnifiedSpaceExpanded({
  projectId,
  overrideMap,
  isSearching,
  totalMatchesInSpace,
  containsSelectedMatter,
  isSelectedSpaceStage,
  defaultExpandedProjectId,
}: {
  projectId: string;
  overrideMap: Readonly<Record<string, boolean>>;
  isSearching: boolean;
  totalMatchesInSpace: number;
  containsSelectedMatter: boolean;
  isSelectedSpaceStage: boolean;
  defaultExpandedProjectId: string | null;
}): boolean {
  if (isSearching) {
    return totalMatchesInSpace > 0;
  }
  if (typeof overrideMap[projectId] === "boolean") {
    return overrideMap[projectId];
  }
  if (containsSelectedMatter || isSelectedSpaceStage) {
    return true;
  }
  return defaultExpandedProjectId === projectId;
}
