import { invoke } from "@tauri-apps/api/core";

export interface BrowserViewportSyncArgs {
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  activeTabId: string | null;
  selectedAgentTab?: { tabId: string; inConversation: boolean } | null;
  dispatchDisabled?: boolean;
  bookmarked?: boolean;
}

type AgentTabReport = { tabId: string | null; occluded: boolean };

let activeOwner: symbol | null = null;
let lastSentKey = "";
let lastAgentTab: AgentTabReport | undefined;
let reportingAgentTab = false;

// A menu or capture can hide the native surface while the user still needs
// that page. Keep it selected, but only expose an unobscured, in-scope page.
async function reportAgentTab(selected: BrowserViewportSyncArgs["selectedAgentTab"], visible: boolean) {
  const tabId = selected?.tabId ?? null;
  const occluded = Boolean(selected && (!visible || !selected.inConversation));
  if (lastAgentTab?.tabId === tabId && lastAgentTab.occluded === occluded) return;
  lastAgentTab = { tabId, occluded };
  // Workspace RPCs run concurrently. Send only the latest pending selection
  // after each reply so a slow unmount cannot clear the next sidebar's tab.
  if (reportingAgentTab) return;
  reportingAgentTab = true;
  while (lastAgentTab) {
    const report: AgentTabReport = lastAgentTab;
    try {
      await invoke("agent_workspace_rpc", { method: "browser_visible_tab", args: report });
    } catch {
      if (report === lastAgentTab) lastAgentTab = undefined;
    }
    if (report === lastAgentTab) break;
  }
  reportingAgentTab = false;
}

function formatSyncKey(args: BrowserViewportSyncArgs): string {
  if (!args.visible) return "hidden";
  return [
    "1",
    Math.round(args.x),
    Math.round(args.y),
    Math.round(args.width),
    Math.round(args.height),
    args.activeTabId ?? "",
    args.dispatchDisabled, args.bookmarked,
  ].join("|");
}

export function ownsBrowserViewport(owner: symbol) {
  return activeOwner === owner && lastSentKey !== "hidden";
}

export function claimBrowserViewport(owner: symbol) {
  activeOwner = owner;
}

export function syncBrowserViewport(owner: symbol, args: BrowserViewportSyncArgs, force = false) {
  if (activeOwner !== null && activeOwner !== owner) {
    return;
  }
  activeOwner = owner;
  void reportAgentTab(args.selectedAgentTab, args.visible);
  const rounded: BrowserViewportSyncArgs = {
    visible: args.visible,
    x: Math.round(args.x),
    y: Math.round(args.y),
    width: Math.round(args.width),
    height: Math.round(args.height),
    activeTabId: args.visible ? args.activeTabId : null,
    dispatchDisabled: args.dispatchDisabled,
    bookmarked: args.bookmarked,
  };
  const key = formatSyncKey(rounded);
  if (!force && key === lastSentKey) {
    return;
  }
  lastSentKey = key;
  void invoke("browser_viewport_sync", {
    visible: rounded.visible,
    x: rounded.x,
    y: rounded.y,
    width: rounded.width,
    height: rounded.height,
    activeTabId: rounded.activeTabId,
    dispatchDisabled: rounded.dispatchDisabled,
    bookmarked: rounded.bookmarked,
  }).catch(() => {});
}

export function releaseBrowserViewport(owner: symbol) {
  if (activeOwner !== owner) {
    return;
  }
  hideBrowserViewportNow();
}

export function hideBrowserViewportNow() {
  activeOwner = null;
  void reportAgentTab(null, false);
  if (lastSentKey !== "hidden") {
    lastSentKey = "hidden";
    void invoke("browser_viewport_sync", {
      visible: false,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      activeTabId: null,
    }).catch(() => {});
  }
}
