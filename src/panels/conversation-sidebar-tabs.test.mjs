import assert from "node:assert/strict";
import test from "node:test";
import {
  BLANK_SIDEBAR_EXTENSION_ID,
  activateSidebarTab,
  bindToolToSidebarTab,
  closeSidebarTab,
  createInitialSidebarTabGroup,
  detectLauncherUrlInput,
  getActiveSidebarExtensionId,
  getActiveSidebarTab,
  isBlankSidebarTab,
  openExtensionInSidebarTabs,
  openNewBlankSidebarTab,
  reconcileSidebarTabs,
} from "./conversation-sidebar-tabs.ts";

function makeSeq() {
  let n = 0;
  return (prefix = "t") => `${prefix}-${++n}`;
}

test("default sidebar tab group starts with a single blank New Tab launcher", () => {
  const nextId = makeSeq();
  const state = createInitialSidebarTabGroup(undefined, null, nextId);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, "blank-1");
  assert.equal(isBlankSidebarTab(getActiveSidebarTab(state)), true);
  assert.equal(getActiveSidebarExtensionId(state), BLANK_SIDEBAR_EXTENSION_ID);

  // Clicking '+' while already on a blank tab is a no-op so duplicate empty tabs do not pile up
  assert.equal(openNewBlankSidebarTab(state, nextId), state);
});

test("opening an item from a blank tab transforms it in-place and deduplicates singletons cleanly", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("blank", null, nextId);

  // Pick Terminal from blank launcher -> replaces blank-1 in-place
  state = openExtensionInSidebarTabs(state, { extensionId: "plugin:keyline-terminal:terminal" }, nextId);
  assert.deepEqual(state.tabs.map((t) => [t.id, t.extensionId]), [["blank-1", "plugin:keyline-terminal:terminal"]]);
  assert.equal(state.activeTabId, "blank-1");

  // Click '+' -> appends a new blank tab and activates it
  state = openNewBlankSidebarTab(state, nextId);
  assert.deepEqual(state.tabs.map((t) => t.extensionId), ["plugin:keyline-terminal:terminal", "blank"]);
  assert.equal(state.activeTabId, "blank-2");

  // Pick Files from the new blank tab -> replaces blank-2 in-place
  state = openExtensionInSidebarTabs(state, { extensionId: "files" }, nextId);
  assert.deepEqual(state.tabs.map((t) => [t.id, t.extensionId]), [
    ["blank-1", "plugin:keyline-terminal:terminal"],
    ["blank-2", "files"],
  ]);
  assert.equal(state.activeTabId, "blank-2");

  // Open another blank tab, then pick Terminal again -> activates existing Terminal tab and removes redundant blank tab
  state = openNewBlankSidebarTab(state, nextId);
  assert.equal(state.tabs.length, 3);
  state = openExtensionInSidebarTabs(state, { extensionId: "plugin:keyline-terminal:terminal" }, nextId);
  assert.deepEqual(state.tabs.map((t) => t.extensionId), ["plugin:keyline-terminal:terminal", "files"]);
  assert.equal(state.activeTabId, "blank-1");
});

test("multi-tool tabs allow distinct micro-tools to coexist while deduplicating identical tools", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("blank", null, nextId);

  state = openExtensionInSidebarTabs(
    state,
    { extensionId: "tools", tool: { toolId: "tool-ga", nonce: 1 }, title: "GA 日报" },
    nextId,
  );
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].tool?.toolId, "tool-ga");
  assert.equal(state.tabs[0].title, "GA 日报");

  // Open a second distinct micro-tool -> appends a second tool tab
  state = openExtensionInSidebarTabs(
    state,
    { extensionId: "tools", tool: { toolId: "tool-quote", nonce: 2 }, title: "报价对比表" },
    nextId,
  );
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(state.tabs.map((t) => t.tool?.toolId), ["tool-ga", "tool-quote"]);
  assert.equal(state.activeTabId, state.tabs[1].id);

  // Re-opening first tool focuses its tab and updates handoff payload instead of duplicating
  state = openExtensionInSidebarTabs(
    state,
    { extensionId: "tools", tool: { toolId: "tool-ga", initialInput: { range: "7d" }, nonce: 3 }, title: "GA 日报" },
    nextId,
  );
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, state.tabs[0].id);
  assert.deepEqual(state.tabs[0].tool?.initialInput, { range: "7d" });

  // Open a blank tab, choose generic "Tools" picker, then bind to an already-open tool -> focuses existing and drops picker
  state = openNewBlankSidebarTab(state, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "tools" }, nextId);
  assert.equal(state.tabs.length, 3);
  const pickerTabId = state.activeTabId;
  state = bindToolToSidebarTab(state, pickerTabId, { toolId: "tool-quote" }, "报价对比表");
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, state.tabs[1].id);
});

test("closing tabs selects neighbor, resets last content tab to blank, and collapses on sole blank tab", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("overview", null, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "files" }, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "browser" }, nextId);
  assert.equal(state.tabs.length, 3);

  // Activate middle tab (files) and close it -> activates right neighbor (browser)
  state = activateSidebarTab(state, state.tabs[1].id);
  let closed = closeSidebarTab(state, state.tabs[1].id, nextId);
  assert.equal(closed.shouldCollapseSidebar, false);
  assert.deepEqual(closed.next.tabs.map((t) => t.extensionId), ["overview", "browser"]);
  assert.equal(getActiveSidebarExtensionId(closed.next), "browser");

  // Close browser -> activates left neighbor (overview)
  closed = closeSidebarTab(closed.next, closed.next.tabs[1].id, nextId);
  assert.equal(closed.shouldCollapseSidebar, false);
  assert.deepEqual(closed.next.tabs.map((t) => t.extensionId), ["overview"]);
  assert.equal(getActiveSidebarExtensionId(closed.next), "overview");

  // Close last content tab (overview) -> transitions to a fresh blank New Tab instead of collapsing
  closed = closeSidebarTab(closed.next, closed.next.tabs[0].id, nextId);
  assert.equal(closed.shouldCollapseSidebar, false);
  assert.deepEqual(closed.next.tabs.map((t) => t.extensionId), ["blank"]);

  // Closing the sole blank tab requests collapsing the sidebar
  const collapse = closeSidebarTab(closed.next, closed.next.tabs[0].id, nextId);
  assert.equal(collapse.shouldCollapseSidebar, true);
});

test("reconcileSidebarTabs prunes unavailable extensions while respecting pending plugin prefixes", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("wiki", null, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "plugin:keyline-terminal:terminal" }, nextId);

  // Before plugins settle, keep plugin: tabs while pruning unavailable wiki
  const pending = reconcileSidebarTabs(
    state,
    new Set(["overview", "files", "browser"]),
    nextId,
    { keepPendingPrefixes: ["plugin:"] },
  );
  assert.deepEqual(pending.tabs.map((t) => t.extensionId), ["plugin:keyline-terminal:terminal"]);

  // Once settled without terminal plugin, falls back cleanly to a blank tab
  const settled = reconcileSidebarTabs(pending, new Set(["overview", "files", "browser"]), nextId);
  assert.deepEqual(settled.tabs.map((t) => t.extensionId), ["blank"]);
});

test("detectLauncherUrlInput distinguishes web URLs from regular panel search queries", () => {
  assert.equal(detectLauncherUrlInput("https://github.com/keyline"), "https://github.com/keyline");
  assert.equal(detectLauncherUrlInput("github.com/keyline"), "https://github.com/keyline");
  assert.equal(detectLauncherUrlInput("localhost:5173"), "http://localhost:5173");
  assert.equal(detectLauncherUrlInput("127.0.0.1:8080/health"), "http://127.0.0.1:8080/health");
  assert.equal(detectLauncherUrlInput("终端"), null);
  assert.equal(detectLauncherUrlInput("open files"), null);
  assert.equal(detectLauncherUrlInput(""), null);
});
