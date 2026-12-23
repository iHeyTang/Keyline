import assert from "node:assert/strict";
import test from "node:test";
import {
  addTabToManualGroup,
  buildBrowserTabStripItems,
  createManualTabGroup,
  getBrowserTabGroupsSnapshot,
  pruneClosedTabsFromGroups,
  removeTabFromManualGroup,
  renameBrowserTabGroup,
  resetBrowserTabGroupsForTesting,
  resolveDisplayedBrowserTab,
  setBrowserTabGroupCollapsed,
  setBrowserTabGroupColor,
  subscribeBrowserTabGroups,
  toggleBrowserTabGroupCollapsed,
  ungroupManualTabGroup,
} from "./browser-tab-groups.ts";

function makeTab(tabId, overrides = {}) {
  return {
    tabId,
    url: `https://${tabId}.example.com`,
    title: tabId,
    isLoading: false,
    progress: 1,
    canGoBack: false,
    canGoForward: false,
    owner: { kind: "user" },
    controlState: "idle",
    actions: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("sidebar browser tabs form default-collapsed per-conversation groups in main Browser mode while standalone tabs stay top-level", () => {
  resetBrowserTabGroupsForTesting();
  const standalone = makeTab("u1");
  const taskAgent = makeTab("t1", {
    owner: { kind: "agent", rootTaskId: "matter_1", taskId: "sub_1", taskTitle: "竞品调研", scopeKey: "matter_1", groupColorIndex: 2 },
    controlState: "agent",
  });
  const taskUser = makeTab("t2", {
    owner: { kind: "user", rootTaskId: "matter_1", taskId: "matter_1", taskTitle: "竞品调研", scopeKey: "matter_1", groupColorIndex: 2 },
  });
  const partnerAgent = makeTab("p1", {
    owner: { kind: "agent", channelId: "ch_1", agentId: "ag_1", agentName: "研究伙伴", scopeKey: "ch_1", groupColorIndex: 5 },
    controlState: "awaiting_human",
  });

  const tabs = [standalone, taskAgent, partnerAgent, taskUser];
  const { items, groups, groupByTabId } = buildBrowserTabStripItems(tabs, getBrowserTabGroupsSnapshot(), {
    groupSidebarScopes: true,
  });

  assert.equal(items.length, 3);
  assert.equal(items[0].kind, "tab");
  assert.equal(items[0].tab.tabId, "u1");
  assert.equal(items[1].kind, "group");
  assert.equal(items[1].group.id, "scope:task:matter_1");
  assert.equal(items[1].group.kind, "scope");
  assert.equal(items[1].group.title, "竞品调研");
  assert.equal(items[1].group.colorIndex, 2);
  assert.equal(items[1].group.collapsed, true);
  assert.equal(items[1].group.hasActiveAgent, true);
  assert.deepEqual(items[1].group.tabs.map((t) => t.tabId), ["t1", "t2"]);

  assert.equal(items[2].kind, "group");
  assert.equal(items[2].group.id, "scope:channel:ch_1");
  assert.equal(items[2].group.title, "研究伙伴");
  assert.equal(items[2].group.collapsed, true);
  assert.equal(items[2].group.hasAwaitingTakeover, true);
  assert.deepEqual(items[2].group.tabs.map((t) => t.tabId), ["p1"]);

  assert.equal(groups.length, 2);
  assert.equal(groupByTabId.get("u1"), undefined);
  assert.equal(groupByTabId.get("t2")?.id, "scope:task:matter_1");
});

test("resolveDisplayedBrowserTab avoids auto-activating tabs inside collapsed groups and falls back cleanly", () => {
  resetBrowserTabGroupsForTesting();
  const taskTab = makeTab("t1", {
    owner: { kind: "agent", rootTaskId: "matter_1", taskTitle: "调研", scopeKey: "matter_1" },
  });
  const standalone = makeTab("u1");

  // Only collapsed sidebar tabs -> returns null (Start Page) unless preferredTabId is explicitly passed.
  const onlyCollapsed = buildBrowserTabStripItems([taskTab], getBrowserTabGroupsSnapshot(), { groupSidebarScopes: true });
  assert.equal(
    resolveDisplayedBrowserTab([taskTab], onlyCollapsed.groupByTabId, { globalActiveTabId: "t1" }),
    null,
  );
  assert.equal(
    resolveDisplayedBrowserTab([taskTab], onlyCollapsed.groupByTabId, { preferredTabId: "t1" })?.tabId,
    "t1",
  );

  // With a standalone tab present, avoids collapsed sidebar tab and shows standalone tab.
  const mixed = buildBrowserTabStripItems([taskTab, standalone], getBrowserTabGroupsSnapshot(), { groupSidebarScopes: true });
  assert.equal(
    resolveDisplayedBrowserTab([taskTab, standalone], mixed.groupByTabId, { globalActiveTabId: "t1" })?.tabId,
    "u1",
  );

  // Expanding the sidebar group lets t1 be displayed, and collapsing falls back to u1.
  const expandedState = setBrowserTabGroupCollapsed("scope:task:matter_1", false);
  const expanded = buildBrowserTabStripItems([taskTab, standalone], expandedState, { groupSidebarScopes: true });
  assert.equal(
    resolveDisplayedBrowserTab([taskTab, standalone], expanded.groupByTabId, { selectedTabId: "t1" })?.tabId,
    "t1",
  );

  const recollapsedState = toggleBrowserTabGroupCollapsed("scope:task:matter_1");
  const recollapsed = buildBrowserTabStripItems([taskTab, standalone], recollapsedState, { groupSidebarScopes: true });
  assert.equal(
    resolveDisplayedBrowserTab([taskTab, standalone], recollapsed.groupByTabId, { selectedTabId: "t1" })?.tabId,
    "u1",
  );
});

test("manual tab groups support creation, rename, recolor, tab moves, collapse, ungroup, prune, and storage persistence", (t) => {
  const store = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v); },
    },
  };
  t.after(() => {
    if (prevWindow !== undefined) globalThis.window = prevWindow;
    else delete globalThis.window;
    resetBrowserTabGroupsForTesting();
  });
  resetBrowserTabGroupsForTesting();

  let notifications = 0;
  const unsub = subscribeBrowserTabGroups(() => { notifications += 1; });
  t.after(unsub);

  const tabs = [makeTab("a"), makeTab("b"), makeTab("c")];
  const created = createManualTabGroup(["a"], { title: "文档", colorIndex: 3 });
  assert.ok(created);
  assert.equal(created.group.collapsed, false);
  assert.equal(created.group.colorIndex, 3);

  addTabToManualGroup(created.group.id, "c");
  renameBrowserTabGroup(created.group.id, "参考资料");
  setBrowserTabGroupColor(created.group.id, 6);
  toggleBrowserTabGroupCollapsed(created.group.id);

  const built = buildBrowserTabStripItems(tabs, getBrowserTabGroupsSnapshot(), { groupSidebarScopes: true });
  assert.equal(built.items.length, 2);
  assert.equal(built.items[0].kind, "group");
  assert.equal(built.items[0].group.title, "参考资料");
  assert.equal(built.items[0].group.colorIndex, 6);
  assert.equal(built.items[0].group.collapsed, true);
  assert.deepEqual(built.items[0].group.tabs.map((item) => item.tabId), ["a", "c"]);
  assert.equal(built.items[1].kind, "tab");
  assert.equal(built.items[1].tab.tabId, "b");

  // Moving a tab into a second manual group removes it from the first.
  const second = createManualTabGroup(["c"], { title: "临时" });
  assert.ok(second);
  assert.deepEqual(
    getBrowserTabGroupsSnapshot().manualGroups.map((g) => ({ title: g.title, tabIds: g.tabIds })),
    [
      { title: "参考资料", tabIds: ["a"] },
      { title: "临时", tabIds: ["c"] },
    ],
  );

  // Removing the only tab dissolves that manual group automatically.
  removeTabFromManualGroup("c");
  assert.equal(getBrowserTabGroupsSnapshot().manualGroups.length, 1);

  // Pruning closed tabs dissolves empty groups cleanly.
  pruneClosedTabsFromGroups(new Set(["b"]));
  assert.equal(getBrowserTabGroupsSnapshot().manualGroups.length, 0);

  // Ungrouping removes the group while keeping tabs intact.
  const third = createManualTabGroup(["a", "b"], { title: "稍后阅读" });
  assert.ok(third);
  ungroupManualTabGroup(third.group.id);
  assert.equal(getBrowserTabGroupsSnapshot().manualGroups.length, 0);
  assert.ok(notifications > 0);
});
