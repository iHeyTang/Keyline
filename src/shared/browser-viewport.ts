import { invoke } from "@tauri-apps/api/core";

export interface BrowserViewportSyncArgs {
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  activeTabId: string | null;
  dispatchDisabled?: boolean;
  bookmarked?: boolean;
}

let activeOwner: symbol | null = null;
let lastSentKey = "";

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
  activeOwner = null;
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

export function hideBrowserViewportNow() {
  activeOwner = null;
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
