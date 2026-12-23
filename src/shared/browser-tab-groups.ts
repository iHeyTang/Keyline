import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export const BROWSER_TAB_GROUPS_STORAGE_KEY = "keyline.browser.tabGroups.v1";
const GROUP_COLOR_COUNT = 8;

export interface BrowserTabGroupColorOption {
  index: number;
  color: string;
  labelZh: string;
  labelEn: string;
}

export const BROWSER_TAB_GROUP_COLORS: readonly BrowserTabGroupColorOption[] = [
  { index: 0, color: "#0a84ff", labelZh: "蓝色", labelEn: "Blue" },
  { index: 1, color: "#5e5ce6", labelZh: "靛蓝", labelEn: "Indigo" },
  { index: 2, color: "#bf5af2", labelZh: "紫色", labelEn: "Purple" },
  { index: 3, color: "#ff375f", labelZh: "粉红", labelEn: "Pink" },
  { index: 4, color: "#ff9f0a", labelZh: "橙色", labelEn: "Orange" },
  { index: 5, color: "#30b0c7", labelZh: "青色", labelEn: "Teal" },
  { index: 6, color: "#30d158", labelZh: "绿色", labelEn: "Green" },
  { index: 7, color: "#ac8e68", labelZh: "棕色", labelEn: "Brown" },
];

export interface ManualBrowserTabGroup {
  id: string;
  title: string;
  colorIndex: number;
  collapsed: boolean;
  tabIds: string[];
  createdAt: number;
}

export interface ScopeGroupOverride {
  collapsed?: boolean;
  title?: string;
  colorIndex?: number;
}

export interface BrowserTabGroupsState {
  manualGroups: ManualBrowserTabGroup[];
  scopeOverrides: Record<string, ScopeGroupOverride>;
}

export interface SidebarScopeDescriptor {
  groupId: string;
  scopeKind: "task" | "channel" | "agent";
  rawScopeKey?: string;
  taskId?: string;
  channelId?: string;
  agentId?: string;
  defaultTitle: string;
  defaultColorIndex: number;
}

export interface ResolvedBrowserTabGroup {
  id: string;
  kind: "manual" | "scope";
  scopeKind?: "task" | "channel" | "agent";
  rawScopeKey?: string;
  taskId?: string;
  channelId?: string;
  agentId?: string;
  title: string;
  colorIndex: number;
  collapsed: boolean;
  tabs: BrowserTabSnapshot[];
  hasAwaitingTakeover: boolean;
  hasActiveAgent: boolean;
}

export type BrowserTabStripItem =
  | { kind: "tab"; tab: BrowserTabSnapshot }
  | { kind: "group"; group: ResolvedBrowserTabGroup };

type Listener = (state: BrowserTabGroupsState) => void;

const listeners = new Set<Listener>();
let stateCache: BrowserTabGroupsState | null = null;
let groupSeq = 1;

export function normalizeGroupColorIndex(value: unknown, fallback = 0): number {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return ((num % GROUP_COLOR_COUNT) + GROUP_COLOR_COUNT) % GROUP_COLOR_COUNT;
}

export function hashTabGroupColor(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % GROUP_COLOR_COUNT;
}

function sanitizeTitle(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  return raw.trim().slice(0, 60) || fallback;
}

function cloneState(state: BrowserTabGroupsState): BrowserTabGroupsState {
  return {
    manualGroups: state.manualGroups.map((g) => ({ ...g, tabIds: [...g.tabIds] })),
    scopeOverrides: Object.fromEntries(
      Object.entries(state.scopeOverrides).map(([k, v]) => [k, { ...v }]),
    ),
  };
}

function readPersistedManualGroups(): ManualBrowserTabGroup[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage?.getItem(BROWSER_TAB_GROUPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { manualGroups?: unknown };
    if (!parsed || !Array.isArray(parsed.manualGroups)) return [];
    const seenGroupIds = new Set<string>();
    const seenTabIds = new Set<string>();
    const groups: ManualBrowserTabGroup[] = [];
    for (const item of parsed.manualGroups) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id.startsWith("manual:") ? rec.id.trim().slice(0, 80) : "";
      if (!id || seenGroupIds.has(id)) continue;
      const rawTabs = Array.isArray(rec.tabIds) ? rec.tabIds : [];
      const tabIds: string[] = [];
      for (const tid of rawTabs) {
        if (typeof tid !== "string") continue;
        const clean = tid.trim();
        if (!clean || seenTabIds.has(clean)) continue;
        seenTabIds.add(clean);
        tabIds.push(clean);
      }
      if (tabIds.length === 0) continue;
      seenGroupIds.add(id);
      groups.push({
        id,
        title: sanitizeTitle(rec.title, ""),
        colorIndex: normalizeGroupColorIndex(rec.colorIndex, groups.length),
        collapsed: rec.collapsed === true,
        tabIds,
        createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
      });
    }
    return groups;
  } catch {
    return [];
  }
}

function persistManualGroups(manualGroups: readonly ManualBrowserTabGroup[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(
      BROWSER_TAB_GROUPS_STORAGE_KEY,
      JSON.stringify({ manualGroups }),
    );
  } catch {
    // Non-fatal in private or quota-limited storage.
  }
}

function ensureState(): BrowserTabGroupsState {
  if (!stateCache) {
    stateCache = {
      manualGroups: readPersistedManualGroups(),
      scopeOverrides: {},
    };
  }
  return stateCache;
}

function commitState(next: BrowserTabGroupsState, persist = true): BrowserTabGroupsState {
  stateCache = next;
  if (persist) {
    persistManualGroups(next.manualGroups);
  }
  const snapshot = cloneState(next);
  for (const listener of listeners) {
    listener(snapshot);
  }
  return snapshot;
}

export function getBrowserTabGroupsSnapshot(): BrowserTabGroupsState {
  return cloneState(ensureState());
}

export function subscribeBrowserTabGroups(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetBrowserTabGroupsForTesting(): void {
  stateCache = { manualGroups: [], scopeOverrides: {} };
  persistManualGroups([]);
}

export function createManualTabGroup(
  tabIds: readonly string[],
  options?: {
    title?: string;
    colorIndex?: number;
    collapsed?: boolean;
  },
): { group: ManualBrowserTabGroup; state: BrowserTabGroupsState } | null {
  const cleanTabs = [...new Set(tabIds.map((t) => t.trim()).filter(Boolean))];
  if (cleanTabs.length === 0) return null;
  const current = ensureState();
  const cleanSet = new Set(cleanTabs);
  const remainingManual = current.manualGroups
    .map((group) => ({
      ...group,
      tabIds: group.tabIds.filter((tid) => !cleanSet.has(tid)),
    }))
    .filter((group) => group.tabIds.length > 0);
  const colorIndex = options?.colorIndex !== undefined
    ? normalizeGroupColorIndex(options.colorIndex)
    : normalizeGroupColorIndex(remainingManual.length);
  const id = `manual:${Date.now().toString(36)}-${groupSeq++}`;
  const group: ManualBrowserTabGroup = {
    id,
    title: sanitizeTitle(options?.title, ""),
    colorIndex,
    collapsed: options?.collapsed === true,
    tabIds: cleanTabs,
    createdAt: Date.now(),
  };
  const state = commitState({
    manualGroups: [...remainingManual, group],
    scopeOverrides: { ...current.scopeOverrides },
  });
  return { group, state };
}

export function addTabToManualGroup(groupId: string, tabId: string): BrowserTabGroupsState {
  const cleanTab = tabId.trim();
  if (!cleanTab || !groupId.startsWith("manual:")) return getBrowserTabGroupsSnapshot();
  const current = ensureState();
  if (!current.manualGroups.some((g) => g.id === groupId)) return getBrowserTabGroupsSnapshot();
  const nextManual = current.manualGroups
    .map((group) => {
      if (group.id === groupId) {
        return group.tabIds.includes(cleanTab)
          ? group
          : { ...group, tabIds: [...group.tabIds, cleanTab] };
      }
      return { ...group, tabIds: group.tabIds.filter((tid) => tid !== cleanTab) };
    })
    .filter((group) => group.tabIds.length > 0);
  return commitState({
    manualGroups: nextManual,
    scopeOverrides: { ...current.scopeOverrides },
  });
}

export function removeTabFromManualGroup(tabId: string): BrowserTabGroupsState {
  const cleanTab = tabId.trim();
  if (!cleanTab) return getBrowserTabGroupsSnapshot();
  const current = ensureState();
  let changed = false;
  const nextManual = current.manualGroups
    .map((group) => {
      if (!group.tabIds.includes(cleanTab)) return group;
      changed = true;
      return { ...group, tabIds: group.tabIds.filter((tid) => tid !== cleanTab) };
    })
    .filter((group) => group.tabIds.length > 0);
  if (!changed) return getBrowserTabGroupsSnapshot();
  return commitState({
    manualGroups: nextManual,
    scopeOverrides: { ...current.scopeOverrides },
  });
}

export function ungroupManualTabGroup(groupId: string): BrowserTabGroupsState {
  if (!groupId.startsWith("manual:")) return getBrowserTabGroupsSnapshot();
  const current = ensureState();
  const nextManual = current.manualGroups.filter((group) => group.id !== groupId);
  if (nextManual.length === current.manualGroups.length) return getBrowserTabGroupsSnapshot();
  return commitState({
    manualGroups: nextManual,
    scopeOverrides: { ...current.scopeOverrides },
  });
}

export function renameBrowserTabGroup(groupId: string, title: string): BrowserTabGroupsState {
  const current = ensureState();
  const cleanTitle = sanitizeTitle(title, "");
  if (groupId.startsWith("manual:")) {
    let changed = false;
    const nextManual = current.manualGroups.map((group) => {
      if (group.id !== groupId) return group;
      if (group.title === cleanTitle) return group;
      changed = true;
      return { ...group, title: cleanTitle };
    });
    if (!changed) return getBrowserTabGroupsSnapshot();
    return commitState({
      manualGroups: nextManual,
      scopeOverrides: { ...current.scopeOverrides },
    });
  }
  const prev = current.scopeOverrides[groupId] ?? {};
  const nextOverride: ScopeGroupOverride = { ...prev };
  if (cleanTitle) nextOverride.title = cleanTitle;
  else delete nextOverride.title;
  return commitState({
    manualGroups: current.manualGroups,
    scopeOverrides: { ...current.scopeOverrides, [groupId]: nextOverride },
  }, false);
}

export function setBrowserTabGroupColor(groupId: string, colorIndex: number): BrowserTabGroupsState {
  const normalized = normalizeGroupColorIndex(colorIndex);
  const current = ensureState();
  if (groupId.startsWith("manual:")) {
    let changed = false;
    const nextManual = current.manualGroups.map((group) => {
      if (group.id !== groupId || group.colorIndex === normalized) return group;
      changed = true;
      return { ...group, colorIndex: normalized };
    });
    if (!changed) return getBrowserTabGroupsSnapshot();
    return commitState({
      manualGroups: nextManual,
      scopeOverrides: { ...current.scopeOverrides },
    });
  }
  const prev = current.scopeOverrides[groupId] ?? {};
  if (prev.colorIndex === normalized) return getBrowserTabGroupsSnapshot();
  return commitState({
    manualGroups: current.manualGroups,
    scopeOverrides: { ...current.scopeOverrides, [groupId]: { ...prev, colorIndex: normalized } },
  }, false);
}

export function setBrowserTabGroupCollapsed(groupId: string, collapsed: boolean): BrowserTabGroupsState {
  const current = ensureState();
  if (groupId.startsWith("manual:")) {
    let changed = false;
    const nextManual = current.manualGroups.map((group) => {
      if (group.id !== groupId || group.collapsed === collapsed) return group;
      changed = true;
      return { ...group, collapsed };
    });
    if (!changed) return getBrowserTabGroupsSnapshot();
    return commitState({
      manualGroups: nextManual,
      scopeOverrides: { ...current.scopeOverrides },
    });
  }
  const prev = current.scopeOverrides[groupId] ?? {};
  const currentCollapsed = prev.collapsed ?? true;
  if (currentCollapsed === collapsed && prev.collapsed !== undefined) return getBrowserTabGroupsSnapshot();
  return commitState({
    manualGroups: current.manualGroups,
    scopeOverrides: { ...current.scopeOverrides, [groupId]: { ...prev, collapsed } },
  }, false);
}

export function toggleBrowserTabGroupCollapsed(groupId: string): BrowserTabGroupsState {
  const current = ensureState();
  if (groupId.startsWith("manual:")) {
    const target = current.manualGroups.find((g) => g.id === groupId);
    if (!target) return getBrowserTabGroupsSnapshot();
    return setBrowserTabGroupCollapsed(groupId, !target.collapsed);
  }
  const currentCollapsed = current.scopeOverrides[groupId]?.collapsed ?? true;
  return setBrowserTabGroupCollapsed(groupId, !currentCollapsed);
}

export function pruneClosedTabsFromGroups(liveTabIds: ReadonlySet<string>): BrowserTabGroupsState {
  const current = ensureState();
  let changed = false;
  const nextManual = current.manualGroups
    .map((group) => {
      const kept = group.tabIds.filter((tid) => liveTabIds.has(tid));
      if (kept.length !== group.tabIds.length) changed = true;
      return { ...group, tabIds: kept };
    })
    .filter((group) => {
      if (group.tabIds.length === 0) {
        changed = true;
        return false;
      }
      return true;
    });
  if (!changed) return getBrowserTabGroupsSnapshot();
  return commitState({
    manualGroups: nextManual,
    scopeOverrides: { ...current.scopeOverrides },
  });
}

export function resolveSidebarScopeDescriptor(
  tab: Pick<BrowserTabSnapshot, "owner">,
  trFn: typeof tr = tr,
): SidebarScopeDescriptor | null {
  const owner = tab.owner;
  const taskId = owner.rootTaskId?.trim() || owner.taskId?.trim() || "";
  if (taskId) {
    const rawScopeKey = owner.scopeKey?.trim() || taskId;
    return {
      groupId: `scope:task:${taskId}`,
      scopeKind: "task",
      rawScopeKey,
      taskId,
      ...(owner.channelId ? { channelId: owner.channelId } : {}),
      ...(owner.agentId ? { agentId: owner.agentId } : {}),
      defaultTitle: owner.taskTitle?.trim() || trFn("任务浏览器", "Task Browser"),
      defaultColorIndex: normalizeGroupColorIndex(owner.groupColorIndex ?? hashTabGroupColor(rawScopeKey)),
    };
  }
  const channelId = owner.channelId?.trim() || "";
  if (channelId) {
    const rawScopeKey = owner.scopeKey?.trim() || channelId;
    return {
      groupId: `scope:channel:${channelId}`,
      scopeKind: "channel",
      rawScopeKey,
      channelId,
      ...(owner.agentId ? { agentId: owner.agentId } : {}),
      defaultTitle: owner.taskTitle?.trim() || owner.agentName?.trim() || trFn("伙伴浏览器", "Partner Browser"),
      defaultColorIndex: normalizeGroupColorIndex(owner.groupColorIndex ?? hashTabGroupColor(rawScopeKey)),
    };
  }
  if (owner.kind === "agent") {
    const agentId = owner.agentId?.trim() || "default";
    const rawScopeKey = owner.scopeKey?.trim() || `agent:${agentId}`;
    return {
      groupId: `scope:agent:${agentId}`,
      scopeKind: "agent",
      rawScopeKey,
      agentId,
      defaultTitle: owner.agentName?.trim() || trFn("伙伴浏览器", "Partner Browser"),
      defaultColorIndex: normalizeGroupColorIndex(owner.groupColorIndex ?? hashTabGroupColor(rawScopeKey)),
    };
  }
  const rawScopeKey = owner.scopeKey?.trim() || "";
  if (rawScopeKey) {
    return {
      groupId: `scope:other:${rawScopeKey}`,
      scopeKind: "channel",
      rawScopeKey,
      defaultTitle: owner.taskTitle?.trim() || owner.agentName?.trim() || trFn("对话浏览器", "Conversation Browser"),
      defaultColorIndex: normalizeGroupColorIndex(owner.groupColorIndex ?? hashTabGroupColor(rawScopeKey)),
    };
  }
  return null;
}

export function buildBrowserTabStripItems(
  tabs: readonly BrowserTabSnapshot[],
  state: BrowserTabGroupsState,
  options?: {
    groupSidebarScopes?: boolean;
    trFn?: typeof tr;
  },
): {
  items: BrowserTabStripItem[];
  groups: ResolvedBrowserTabGroup[];
  groupByTabId: Map<string, ResolvedBrowserTabGroup>;
} {
  const groupSidebarScopes = options?.groupSidebarScopes !== false;
  const trFn = options?.trFn ?? tr;

  const manualByTabId = new Map<string, ManualBrowserTabGroup>();
  for (const group of state.manualGroups) {
    for (const tabId of group.tabIds) {
      if (!manualByTabId.has(tabId)) {
        manualByTabId.set(tabId, group);
      }
    }
  }

  const resolvedMap = new Map<string, ResolvedBrowserTabGroup>();
  const tabToGroupId = new Map<string, string>();

  for (const tab of tabs) {
    const manual = manualByTabId.get(tab.tabId);
    if (manual) {
      let resolved = resolvedMap.get(manual.id);
      if (!resolved) {
        resolved = {
          id: manual.id,
          kind: "manual",
          title: manual.title || trFn("未命名分组", "Untitled Group"),
          colorIndex: normalizeGroupColorIndex(manual.colorIndex),
          collapsed: manual.collapsed,
          tabs: [],
          hasAwaitingTakeover: false,
          hasActiveAgent: false,
        };
        resolvedMap.set(manual.id, resolved);
      }
      resolved.tabs.push(tab);
      if (tab.controlState === "awaiting_human") resolved.hasAwaitingTakeover = true;
      if (tab.owner.kind === "agent" && tab.controlState === "agent") resolved.hasActiveAgent = true;
      tabToGroupId.set(tab.tabId, manual.id);
      continue;
    }

    if (!groupSidebarScopes) continue;
    const scopeDesc = resolveSidebarScopeDescriptor(tab, trFn);
    if (!scopeDesc) continue;

    const override = state.scopeOverrides[scopeDesc.groupId];
    let resolved = resolvedMap.get(scopeDesc.groupId);
    if (!resolved) {
      resolved = {
        id: scopeDesc.groupId,
        kind: "scope",
        scopeKind: scopeDesc.scopeKind,
        rawScopeKey: scopeDesc.rawScopeKey,
        taskId: scopeDesc.taskId,
        channelId: scopeDesc.channelId,
        agentId: scopeDesc.agentId,
        title: override?.title || scopeDesc.defaultTitle,
        colorIndex: override?.colorIndex !== undefined
          ? normalizeGroupColorIndex(override.colorIndex)
          : scopeDesc.defaultColorIndex,
        // Sidebar browser groups are collapsed by default in the main Browser workspace.
        collapsed: override?.collapsed ?? true,
        tabs: [],
        hasAwaitingTakeover: false,
        hasActiveAgent: false,
      };
      resolvedMap.set(scopeDesc.groupId, resolved);
    } else if (!override?.title) {
      const richerTitle = tab.owner.taskTitle?.trim() || (scopeDesc.scopeKind !== "task" ? tab.owner.agentName?.trim() : "");
      const fallbackTitles = new Set([
        trFn("任务浏览器", "Task Browser"),
        trFn("伙伴浏览器", "Partner Browser"),
        trFn("对话浏览器", "Conversation Browser"),
      ]);
      if (richerTitle && fallbackTitles.has(resolved.title)) {
        resolved.title = richerTitle;
      }
    }
    resolved.tabs.push(tab);
    if (tab.controlState === "awaiting_human") resolved.hasAwaitingTakeover = true;
    if (tab.owner.kind === "agent" && tab.controlState === "agent") resolved.hasActiveAgent = true;
    tabToGroupId.set(tab.tabId, scopeDesc.groupId);
  }

  const items: BrowserTabStripItem[] = [];
  const groups: ResolvedBrowserTabGroup[] = [];
  const emittedGroups = new Set<string>();
  const groupByTabId = new Map<string, ResolvedBrowserTabGroup>();

  for (const tab of tabs) {
    const groupId = tabToGroupId.get(tab.tabId);
    if (!groupId) {
      items.push({ kind: "tab", tab });
      continue;
    }
    const group = resolvedMap.get(groupId)!;
    groupByTabId.set(tab.tabId, group);
    if (!emittedGroups.has(groupId)) {
      emittedGroups.add(groupId);
      groups.push(group);
      items.push({ kind: "group", group });
    }
  }

  return { items, groups, groupByTabId };
}

export function resolveDisplayedBrowserTab(
  tabs: readonly BrowserTabSnapshot[],
  groupByTabId: ReadonlyMap<string, ResolvedBrowserTabGroup>,
  options: {
    preferredTabId?: string | null;
    selectedTabId?: string | null;
    globalActiveTabId?: string | null;
    allowCollapsedFallback?: boolean;
  },
): BrowserTabSnapshot | null {
  if (tabs.length === 0) return null;
  const isUncollapsed = (tab: BrowserTabSnapshot) => {
    const group = groupByTabId.get(tab.tabId);
    return !group || !group.collapsed;
  };

  if (options.preferredTabId) {
    const preferred = tabs.find((t) => t.tabId === options.preferredTabId);
    if (preferred) return preferred;
  }
  if (options.selectedTabId) {
    const selected = tabs.find((t) => t.tabId === options.selectedTabId);
    if (selected && isUncollapsed(selected)) return selected;
  }
  if (options.globalActiveTabId) {
    const globalActive = tabs.find((t) => t.tabId === options.globalActiveTabId);
    if (globalActive && isUncollapsed(globalActive)) return globalActive;
  }
  const firstOpen = tabs.find(isUncollapsed);
  if (firstOpen) return firstOpen;
  return options.allowCollapsedFallback ? tabs[0] ?? null : null;
}
