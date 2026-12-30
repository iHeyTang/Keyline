import type { Artifact, WorkspaceFileScope } from "../../packages/agent/protocol.ts";
import type { ArtifactPreviewKind } from "./artifact-preview-model.ts";
import type { FileFilterTab } from "./conversation-files-model.ts";

export const BLANK_SIDEBAR_EXTENSION_ID = "blank";

export interface SidebarTabToolBinding {
  returnScope?: string;
  returnOrgId?: string;
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce?: number;
}

export interface SidebarTabFilesLocalTarget {
  scope: WorkspaceFileScope;
  agentId?: string;
  taskId?: string;
  orgId?: string;
  projectId?: string;
  rootKey?: string;
  rootPath?: string;
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  updatedAt?: number;
}

export type SidebarTabFilesArtifactRef = Pick<Artifact, "id" | "name" | "mimeType" | "size" | "mediaProvenance">;

export interface SidebarTabFilesState {
  fileFilter: FileFilterTab;
  userPickedFilter?: boolean;
  rootKey?: string;
  localDirPath?: string;
  subpath: string;
  showHidden: boolean;
  sortBy?: "name" | "updated" | "size";
  expandedPaths?: string[];
  explorerCollapsed?: boolean;
  inlineFileOpen: boolean;
  selectedFileTarget: SidebarTabFilesLocalTarget | null;
  inlineSharedOpen: boolean;
  selectedSharedKey: string | null;
  fallbackArtifact: SidebarTabFilesArtifactRef | null;
  iconKind?: ArtifactPreviewKind | null;
}

export interface SidebarTabInstance {
  id: string;
  extensionId: string;
  tool?: SidebarTabToolBinding | null;
  /** Exact underlying built-in browser tabId bound 1:1 to a `browser` sidebar tab. */
  browserTabId?: string | null;
  /** Exact underlying task side-chat channelId bound 1:1 to a `sidechat` sidebar tab. */
  sideChatChannelId?: string | null;
  /** Persisted per-tab files view state (opened doc/artifact/local file, filter, folder path) across session switches. */
  filesState?: SidebarTabFilesState | null;
  title?: string;
}

export interface SidebarTabGroupState {
  tabs: readonly SidebarTabInstance[];
  activeTabId: string;
}

export interface OpenSidebarTabTarget {
  extensionId: string;
  tool?: SidebarTabToolBinding | null;
  /** Exact built-in browser tabId to bind or focus when opening a `browser` tab. */
  browserTabId?: string | null;
  /** Exact task side-chat channelId to bind or focus when opening a `sidechat` tab. */
  sideChatChannelId?: string | null;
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
 * Opens a fresh blank "New Tab" launcher (browser-style: always appends a new
 * blank tab unless `options.reuseActiveBlank` is explicitly requested).
 */
export function openNewBlankSidebarTab(
  state: SidebarTabGroupState,
  createId: (prefix?: string) => string = createSidebarTabId,
  options?: { reuseActiveBlank?: boolean },
): SidebarTabGroupState {
  if (options?.reuseActiveBlank) {
    const active = getActiveSidebarTab(state);
    if (active && isBlankSidebarTab(active)) {
      return state;
    }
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
 * Opens a concrete sidebar panel or micro-tool inside the tab strip (browser-style):
 * - Launching from a blank "New Tab" ALWAYS transforms that blank tab in-place
 *   into a fresh independent tab instance (multi-open supported for all panels).
 * - Passing `multiInstance: true` from any tab ALWAYS appends a new independent tab.
 * - Programmatic reveals/shortcuts from a non-blank tab (without `multiInstance`)
 *   focus an existing matching tab if present, otherwise append a new tab.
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

  // Case 1: Specific micro-tool instance
  if (extensionId === "tools" && target.tool?.toolId) {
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
    if (!target.multiInstance) {
      const existing = state.tabs.find(
        (tab) => tab.extensionId === "tools" && sameToolIdentity(tab.tool, target.tool),
      );
      if (existing) {
        const updatedTool = target.tool;
        const updatedTitle = target.title ?? existing.title;
        const tabs = state.tabs.map((tab) => (tab.id === existing.id
          ? { ...tab, tool: updatedTool, ...(updatedTitle ? { title: updatedTitle } : {}) }
          : tab));
        return { tabs, activeTabId: existing.id };
      }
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
    if (!target.multiInstance) {
      const emptyPicker = state.tabs.find((tab) => tab.extensionId === "tools" && !tab.tool);
      if (emptyPicker) {
        return activateSidebarTab(state, emptyPicker.id);
      }
      const existingToolTab = state.tabs.find((tab) => tab.extensionId === "tools");
      if (existingToolTab) {
        return activateSidebarTab(state, existingToolTab.id);
      }
    }
    const id = createId("tool");
    return {
      tabs: [...state.tabs, { id, extensionId: "tools", tool: null }],
      activeTabId: id,
    };
  }

  // Case 2b: Built-in browser tab (1 sidebar tab = 1 webpage)
  if (extensionId === "browser") {
    const requestedBrowserTabId = target.browserTabId?.trim() || null;
    if (requestedBrowserTabId) {
      const existingSamePage = !target.multiInstance
        ? state.tabs.find((tab) => tab.extensionId === "browser" && tab.browserTabId === requestedBrowserTabId)
        : undefined;
      if (existingSamePage) {
        const tabs = activeIsBlank && active && active.id !== existingSamePage.id
          ? state.tabs.filter((tab) => tab.id !== active.id)
          : state.tabs;
        return { tabs, activeTabId: existingSamePage.id };
      }
      if (active && (activeIsBlank || (active.extensionId === "browser" && !active.browserTabId))) {
        const tabs = state.tabs.map((tab) => (tab.id === active.id
          ? {
              id: tab.id,
              extensionId: "browser",
              browserTabId: requestedBrowserTabId,
              ...(target.title ? { title: target.title } : {}),
            }
          : tab));
        return { tabs, activeTabId: active.id };
      }
      const id = createId("browser");
      return {
        tabs: [
          ...state.tabs,
          {
            id,
            extensionId: "browser",
            browserTabId: requestedBrowserTabId,
            ...(target.title ? { title: target.title } : {}),
          },
        ],
        activeTabId: id,
      };
    }

    // Opening a fresh unbound browser tab (e.g. clicking "浏览器" from blank launcher)
    if (active && activeIsBlank) {
      const tabs = state.tabs.map((tab) => (tab.id === active.id
        ? { id: tab.id, extensionId: "browser", browserTabId: null }
        : tab));
      return { tabs, activeTabId: active.id };
    }
    if (!target.multiInstance) {
      const existingBrowser = state.tabs.find((tab) => tab.extensionId === "browser");
      if (existingBrowser) {
        return activateSidebarTab(state, existingBrowser.id);
      }
    }
    const id = createId("browser");
    return {
      tabs: [...state.tabs, { id, extensionId: "browser", browserTabId: null }],
      activeTabId: id,
    };
  }

  // Case 2c: Task-attached Side Chat tab (1 sidebar tab = 1 independent side-chat thread)
  if (extensionId === "sidechat") {
    const requestedChannelId = target.sideChatChannelId?.trim() || null;
    if (requestedChannelId) {
      const existingSameChat = !target.multiInstance
        ? state.tabs.find((tab) => tab.extensionId === "sidechat" && tab.sideChatChannelId === requestedChannelId)
        : undefined;
      if (existingSameChat) {
        const tabs = activeIsBlank && active && active.id !== existingSameChat.id
          ? state.tabs.filter((tab) => tab.id !== active.id)
          : state.tabs;
        return { tabs, activeTabId: existingSameChat.id };
      }
      if (active && (activeIsBlank || (active.extensionId === "sidechat" && !active.sideChatChannelId))) {
        const tabs = state.tabs.map((tab) => (tab.id === active.id
          ? {
              id: tab.id,
              extensionId: "sidechat",
              sideChatChannelId: requestedChannelId,
              ...(target.title ? { title: target.title } : {}),
            }
          : tab));
        return { tabs, activeTabId: active.id };
      }
      const id = createId("sidechat");
      return {
        tabs: [
          ...state.tabs,
          {
            id,
            extensionId: "sidechat",
            sideChatChannelId: requestedChannelId,
            ...(target.title ? { title: target.title } : {}),
          },
        ],
        activeTabId: id,
      };
    }

    if (active && activeIsBlank) {
      const tabs = state.tabs.map((tab) => (tab.id === active.id
        ? { id: tab.id, extensionId: "sidechat", sideChatChannelId: null }
        : tab));
      return { tabs, activeTabId: active.id };
    }
    if (!target.multiInstance) {
      const existingSideChat = state.tabs.find((tab) => tab.extensionId === "sidechat");
      if (existingSideChat) {
        return activateSidebarTab(state, existingSideChat.id);
      }
    }
    const id = createId("sidechat");
    return {
      tabs: [...state.tabs, { id, extensionId: "sidechat", sideChatChannelId: null }],
      activeTabId: id,
    };
  }

  // Case 3: Standard / plugin / capability / peer-module extension tab
  // Launching from a blank New Tab always turns THAT blank tab into a fresh instance.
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

  if (!target.multiInstance) {
    const existing = state.tabs.find((tab) => tab.extensionId === extensionId);
    if (existing) {
      return { tabs: state.tabs, activeTabId: existing.id };
    }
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
 * Binds a chosen micro-tool into a specific tool tab. Preserves multi-open so
 * multiple tabs can independently host the same or different micro-tools.
 */
export function bindToolToSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  tool: SidebarTabToolBinding,
  title?: string,
): SidebarTabGroupState {
  const targetTab = state.tabs.find((tab) => tab.id === tabId);
  if (!targetTab) return state;

  const tabs = state.tabs.map((tab) => (tab.id === tabId
    ? { ...tab, extensionId: "tools", tool, ...(title ? { title } : {}) }
    : tab));
  return { tabs, activeTabId: tabId };
}

/**
 * Binds a concrete underlying browser tabId 1:1 to a sidebar `browser` tab.
 */
export function bindBrowserTabToSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  browserTabId: string | null,
  title?: string,
): SidebarTabGroupState {
  const targetTab = state.tabs.find((tab) => tab.id === tabId);
  if (!targetTab) return state;
  const normalized = browserTabId?.trim() || null;
  if (
    targetTab.extensionId === "browser"
    && (targetTab.browserTabId ?? null) === normalized
    && (!title || targetTab.title === title)
  ) {
    return state;
  }
  const tabs = state.tabs.map((tab) => (tab.id === tabId
    ? {
        ...tab,
        extensionId: "browser",
        browserTabId: normalized,
        ...(title ? { title } : {}),
      }
    : tab));
  return { tabs, activeTabId: state.activeTabId };
}

/**
 * Binds a concrete task side-chat channelId 1:1 to a sidebar `sidechat` tab
 * (passing `null` resets the tab to a fresh unsent side chat).
 */
export function bindSideChatChannelToSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  channelId: string | null,
  title?: string,
): SidebarTabGroupState {
  const targetTab = state.tabs.find((tab) => tab.id === tabId);
  if (!targetTab) return state;
  const normalized = channelId?.trim() || null;
  const nextTitle = normalized ? (title ?? targetTab.title) : undefined;
  if (
    targetTab.extensionId === "sidechat"
    && (targetTab.sideChatChannelId ?? null) === normalized
    && targetTab.title === nextTitle
  ) {
    return state;
  }
  const tabs = state.tabs.map((tab) => (tab.id === tabId
    ? {
        ...tab,
        extensionId: "sidechat",
        sideChatChannelId: normalized,
        ...(nextTitle ? { title: nextTitle } : { title: undefined }),
      }
    : tab));
  return { tabs, activeTabId: state.activeTabId };
}

function sameLocalFileTarget(
  a: SidebarTabFilesLocalTarget | null | undefined,
  b: SidebarTabFilesLocalTarget | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.scope === b.scope
    && (a.agentId ?? "") === (b.agentId ?? "")
    && (a.taskId ?? "") === (b.taskId ?? "")
    && (a.orgId ?? "") === (b.orgId ?? "")
    && (a.projectId ?? "") === (b.projectId ?? "")
    && (a.rootKey ?? "") === (b.rootKey ?? "")
    && (a.rootPath ?? "") === (b.rootPath ?? "")
    && a.relativePath === b.relativePath
    && a.name === b.name
    && a.mimeType === b.mimeType
    && a.size === b.size
    && (a.updatedAt ?? 0) === (b.updatedAt ?? 0)
  );
}

function sameStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i += 1) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

function sameArtifactRef(
  a: SidebarTabFilesArtifactRef | null | undefined,
  b: SidebarTabFilesArtifactRef | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id
    && a.name === b.name
    && a.mimeType === b.mimeType
    && a.size === b.size
  );
}

function sameSidebarTabFilesState(
  a: SidebarTabFilesState | null | undefined,
  b: SidebarTabFilesState | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fileFilter === b.fileFilter
    && Boolean(a.userPickedFilter) === Boolean(b.userPickedFilter)
    && (a.rootKey ?? "") === (b.rootKey ?? "")
    && (a.localDirPath ?? "") === (b.localDirPath ?? "")
    && a.subpath === b.subpath
    && a.showHidden === b.showHidden
    && (a.sortBy ?? "") === (b.sortBy ?? "")
    && Boolean(a.explorerCollapsed) === Boolean(b.explorerCollapsed)
    && sameStringList(a.expandedPaths, b.expandedPaths)
    && a.inlineFileOpen === b.inlineFileOpen
    && a.inlineSharedOpen === b.inlineSharedOpen
    && (a.selectedSharedKey ?? null) === (b.selectedSharedKey ?? null)
    && (a.iconKind ?? null) === (b.iconKind ?? null)
    && sameLocalFileTarget(a.selectedFileTarget, b.selectedFileTarget)
    && sameArtifactRef(a.fallbackArtifact, b.fallbackArtifact)
  );
}

/**
 * Persists a `files` sidebar tab's active view (opened doc/artifact/local file,
 * origin filter, folder path) and tab title onto the tab instance so switching
 * conversations and returning restores the exact opened file instead of resetting
 * to the file list.
 */
export function bindFilesStateToSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  filesState: SidebarTabFilesState | null,
  title?: string | null,
): SidebarTabGroupState {
  const targetTab = state.tabs.find((tab) => tab.id === tabId);
  if (!targetTab || targetTab.extensionId !== "files") return state;
  const nextTitle = title === undefined ? targetTab.title : (title?.trim() || undefined);
  if (
    sameSidebarTabFilesState(targetTab.filesState, filesState)
    && targetTab.title === nextTitle
  ) {
    return state;
  }
  const tabs = state.tabs.map((tab) => (tab.id === tabId
    ? {
        ...tab,
        filesState,
        ...(nextTitle ? { title: nextTitle } : { title: undefined }),
      }
    : tab));
  return { tabs, activeTabId: state.activeTabId };
}

/**
 * Closes a tab by id:
 * - Closing the only tab (content or blank) requests collapsing the sidebar;
 *   if it was a content tab, the strip is also reset to a single blank "New Tab"
 *   launcher so reopening the sidebar starts fresh.
 * - Closing one of multiple tabs activates the right neighbor (or left if it was last).
 */
export function closeSidebarTab(
  state: SidebarTabGroupState,
  tabId: string,
  createId: (prefix?: string) => string = createSidebarTabId,
): { next: SidebarTabGroupState; shouldCollapseSidebar: boolean; closedTab: SidebarTabInstance | null } {
  const index = state.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) {
    return { next: state, shouldCollapseSidebar: false, closedTab: null };
  }
  const closedTab = state.tabs[index] ?? null;

  if (state.tabs.length <= 1) {
    const sole = state.tabs[0];
    if (isBlankSidebarTab(sole)) {
      return { next: state, shouldCollapseSidebar: true, closedTab };
    }
    const blankId = createId("blank");
    return {
      next: {
        tabs: [{ id: blankId, extensionId: BLANK_SIDEBAR_EXTENSION_ID }],
        activeTabId: blankId,
      },
      shouldCollapseSidebar: true,
      closedTab,
    };
  }

  const remaining = state.tabs.filter((tab) => tab.id !== tabId);
  const nextActiveId = state.activeTabId === tabId
    ? remaining[Math.min(index, remaining.length - 1)]!.id
    : state.activeTabId;

  return {
    next: { tabs: remaining, activeTabId: nextActiveId },
    shouldCollapseSidebar: false,
    closedTab,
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
