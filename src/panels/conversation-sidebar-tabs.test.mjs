import assert from "node:assert/strict";
import test from "node:test";
import {
  BLANK_SIDEBAR_EXTENSION_ID,
  activateSidebarTab,
  bindBrowserTabToSidebarTab,
  bindFilesStateToSidebarTab,
  bindSideChatChannelToSidebarTab,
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

test("default sidebar tab group starts with a single blank New Tab launcher and '+' opens new blank tabs", () => {
  const nextId = makeSeq();
  const state = createInitialSidebarTabGroup(undefined, null, nextId);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, "blank-1");
  assert.equal(isBlankSidebarTab(getActiveSidebarTab(state)), true);
  assert.equal(getActiveSidebarExtensionId(state), BLANK_SIDEBAR_EXTENSION_ID);

  // Browser-style '+': clicking '+' appends another blank tab
  const second = openNewBlankSidebarTab(state, nextId);
  assert.deepEqual(second.tabs.map((t) => [t.id, t.extensionId]), [
    ["blank-1", "blank"],
    ["blank-2", "blank"],
  ]);
  assert.equal(second.activeTabId, "blank-2");

  // Optional reuseActiveBlank still works when requested
  assert.equal(openNewBlankSidebarTab(state, nextId, { reuseActiveBlank: true }), state);
});

test("launching from a blank tab transforms it into a fresh multi-open instance while programmatic reveals reuse existing tabs", () => {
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

  // Open another blank tab, then pick Files again -> opens a SECOND independent Files tab!
  state = openNewBlankSidebarTab(state, nextId);
  assert.equal(state.tabs.length, 3);
  state = openExtensionInSidebarTabs(state, { extensionId: "files" }, nextId);
  assert.deepEqual(state.tabs.map((t) => [t.id, t.extensionId]), [
    ["blank-1", "plugin:keyline-terminal:terminal"],
    ["blank-2", "files"],
    ["blank-3", "files"],
  ]);
  assert.equal(state.activeTabId, "blank-3");

  // Programmatic reveal from a non-blank tab focuses the existing Terminal tab instead of duplicating
  state = openExtensionInSidebarTabs(state, { extensionId: "plugin:keyline-terminal:terminal" }, nextId);
  assert.equal(state.tabs.length, 3);
  assert.equal(state.activeTabId, "blank-1");

  // Explicit multiInstance from a non-blank tab still appends a new independent instance
  state = openExtensionInSidebarTabs(
    state,
    { extensionId: "plugin:keyline-terminal:terminal", multiInstance: true },
    nextId,
  );
  assert.equal(state.tabs.length, 4);
  assert.equal(state.tabs[3].extensionId, "plugin:keyline-terminal:terminal");
  assert.equal(state.activeTabId, state.tabs[3].id);
});

test("multi-tool tabs support both distinct tools and multiple instances of the same micro-tool", () => {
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

  // Programmatic handoff from a non-blank tab updates matching tool tab payload
  state = openExtensionInSidebarTabs(
    state,
    { extensionId: "tools", tool: { toolId: "tool-ga", initialInput: { range: "7d" }, nonce: 3 }, title: "GA 日报" },
    nextId,
  );
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, state.tabs[0].id);
  assert.deepEqual(state.tabs[0].tool?.initialInput, { range: "7d" });

  // Open a blank tab, choose generic "Tools" picker, then bind to an already-open tool -> keeps BOTH independent tabs!
  state = openNewBlankSidebarTab(state, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "tools" }, nextId);
  assert.equal(state.tabs.length, 3);
  const pickerTabId = state.activeTabId;
  state = bindToolToSidebarTab(state, pickerTabId, { toolId: "tool-quote" }, "报价对比表");
  assert.equal(state.tabs.length, 3);
  assert.equal(state.activeTabId, pickerTabId);
  assert.deepEqual(state.tabs.map((t) => t.tool?.toolId), ["tool-ga", "tool-quote", "tool-quote"]);
});

test("closing tabs selects neighbor and collapses sidebar when closing the sole tab", () => {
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

  // Close sole remaining content tab (overview) -> resets to a fresh blank tab and requests collapsing the sidebar
  closed = closeSidebarTab(closed.next, closed.next.tabs[0].id, nextId);
  assert.equal(closed.shouldCollapseSidebar, true);
  assert.equal(closed.closedTab?.extensionId, "overview");
  assert.deepEqual(closed.next.tabs.map((t) => t.extensionId), ["blank"]);

  // Closing the sole blank tab also requests collapsing the sidebar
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

test("browser sidebar tabs bind 1:1 to browserTabId, support multi-page tabs, and report closedTab on close", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("blank", null, nextId);

  // Open an unbound browser tab from blank launcher (Start Page)
  state = openExtensionInSidebarTabs(state, { extensionId: "browser" }, nextId);
  assert.deepEqual(state.tabs.map((t) => [t.id, t.extensionId, t.browserTabId]), [["blank-1", "browser", null]]);

  // Binding a newly navigated webpage binds 1:1 to that outer sidebar tab
  state = bindBrowserTabToSidebarTab(state, "blank-1", "btab-github", "GitHub");
  assert.equal(state.tabs[0].browserTabId, "btab-github");
  assert.equal(state.tabs[0].title, "GitHub");

  // Opening a second webpage appends a second outer browser tab instead of hijacking the first
  state = openExtensionInSidebarTabs(
    state,
    { extensionId: "browser", browserTabId: "btab-feishu", title: "飞书" },
    nextId,
  );
  assert.deepEqual(state.tabs.map((t) => [t.extensionId, t.browserTabId]), [
    ["browser", "btab-github"],
    ["browser", "btab-feishu"],
  ]);
  assert.equal(state.activeTabId, state.tabs[1].id);

  // Re-opening the same browserTabId focuses its existing outer tab rather than duplicating
  state = openExtensionInSidebarTabs(state, { extensionId: "browser", browserTabId: "btab-github" }, nextId);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, "blank-1");

  // Closing an outer browser tab reports closedTab with its bound browserTabId for resource recycling
  const closed = closeSidebarTab(state, "blank-1", nextId);
  assert.equal(closed.closedTab?.browserTabId, "btab-github");
  assert.deepEqual(closed.next.tabs.map((t) => t.browserTabId), ["btab-feishu"]);
});

test("sidechat sidebar tabs bind 1:1 to sideChatChannelId, support multi-open threads, and reset cleanly", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("blank", null, nextId);

  // Open first fresh sidechat from blank tab
  state = openExtensionInSidebarTabs(state, { extensionId: "sidechat" }, nextId);
  assert.deepEqual(state.tabs.map((t) => [t.id, t.extensionId, t.sideChatChannelId]), [["blank-1", "sidechat", null]]);

  // Bind created sidechat channel 1:1 to the first tab
  state = bindSideChatChannelToSidebarTab(state, "blank-1", "sidechat:aaa111", "卡顿原因分析");
  assert.equal(state.tabs[0].sideChatChannelId, "sidechat:aaa111");
  assert.equal(state.tabs[0].title, "卡顿原因分析");

  // Open a second parallel sidechat via '+' -> blank -> sidechat
  state = openNewBlankSidebarTab(state, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "sidechat" }, nextId);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tabs[1].sideChatChannelId, null);

  // Opening an existing saved sidechat channel transforms the active unbound sidechat tab in-place
  state = openExtensionInSidebarTabs(state, {
    extensionId: "sidechat",
    sideChatChannelId: "sidechat:bbb222",
    title: "方案 B 对比",
  }, nextId);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tabs[1].sideChatChannelId, "sidechat:bbb222");

  // Re-opening sidechat:aaa111 focuses tab 0 without duplicating
  state = openExtensionInSidebarTabs(state, { extensionId: "sidechat", sideChatChannelId: "sidechat:aaa111" }, nextId);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, "blank-1");

  // Resetting a tab to a fresh thread clears sideChatChannelId & title
  state = bindSideChatChannelToSidebarTab(state, "blank-1", null);
  assert.equal(state.tabs[0].sideChatChannelId, null);
  assert.equal(state.tabs[0].title, undefined);
});

test("files sidebar tabs persist per-tab filesState and title across switches and multi-open instances", () => {
  const nextId = makeSeq();
  let state = createInitialSidebarTabGroup("overview", null, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "files" }, nextId);
  const filesTab1 = state.activeTabId;

  const openDocState = {
    fileFilter: "all",
    userPickedFilter: true,
    subpath: "",
    showHidden: false,
    inlineFileOpen: false,
    selectedFileTarget: null,
    inlineSharedOpen: true,
    selectedSharedKey: "doc:doc-handbook",
    fallbackArtifact: null,
    iconKind: "markdown",
  };

  // Binding opened document persists state and tab title on that exact files tab
  state = bindFilesStateToSidebarTab(state, filesTab1, openDocState, "产品设计原则手册");
  assert.deepEqual(state.tabs[1].filesState, openDocState);
  assert.equal(state.tabs[1].title, "产品设计原则手册");

  // Re-binding an equal snapshot is referentially stable (no render churn)
  const sameRef = bindFilesStateToSidebarTab(state, filesTab1, { ...openDocState }, "产品设计原则手册");
  assert.equal(sameRef, state);

  // Opening a second files tab keeps tab 1's opened doc isolated while tab 2 binds a local folder file
  state = openNewBlankSidebarTab(state, nextId);
  state = openExtensionInSidebarTabs(state, { extensionId: "files" }, nextId);
  const filesTab2 = state.activeTabId;
  const localFileState = {
    fileFilter: "local",
    userPickedFilter: true,
    rootKey: "repo",
    subpath: "src/panels",
    showHidden: true,
    inlineFileOpen: true,
    selectedFileTarget: {
      scope: "matter",
      taskId: "task-1",
      rootKey: "repo",
      relativePath: "src/panels/ConversationSidebar.tsx",
      name: "ConversationSidebar.tsx",
      mimeType: "text/tsx",
      size: 1024,
      updatedAt: 1700000000000,
    },
    inlineSharedOpen: false,
    selectedSharedKey: null,
    fallbackArtifact: null,
    iconKind: "code",
  };
  state = bindFilesStateToSidebarTab(state, filesTab2, localFileState, "ConversationSidebar.tsx");
  assert.equal(state.tabs[1].filesState?.selectedSharedKey, "doc:doc-handbook");
  assert.equal(state.tabs[1].title, "产品设计原则手册");
  assert.equal(state.tabs[2].filesState?.selectedFileTarget?.relativePath, "src/panels/ConversationSidebar.tsx");
  assert.equal(state.tabs[2].title, "ConversationSidebar.tsx");

  // Returning to file list updates inlineSharedOpen=false and clears title back to default
  const backToListState = { ...openDocState, inlineSharedOpen: false, iconKind: null };
  state = bindFilesStateToSidebarTab(state, filesTab1, backToListState, null);
  assert.equal(state.tabs[1].filesState?.inlineSharedOpen, false);
  assert.equal(state.tabs[1].title, undefined);

  // Stale or non-files tab bindings are safely ignored
  assert.equal(bindFilesStateToSidebarTab(state, state.tabs[0].id, openDocState, "Oops"), state);
  assert.equal(bindFilesStateToSidebarTab(state, "tab-from-other-matter", openDocState, "Oops"), state);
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
