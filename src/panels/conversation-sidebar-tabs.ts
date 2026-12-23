export const BLANK_SIDEBAR_EXTENSION_ID = "blank";

export interface SidebarTabToolBinding {
  returnScope?: string;
  returnOrgId?: string;
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce?: number;
}

export interface SidebarTabInstance {
  id: string;
  extensionId: string;
  tool?: SidebarTabToolBinding | null;
  title?: string;
}

export interface SidebarTabGroupState {
  tabs: readonly SidebarTabInstance[];
  activeTabId: string;
}

export interface OpenSidebarTabTarget {
  extensionId: string;
  tool?: SidebarTabToolBinding | null;
  title?: string;
  /** Allow opening a fresh instance even when a tab with the same extensionId exists. */
  multiInstance?: boolean;
}

let tabSeq = 1;

export function createSidebarTabId(prefix = "tab"): string {
  tabSeq += 1;
  return `${prefix}-${tabSeq}`;
}

export function isBlankSidebarTab(tab: Pick<SidebarTabInstance, "extensionId"> | null | undefined): boolean {
  return !tab || tab.extensionId === BLANK_SIDEBAR_EXTENSION_ID;
}

export function createInitialSidebarTabGroup(
  initialExtensionId?: string | null,
  initialTool?: SidebarTabToolBinding | null,
  createId: (prefix?: string) => string = createSidebarTabId,
): SidebarTabGroupState {
  const normalized = initialExtensionId?.trim();
  if (!normalized || normalized === BLANK_SIDEBAR_EXTENSION_ID) {
    const id = createId("blank");
    return {
      tabs: [{ id, extensionId: BLANK_SIDEBAR_EXTENSION_ID }],
      activeTabId: id,
    };
  }
  const id = createId("tab");
  return {
    tabs: [{
      id,
      extensionId: normalized,
      ...(normalized === "tools" && initialTool ? { tool: initialTool } : {}),
    }],
    activeTabId: id,
  };
}

export function getActiveSidebarTab(state: SidebarTabGroupState): SidebarTabInstance | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null;
}

export function getActiveSidebarExtensionId(state: SidebarTabGroupState): string {
  return getActiveSidebarTab(state)?.extensionId ?? BLANK_SIDEBAR_EXTENSION_ID;
}

export function activateSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
): SidebarTabGroupState {
  if (state.activeTabId === tabId) return state;
  if (!state.tabs.some((tab) => tab.id === tabId)) return state;
  return { ...state, activeTabId: tabId };
}

/**
 * Opens a fresh blank "New Tab" launcher. If the currently active tab is already
 * a blank tab, returns the same state unchanged (the UI can focus its search box).
 */
export function openNewBlankSidebarTab(
  state: SidebarTabGroupState,
  createId: (prefix?: string) => string = createSidebarTabId,
): SidebarTabGroupState {
  const active = getActiveSidebarTab(state);
  if (active && isBlankSidebarTab(active)) {
    return state;
  }
  const id = createId("blank");
  return {
    tabs: [...state.tabs, { id, extensionId: BLANK_SIDEBAR_EXTENSION_ID }],
    activeTabId: id,
  };
}

function sameToolIdentity(
  a: SidebarTabToolBinding | null | undefined,
  b: SidebarTabToolBinding | null | undefined,
): boolean {
  if (!a?.toolId || !b?.toolId) return false;
  return a.toolId === b.toolId;
}

/**
 * Opens a concrete sidebar panel or micro-tool inside the tab strip:
 * - Singleton extensions focus their existing tab if already open (and drop an
 *   active blank tab that was used to launch them).
 * - Micro-tools support multiple concurrent tabs (one per distinct toolId).
 * - When the currently active tab is blank, replaces that blank tab in-place
 *   instead of leaving a stray empty tab behind.
 */
export function openExtensionInSidebarTabs(
  state: SidebarTabGroupState,
  target: OpenSidebarTabTarget,
  createId: (prefix?: string) => string = createSidebarTabId,
): SidebarTabGroupState {
  const extensionId = target.extensionId.trim();
  if (!extensionId || extensionId === BLANK_SIDEBAR_EXTENSION_ID) {
    return openNewBlankSidebarTab(state, createId);
  }

  const active = getActiveSidebarTab(state);
  const activeIsBlank = Boolean(active && isBlankSidebarTab(active));

  // Case 1: Specific micro-tool instance (multi-tool tabs supported)
  if (extensionId === "tools" && target.tool?.toolId) {
    const existing = state.tabs.find(
      (tab) => tab.extensionId === "tools" && sameToolIdentity(tab.tool, target.tool),
    );
    if (existing) {
      const updatedTool = target.tool;
      const updatedTitle = target.title ?? existing.title;
      const tabs = state.tabs
        .filter((tab) => !(activeIsBlank && tab.id === active!.id && tab.id !== existing.id))
        .map((tab) => (tab.id === existing.id
          ? { ...tab, tool: updatedTool, ...(updatedTitle ? { title: updatedTitle } : {}) }
          : tab));
      return { tabs, activeTabId: existing.id };
    }
    if (active && (activeIsBlank || (active.extensionId === "tools" && !active.tool))) {
      const tabs = state.tabs.map((tab) => (tab.id === active.id
        ? {
            id: tab.id,
            extensionId: "tools",
            tool: target.tool!,
            ...(target.title ? { title: target.title } : {}),
          }
        : tab));
      return { tabs, activeTabId: active.id };
    }
    const id = createId("tool");
    return {
      tabs: [
        ...state.tabs,
        {
          id,
          extensionId: "tools",
          tool: target.tool,
          ...(target.title ? { title: target.title } : {}),
        },
      ],
      activeTabId: id,
    };
  }

  // Case 2: Generic "Tools" picker launch (no specific tool bound yet)
  if (extensionId === "tools" && !target.tool) {
    if (active && activeIsBlank) {
      const tabs = state.tabs.map((tab) => (tab.id === active.id
        ? { id: tab.id, extensionId: "tools", tool: null }
        : tab));
      return { tabs, activeTabId: active.id };
    }
    const emptyPicker = state.tabs.find((tab) => tab.extensionId === "tools" && !tab.tool);
    if (emptyPicker) {
      return activateSidebarTab(state, emptyPicker.id);
    }
    const existingToolTab = !target.multiInstance
      ? state.tabs.find((tab) => tab.extensionId === "tools")
      : undefined;
    if (existingToolTab) {
      return activateSidebarTab(state, existingToolTab.id);
    }
    const id = createId("tool");
    return {
      tabs: [...state.tabs, { id, extensionId: "tools", tool: null }],
      activeTabId: id,
    };
  }

  // Case 3: Standard / plugin / capability / peer-module extension tab
  const existing = !target.multiInstance
    ? state.tabs.find((tab) => tab.extensionId === extensionId)
    : undefined;
  if (existing) {
    const tabs = activeIsBlank && active && active.id !== existing.id
      ? state.tabs.filter((tab) => tab.id !== active.id)
      : state.tabs;
    return { tabs, activeTabId: existing.id };
  }

  if (active && activeIsBlank) {
    const tabs = state.tabs.map((tab) => (tab.id === active.id
      ? {
          id: tab.id,
          extensionId,
          ...(target.title ? { title: target.title } : {}),
        }
      : tab));
    return { tabs, activeTabId: active.id };
  }

  const id = createId("tab");
  return {
    tabs: [
      ...state.tabs,
      {
        id,
        extensionId,
        ...(target.title ? { title: target.title } : {}),
      },
    ],
    activeTabId: id,
  };
}

/**
 * Binds a chosen micro-tool into a specific tool tab. If another tab already hosts
 * that exact tool, activates the existing tab and closes an unassigned picker tab.
 */
export function bindToolToSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  tool: SidebarTabToolBinding,
  title?: string,
): SidebarTabGroupState {
  const targetTab = state.tabs.find((tab) => tab.id === tabId);
  if (!targetTab) return state;

  const duplicate = state.tabs.find(
    (tab) => tab.id !== tabId && tab.extensionId === "tools" && sameToolIdentity(tab.tool, tool),
  );
  if (duplicate) {
    const dropPicker = !targetTab.tool;
    const tabs = state.tabs
      .filter((tab) => !(dropPicker && tab.id === tabId))
      .map((tab) => (tab.id === duplicate.id
        ? { ...tab, tool, ...(title ? { title } : {}) }
        : tab));
    return { tabs, activeTabId: duplicate.id };
  }

  const tabs = state.tabs.map((tab) => (tab.id === tabId
    ? { ...tab, extensionId: "tools", tool, ...(title ? { title } : {}) }
    : tab));
  return { tabs, activeTabId: tabId };
}

/**
 * Closes a tab by id:
 * - Closing the last content tab resets the strip to a single blank "New Tab" launcher.
 * - Closing the sole blank tab requests collapsing the sidebar.
 * - Closing one of multiple tabs activates the right neighbor (or left if it was last).
 */
export function closeSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  createId: (prefix?: string) => string = createSidebarTabId,
): { next: SidebarTabGroupState; shouldCollapseSidebar: boolean } {
  const index = state.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) {
    return { next: state, shouldCollapseSidebar: false };
  }

  if (state.tabs.length <= 1) {
    const sole = state.tabs[0];
    if (isBlankSidebarTab(sole)) {
      return { next: state, shouldCollapseSidebar: true };
    }
    const blankId = createId("blank");
    return {
      next: {
        tabs: [{ id: blankId, extensionId: BLANK_SIDEBAR_EXTENSION_ID }],
        activeTabId: blankId,
      },
      shouldCollapseSidebar: false,
    };
  }

  const remaining = state.tabs.filter((tab) => tab.id !== tabId);
  const nextActiveId = state.activeTabId === tabId
    ? remaining[Math.min(index, remaining.length - 1)]!.id
    : state.activeTabId;

  return {
    next: { tabs: remaining, activeTabId: nextActiveId },
    shouldCollapseSidebar: false,
  };
}

/**
 * Removes tabs whose extension is no longer available in the current context
 * (for instance after switching to a task without a project Wiki or disabling a plugin).
 */
export function reconcileSidebarTabs(
  state: SidebarTabGroupState,
  availableExtensionIds: ReadonlySet<string>,
  createId: (prefix?: string) => string = createSidebarTabId,
  options?: { keepPendingPrefixes?: readonly string[] },
): SidebarTabGroupState {
  const pendingPrefixes = options?.keepPendingPrefixes ?? [];
  const keep = (tab: SidebarTabInstance) => {
    if (isBlankSidebarTab(tab)) return true;
    if (availableExtensionIds.has(tab.extensionId)) return true;
    return pendingPrefixes.some((prefix) => tab.extensionId.startsWith(prefix));
  };

  const kept = state.tabs.filter(keep);
  if (kept.length === state.tabs.length && kept.some((tab) => tab.id === state.activeTabId)) {
    return state;
  }

  if (kept.length === 0) {
    const blankId = createId("blank");
    return {
      tabs: [{ id: blankId, extensionId: BLANK_SIDEBAR_EXTENSION_ID }],
      activeTabId: blankId,
    };
  }

  const activeStillPresent = kept.some((tab) => tab.id === state.activeTabId);
  return {
    tabs: kept,
    activeTabId: activeStillPresent ? state.activeTabId : kept[0]!.id,
  };
}

const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/.*)?$/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/.*)?$/;
const DOMAIN_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?(?:\/.*)?$/;

/**
 * Returns a normalized HTTP(S) URL if the user typed a web address into the
 * sidebar blank-tab omnibox, or null for regular search queries.
 */
export function detectLauncherUrlInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (LOCAL_HOST_RE.test(trimmed) || IPV4_RE.test(trimmed)) return `http://${trimmed}`;
  if (DOMAIN_RE.test(trimmed)) return `https://${trimmed}`;
  return null;
}
