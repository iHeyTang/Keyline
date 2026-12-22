import assert from "node:assert/strict";
import test from "node:test";

import { ControlledBrowserManager } from "./browser/browser-manager.ts";

const human = { actor: "human" };
const run = { actor: "agent", taskId: "task", agentId: "agent", runId: "run" };
const url = "https://example.com/";

function makeHost() {
  const tabs = new Map();
  const rejected = new Set();
  const hostCall = async (method, args) => {
    if (rejected.has(method)) throw new Error("host refused the operation");
    switch (method) {
      case "browser_tab_create":
        tabs.set(args.tabId, { tabId: args.tabId, url: args.url, title: "Example" });
        return tabs.get(args.tabId);
      case "browser_tab_navigate":
        if (args.url) tabs.get(args.tabId).url = args.url;
        return tabs.get(args.tabId);
      case "browser_tab_list":
        return [...tabs.values()];
      case "browser_tab_close":
        tabs.delete(args.tabId);
        return { ok: true };
      case "browser_tab_close_all":
        tabs.clear();
        return { ok: true };
      default:
        return { ok: true };
    }
  };
  return { tabs, rejected, hostCall };
}

function manager(hostCall) {
  return new ControlledBrowserManager({ hostCall, reclaimCompletedTabs: true });
}

test("completed temporary tabs are reclaimed while user, shown, new-run and takeover tabs survive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  const browser = manager(host.hostCall);
  const open = (context, options) => browser.open({ url, newTab: true, context, ...options });
  const temporary = await open(run);
  const shown = await open(run, { reveal: true });
  const manual = await open(human);
  const takeover = await open(run);
  browser.beginManualTakeover(takeover.tabId);
  const reused = await open(run);
  const active = await open({ ...run, runId: "different" });
  browser.markRunCompleted(run.runId);
  await browser.open({ tabId: reused.tabId, url, context: { ...run, runId: "next" } });
  assert.equal(host.tabs.size, 6);
  t.mock.timers.tick(5 * 60_000);
  await new Promise(setImmediate);
  assert.equal(host.tabs.has(temporary.tabId), false);
  assert.deepEqual([...host.tabs.keys()].sort(), [shown, manual, takeover, reused, active].map((tab) => tab.tabId).sort());
  assert.deepEqual(browser.getStatus().tabs.map((tab) => tab.tabId).sort(), [...host.tabs.keys()].sort());
});

test("a new manager recovers native tabs without granting a new agent access", async () => {
  const host = makeHost();
  const previous = manager(host.hostCall);
  const old = [];
  for (let i = 0; i < 15; i++) {
    old.push(await previous.open({ url, newTab: true, context: i === 0 ? human : run }));
  }
  previous.markRunCompleted(run.runId);
  const browser = manager(host.hostCall);
  assert.equal(browser.getStatus().tabs.length, 0);
  assert.equal(host.tabs.size, 15);
  await browser.reconcileHostTabs();
  const fresh = await browser.open({ url, newTab: true, context: run });
  assert.equal(host.tabs.size, 16);
  assert.equal(browser.getStatus().tabs.length, 16);
  assert.deepEqual(browser.listTabs(run).map((tab) => tab.tabId), [fresh.tabId]);
  await assert.rejects(browser.closeTab({ tabId: old[0].tabId, context: run }), /无权/);
  await browser.reconcileHostTabs();
  assert.equal(browser.getStatus().tabs.length, 16);
  await browser.closeAll();
  assert.equal(host.tabs.size, 0);
  assert.equal(browser.getStatus().tabs.length, 0);
});

test("a host rejection preserves the tab and its takeover until a close succeeds", async () => {
  const host = makeHost();
  const browser = manager(host.hostCall);
  const tab = await browser.open({ url, context: run });
  browser.beginManualTakeover(tab.tabId);
  host.rejected.add("browser_tab_close");
  host.rejected.add("browser_tab_close_all");
  await assert.rejects(browser.closeTab({ tabId: tab.tabId, context: human }), /host refused/);
  await assert.rejects(browser.closeAll(), /host refused/);
  assert.equal(browser.getStatus().tabs[0].controlState, "human");
  assert.equal(host.tabs.size, 1);
  host.rejected.delete("browser_tab_close");
  await browser.closeTab({ tabId: tab.tabId, context: human });
  assert.equal(browser.getStatus().tabs.length, 0);
  assert.equal(host.tabs.size, 0);
});

test("reconnect keeps existing tabs when inventory fails and prunes only confirmed missing tabs", async () => {
  const host = makeHost();
  const browser = manager(host.hostCall);
  const active = await browser.open({ url, newTab: true, context: run });
  const gone = await browser.open({ url, context: human });
  host.tabs.delete(gone.tabId);
  host.rejected.add("browser_tab_list");
  await browser.reconcileHostTabs();
  assert.equal(browser.getStatus().tabs.length, 2);
  host.rejected.delete("browser_tab_list");
  await browser.reconcileHostTabs();
  assert.deepEqual(browser.getStatus().tabs.map((tab) => tab.tabId), [active.tabId]);
  assert.deepEqual(browser.listTabs(run).map((tab) => tab.tabId), [active.tabId]);
});

test("a tab requested during close-all is created after the host confirms the close", async () => {
  const host = makeHost();
  let finishClose;
  const pending = new Promise((resolve) => { finishClose = resolve; });
  const browser = manager(async (method, args) => {
    if (method === "browser_tab_close_all") await pending;
    return host.hostCall(method, args);
  });
  const previous = await browser.open({ url, context: human });
  const closing = browser.closeAll();
  const popup = browser.handleNativeEvent({ type: "new_tab", parentTabId: previous.tabId, url });
  const opening = browser.open({ url, context: human });
  finishClose();
  const [, opened] = await Promise.all([closing, opening, popup]);
  assert.deepEqual([...host.tabs.keys()], [opened.tabId]);
  assert.deepEqual(browser.getStatus().tabs.map((tab) => tab.tabId), [opened.tabId]);
});

test("ending a run cancels its open request while host reconciliation is pending", async () => {
  const host = makeHost();
  let finishList;
  const pending = new Promise((resolve) => { finishList = resolve; });
  const browser = manager(async (method, args) => {
    if (method === "browser_tab_list") await pending;
    return host.hostCall(method, args);
  });
  const reconciliation = browser.reconcileHostTabs();
  const opening = assert.rejects(browser.open({ url, context: run }), /已结束/);
  browser.markRunCompleted(run.runId);
  finishList();
  await Promise.all([opening, reconciliation]);
  assert.equal(host.tabs.size, 0);
});

test("closing during native creation waits for the native tab to exist", async () => {
  const host = makeHost();
  let createStarted;
  const started = new Promise((resolve) => { createStarted = resolve; });
  let finishCreate;
  const pending = new Promise((resolve) => { finishCreate = resolve; });
  const browser = manager(async (method, args) => {
    if (method === "browser_tab_create") {
      createStarted(args.tabId);
      await pending;
    }
    return host.hostCall(method, args);
  });
  const opening = browser.open({ url, context: human });
  const tabId = await started;
  const closing = browser.closeTab({ tabId, context: human });
  await Promise.resolve();
  finishCreate();
  await Promise.allSettled([opening, closing]);
  assert.equal((await closing).ok, true);
  assert.equal(browser.getStatus().tabs.length, 0);
  assert.equal(host.tabs.size, 0);
});

async function advance(t, ms = 60_000) {
  t.mock.timers.tick(ms);
  await new Promise(setImmediate);
}

test("repeated checks reuse a single background page even after switching back to a work product", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  let navigations = 0;
  const browser = manager((method, args) => {
    if (method === "browser_tab_navigate") navigations++;
    return host.hostCall(method, args);
  });
  const work = await browser.open({ url, context: run, reveal: true });
  browser.setVisibleTab(work.tabId);
  const search = new Set();
  for (let i = 0; i < 30; i++) {
    if (i === 15) browser.setVisibleTab(null);
    const params = { url: url + i, context: run };
    const lookup = await browser.open(params);
    search.add(lookup.tabId);
    await browser.switchTab({ tabId: work.tabId, context: run });
    assert.equal((await browser.open(params)).tabId, lookup.tabId);
    await browser.switchTab({ tabId: work.tabId, context: run });
  }
  assert.equal(search.size, 1);
  assert.equal(navigations, 29);
  assert.equal(host.tabs.size, 2);
  assert.equal(host.tabs.get(work.tabId).url, url);
  assert.deepEqual(browser.listTabs(run).map(t => t.temporary), [false, true]);
  await assert.rejects(browser.closeTab({ tabId: work.tabId, context: run }), /已保留/);
  browser.markRunCompleted(run.runId);
  await advance(t);
  assert.deepEqual([...host.tabs.keys()], [work.tabId]);
});

test("concurrent opens share only identical destinations and keep independent defaults across runs", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  const gate = Promise.withResolvers();
  const browser = manager(async (method, args) => {
    if (method === "browser_tab_create") await gate.promise;
    return host.hostCall(method, args);
  });
  const other = { ...run, runId: "parallel" };
  const start = (path, context = run) => browser.open({ url: url + path, context });
  const opens = Promise.all([start("a"), start("a"), start("b"), start("a", other)]);
  await new Promise(setImmediate);
  assert.equal(browser.getStatus().tabs.length, 3);
  gate.resolve();
  const [first, same, another, parallel] = await opens;
  assert.equal(same.tabId, first.tabId);
  assert.notEqual(another.tabId, first.tabId);
  assert.notEqual(parallel.tabId, first.tabId);
  assert.deepEqual(browser.listTabs(other).map(t => t.tabId), [parallel.tabId]);
  await assert.rejects(browser.closeTab({ tabId: parallel.tabId, context: run }), /其他运行/);
  await browser.switchTab({ tabId: another.tabId, context: run });
  assert.equal((await start("c", other)).tabId, parallel.tabId);
  assert.equal((await start("d")).tabId, another.tabId);
  browser.markRunCompleted(run.runId);
  await advance(t, 1);
  assert.deepEqual([...host.tabs.keys()], [another.tabId, parallel.tabId]);
  const next = { ...run, runId: "next" };
  await browser.switchTab({ tabId: another.tabId, context: next });
  await advance(t);
  assert.equal(host.tabs.size, 2);
  browser.markRunCompleted(next.runId);
  await advance(t);
  assert.deepEqual([...host.tabs.keys()], [parallel.tabId]);
});

test("a passive selection protects only until hidden, deliberate interaction and user pages stay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  const browser = manager(host.hostCall);
  const user = await browser.open({ url, context: { ...run, actor: "human" } });
  const clicked = await browser.open({ url, newTab: true, context: run });
  browser.activateTab(clicked.tabId);
  const fallback = await browser.open({ url, newTab: true, context: run });
  browser.setVisibleTab(fallback.tabId, true);
  assert.equal(browser.visibleContext(run), undefined);
  assert.equal(browser.listTabs(run).some(t => t.temporary), false);
  browser.markRunCompleted(run.runId);
  await advance(t);
  assert.equal(host.tabs.size, 3);
  browser.setVisibleTab(fallback.tabId);
  assert.match(browser.visibleContext(run), new RegExp(fallback.tabId));
  const ref = browser.createReference({ tabId: fallback.tabId, url, scopeId: "task:" + run.taskId, ambient: true });
  assert.equal(ref.source, "page");
  browser.setVisibleTab(null);
  await advance(t);
  assert.deepEqual([...host.tabs.keys()], [user.tabId, clicked.tabId]);
  await browser.closeScopeTabs(run.taskId, true);
  assert.deepEqual([...host.tabs.keys()], [user.tabId]);
});

test("completion limits warm pages across tasks and retries after recording or host failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  const browser = manager(host.hostCall);
  const pages = [];
  for (let i = 0; i < 8; i++) {
    const context = { ...run, taskId: "task-" + i, runId: "run-" + i };
    pages.push((await browser.open({ url, context })).tabId);
    browser.markRunCompleted(context.runId);
  }
  await advance(t, 1);
  assert.deepEqual([...host.tabs.keys()], pages.slice(-3));
  browser.startRecording({ tabId: pages.at(-1) });
  host.rejected.add("browser_tab_close");
  await advance(t);
  assert.equal(host.tabs.size, 3);
  host.rejected.clear();
  await advance(t);
  assert.deepEqual([...host.tabs.keys()], [pages.at(-1)]);
  browser.stopRecording();
  await advance(t);
  assert.equal(host.tabs.size, 0);
});

test("agent popups do not take the viewport, duplicate or escape the run's temporary tab limit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  const browser = manager(host.hostCall);
  const parent = await browser.open({ url, context: run });
  const popup = path => browser.handleNativeEvent({ type: "new_tab", parentTabId: parent.tabId, url: url + path });
  await Promise.all([popup("first"), popup("first")]);
  assert.equal(host.tabs.size, 2);
  assert.equal(browser.getStatus().activeTabId, parent.tabId);
  assert.equal(browser.listTabs(run).find(tab => tab.isActive).url, url + "first");
  for (let i = 0; i < 50; i++) await popup(i);
  assert.equal(host.tabs.size, 16);
  await assert.rejects(browser.open({ url, context: run, newTab: true }), /browser_tabs/);
  browser.markRunCompleted(run.runId);
  await popup("late");
  assert.equal(host.tabs.size, 16);
  await advance(t);
  assert.equal(host.tabs.size, 0);
});

test("native metadata does not repeatedly wake a page, renderer loss invalidates stale actions and references", async () => {
  const host = makeHost();
  let evaluations = 0;
  const browser = manager((method, args) => {
    if (method === "browser_tab_eval") evaluations++;
    return host.hostCall(method, args);
  });
  const { tabId } = await browser.open({ url, context: run });
  const meta = args => browser.handleNativeEvent({ type: "meta", tabId, isLoading: false, ...args });
  const ref = browser.createReference({ tabId, url, scopeId: "task:task", selection: "before" });
  await meta({ title: "ready" });
  await meta({ title: "updated" });
  assert.equal(evaluations, 1);
  await meta({ documentGeneration: 1, documentLost: true });
  assert.equal(evaluations, 1);
  await meta({ documentGeneration: 1, documentLost: false });
  assert.equal(evaluations, 2);
  await assert.rejects(browser.snapshot({ tabId: ref.id, context: run }), /引用已失效/);
  await assert.rejects(browser.click({ tabId, selector: "#submit", context: run }), /browser_snapshot/);
});

test("failed navigation is not reported as a matching page on retry", async () => {
  const host = makeHost();
  const browser = manager(host.hostCall);
  const first = await browser.open({ url, context: run });
  const next = { url: url + "next", context: run };
  host.rejected.add("browser_tab_navigate");
  await assert.rejects(browser.open(next), /host refused/);
  host.rejected.clear();
  assert.equal((await browser.open(next)).tabId, first.tabId);
  assert.equal(host.tabs.get(first.tabId).url, next.url);
});

test("a user taking control during creation keeps the page after cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = makeHost();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const browser = manager(async (method, args) => {
    if (method === "browser_tab_create") {
      started.resolve(args.tabId);
      await finish.promise;
    }
    return host.hostCall(method, args);
  });
  const opening = assert.rejects(browser.open({ url, context: run }), /已结束/);
  const tabId = await started.promise;
  browser.beginManualTakeover(tabId);
  browser.markRunCompleted(run.runId);
  finish.resolve();
  await opening;
  await advance(t);
  assert.equal(host.tabs.has(tabId), true);
  assert.equal(browser.getStatus().tabs[0].controlState, "human");
});
