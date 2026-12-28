import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  buildClickScript,
  buildPageMetaScript,
  buildReferenceSnapshotScript,
  buildScrollScript,
  buildSnapshotScript,
  buildTypeScript,
} from "./browser/page-scripts.ts";
import { EmbeddedWebViewDriver } from "./browser/webview-driver.ts";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import { assertSafeHttpUrl, normalizeUserAddressInput } from "./browser/types.ts";
import { formatRemoteApprovalPrompt, parseOwnerApprovalReply } from "./connectors/remote-approval.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { TeamOrchestrator } from "./orchestrator.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function createFakeEmbeddedDriver() {
  const pages = new Map();
  const calls = [];
  const revealed = [];

  return {
    pages,
    calls,
    revealed,
    async createTab(tabId, url) {
      calls.push(["createTab", tabId, url]);
      const title = url === "about:blank" ? "" : `Page ${new URL(url).hostname}`;
      pages.set(tabId, { url, title, elements: [{ ref: "e1", tag: "button", label: "继续" }] });
      return { url, title };
    },
    async navigate(tabId, action, url) {
      calls.push(["navigate", tabId, action, url]);
      const page = pages.get(tabId) ?? { url: "about:blank", title: "" };
      if (action === "url" && url) {
        page.url = url;
        page.title = url === "about:blank" ? "" : `Page ${new URL(url).hostname}`;
      }
      pages.set(tabId, page);
      return { url: page.url, title: page.title };
    },
    async readLocation(tabId) { return pages.get(tabId); },
    async readReference(tabId, selector) {
      const page = pages.get(tabId);
      calls.push(["readReference", tabId, selector]);
      return {
        url: page.url, title: page.title, textExcerpt: selector ? "提交" : "页面内容", elements: [],
        ...(selector ? { target: { cssSelector: selector, tagName: "button" } } : {}),
      };
    },
    async snapshot(tabId) {
      calls.push(["snapshot", tabId]);
      const page = pages.get(tabId) ?? { url: "", title: "", elements: [] };
      return {
        url: page.url,
        title: page.title,
        textExcerpt: `Body of ${page.url}`,
        elements: page.elements ?? [],
      };
    },
    async click(tabId, target) {
      calls.push(["click", tabId, target]);
      const page = pages.get(tabId) ?? { url: "", title: "" };
      return { ok: true, url: page.url, title: page.title, clickedLabel: target.ref || target.selector };
    },
    async type(tabId, target) {
      calls.push(["type", tabId, target]);
      const page = pages.get(tabId) ?? { url: "", title: "" };
      return { ok: true, url: page.url, title: page.title };
    },
    async scroll(tabId, direction, amountPx) {
      calls.push(["scroll", tabId, direction, amountPx]);
      return { scrollY: amountPx ?? 640, scrollHeight: 2400 };
    },
    async screenshot(tabId) {
      calls.push(["screenshot", tabId]);
      return { base64: Buffer.from(`png:${tabId}`).toString("base64"), mimeType: "image/png" };
    },
    async closeTab(tabId) {
      calls.push(["closeTab", tabId]);
      pages.delete(tabId);
    },
    async closeAllTabs() {
      calls.push(["closeAllTabs"]);
      pages.clear();
    },
    async revealTab(payload) {
      calls.push(["revealTab", payload]);
      revealed.push(payload);
    },
  };
}

test("URL validation enforces http/https and normalizes user omnibox queries", () => {
  assert.equal(assertSafeHttpUrl("example.com/path"), "https://example.com/path");
  assert.equal(assertSafeHttpUrl("http://127.0.0.1:8080/app"), "http://127.0.0.1:8080/app");
  assert.equal(assertSafeHttpUrl("about:blank", true), "about:blank");
  assert.equal(assertSafeHttpUrl("", true), "about:blank");
  assert.throws(() => assertSafeHttpUrl("file:///etc/passwd"));
  assert.throws(() => assertSafeHttpUrl("javascript:alert(1)"));
  assert.throws(() => assertSafeHttpUrl("data:text/html,<h1>hi</h1>"));

  assert.equal(normalizeUserAddressInput("github.com/openai"), "https://github.com/openai");
  assert.equal(normalizeUserAddressInput("localhost:3000"), "http://localhost:3000/");
  assert.equal(normalizeUserAddressInput("127.0.0.1:8080/api"), "http://127.0.0.1:8080/api");
  assert.equal(
    normalizeUserAddressInput("Keyline browser design"),
    "https://www.bing.com/search?q=Keyline%20browser%20design",
  );
  assert.equal(normalizeUserAddressInput(""), "about:blank");
});

test("page-scripts snapshot, click, type, scroll, and meta execute cleanly in a DOM sandbox", () => {
  let clicked = false;
  let scrolledY = 0;

  const inputEl = {
    nodeType: 1,
    tagName: "INPUT",
    type: "text",
    value: "",
    id: "search-box",
    attrs: new Map([["placeholder", "搜索关键词"]]),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    hasAttribute(k) { return this.attrs.has(k); },
    getBoundingClientRect() { return { width: 200, height: 32 }; },
    focus() {},
    scrollIntoView() {},
    dispatchEvent() {},
    closest() { return null; },
  };

  const btnEl = {
    nodeType: 1,
    tagName: "BUTTON",
    innerText: "提交搜索",
    attrs: new Map(),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    hasAttribute(k) { return this.attrs.has(k); },
    getBoundingClientRect() { return { width: 90, height: 32 }; },
    focus() {},
    scrollIntoView() {},
    dispatchEvent() {},
    click() { clicked = true; },
    closest() { return null; },
  };

  const allNodes = [inputEl, btnEl];
  const sandbox = {
    location: { href: "https://demo.example.com/search" },
    window: {
      location: { href: "https://demo.example.com/search" },
      scrollY: 0,
      pageYOffset: 0,
      innerHeight: 800,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      scrollTo: ({ top }) => { scrolledY = top; sandbox.window.scrollY = top; },
      scrollBy: ({ top }) => { scrolledY += top; sandbox.window.scrollY = scrolledY; },
    },
    document: {
      title: "Demo Search",
      body: { innerText: "欢迎使用搜索页面", scrollHeight: 2000 },
      documentElement: { scrollHeight: 2000 },
      getElementById: () => null,
      querySelectorAll: (sel) => (sel === "[data-kl-ref]"
        ? allNodes.filter((n) => n.hasAttribute("data-kl-ref"))
        : allNodes),
      querySelector: (sel) => {
        const match = sel.match(/data-kl-ref="([^"]+)"/);
        if (match) return allNodes.find((n) => n.getAttribute("data-kl-ref") === match[1]) ?? null;
        return null;
      },
    },
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    MouseEvent: class FakeMouseEvent { constructor(type) { this.type = type; } },
    PointerEvent: class FakePointerEvent { constructor(type) { this.type = type; } },
    KeyboardEvent: class FakeKeyEvent { constructor(type) { this.type = type; } },
  };
  sandbox.globalThis = sandbox;

  const snap = JSON.parse(vm.runInNewContext(buildSnapshotScript({ maxElements: 10 }), sandbox));
  assert.equal(snap.url, "https://demo.example.com/search");
  assert.equal(snap.title, "Demo Search");
  assert.equal(snap.elements.length, 2);
  assert.equal(snap.elements[0].ref, "e1");
  assert.equal(snap.elements[1].ref, "e2");

  const typeRes = JSON.parse(vm.runInNewContext(buildTypeScript({ ref: "e1", text: "Keyline" }), sandbox));
  assert.equal(typeRes.ok, true);
  assert.equal(inputEl.value, "Keyline");

  const clickRes = JSON.parse(vm.runInNewContext(buildClickScript({ ref: "e2" }), sandbox));
  assert.equal(clickRes.ok, true);
  assert.equal(clicked, true);

  const scrollRes = JSON.parse(vm.runInNewContext(buildScrollScript("down", 500), sandbox));
  assert.equal(scrollRes.scrollY, 500);

  const metaRes = JSON.parse(vm.runInNewContext(buildPageMetaScript(), sandbox));
  assert.equal(metaRes.title, "Demo Search");
});

test("EmbeddedWebViewDriver routes every hostCall by tabId", async () => {
  const hostCalls = [];
  const driver = new EmbeddedWebViewDriver(async (method, args) => {
    hostCalls.push({ method, args });
    if (method === "browser_tab_create") return { tabId: args.tabId, url: args.url, title: "Home" };
    if (method === "browser_tab_navigate") return { tabId: args.tabId, url: args.url ?? "https://a.test", title: "Nav" };
    if (method === "browser_tab_eval") return { result: JSON.stringify({ url: "https://a.test", title: "Eval", textExcerpt: "ok", elements: [] }) };
    if (method === "browser_tab_screenshot") return { base64: "AAAA", mimeType: "image/png" };
    return { ok: true };
  });

  const created = await driver.createTab("tab_1", "https://a.test");
  assert.equal(created.title, "Home");
  await driver.snapshot("tab_1");
  await driver.screenshot("tab_1");
  await driver.revealTab({ tabId: "tab_1", reason: "login" });
  await driver.closeTab("tab_1");

  assert.deepEqual(
    hostCalls.map((c) => [c.method, c.args.tabId]),
    [
      ["browser_tab_create", "tab_1"],
      ["browser_tab_eval", "tab_1"],
      ["browser_tab_screenshot", "tab_1"],
      ["browser_reveal_tab", "tab_1"],
      ["browser_tab_close", "tab_1"],
    ],
  );
});

test("ControlledBrowserManager isolates concurrent tasks, agents, and user tabs cleanly", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    resolveOwnerLabels: ({ taskId, rootTaskId, agentId }) => ({
      taskTitle: (rootTaskId || taskId) === "task-A" ? "竞品调研" : (rootTaskId || taskId) === "task-B" ? "报销审批" : undefined,
      agentName: agentId === "agent-1" ? "研发助手" : agentId === "agent-2" ? "审校助手" : undefined,
    }),
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });

  // 1. User opens a personal tab first -> becomes active tab
  const userTab = await manager.open({ url: "https://github.com", context: { actor: "human" } });
  assert.equal(manager.getSnapshot().activeTabId, userTab.tabId);

  // 2. Task A / Agent 1 opens a tab -> must NOT steal user's active tab!
  const ctxA1 = { actor: "agent", rootTaskId: "task-A", taskId: "task-A", agentId: "agent-1", runId: "run-1", channelId: "ch-1" };
  const tabA1 = await manager.open({ url: "https://site-a.example.com", context: ctxA1 });
  assert.notEqual(tabA1.tabId, userTab.tabId);
  assert.equal(manager.getSnapshot().activeTabId, userTab.tabId);

  // 3. Task B / Agent 2 simultaneously opens a tab -> separate isolated tab!
  const ctxB2 = { actor: "agent", rootTaskId: "task-B", taskId: "task-B", agentId: "agent-2", runId: "run-2", channelId: "ch-2" };
  const tabB2 = await manager.open({ url: "https://site-b.example.com", context: ctxB2 });
  assert.notEqual(tabB2.tabId, tabA1.tabId);

  // 4. Same Task A, different collaborator Agent 2 -> separate tab, SAME task group color, adjacent to tabA1!
  const ctxA2 = { actor: "agent", rootTaskId: "task-A", taskId: "subtask-A2", agentId: "agent-2", runId: "run-3", channelId: "ch-1" };
  const tabA2 = await manager.open({ url: "https://docs-a.example.com", context: ctxA2 });
  assert.notEqual(tabA2.tabId, tabA1.tabId);

  const snap = manager.getSnapshot();
  assert.equal(snap.tabs.length, 4);
  const idxA1 = snap.tabs.findIndex((t) => t.tabId === tabA1.tabId);
  const idxA2 = snap.tabs.findIndex((t) => t.tabId === tabA2.tabId);
  assert.equal(idxA2, idxA1 + 1, "tabs from same task should sit adjacent in the tab strip");
  assert.equal(snap.tabs[idxA1].owner.groupColorIndex, snap.tabs[idxA2].owner.groupColorIndex);
  assert.equal(snap.tabs[idxA1].owner.taskTitle, "竞品调研");
  assert.equal(snap.tabs[idxA1].owner.agentName, "研发助手");
  assert.equal(snap.tabs[idxA2].owner.agentName, "审校助手");

  // 5. Cross-ownership protection: Agent 1 cannot snapshot/click/close Agent 2's tab or User's tab
  await assert.rejects(() => manager.snapshot({ tabId: tabB2.tabId, context: ctxA1 }), /无权操作/);
  await assert.rejects(() => manager.click({ tabId: userTab.tabId, ref: "e1", context: ctxA1 }), /无权操作/);
  await assert.rejects(() => manager.closeTab({ tabId: tabA2.tabId, context: ctxA1 }), /无权操作/);

  // 6. Agent 1 can open a second tab in its own scope, list only its own tabs, and switch between them
  const tabA1Second = await manager.open({ url: "https://compare.example.com", newTab: true, context: ctxA1 });
  const a1Tabs = manager.listTabs(ctxA1);
  assert.equal(a1Tabs.length, 2);
  assert.ok(a1Tabs.every((t) => t.tabId === tabA1.tabId || t.tabId === tabA1Second.tabId));
  manager.switchTab({ tabId: tabA1.tabId, context: ctxA1 });
  const snapA1 = await manager.snapshot({ context: ctxA1 });
  assert.equal(snapA1.tabId, tabA1.tabId);

  // 7. Batch close Task A tabs leaves user tab and Task B tab intact
  const afterCloseA = await manager.closeScopeTabs("task-A");
  assert.deepEqual(
    afterCloseA.tabs.map((t) => t.tabId).sort(),
    [userTab.tabId, tabB2.tabId].sort(),
  );
});

test("User interaction auto-pauses only the touched agent tab while other agents keep running", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });

  const ctx1 = { actor: "agent", rootTaskId: "task-1", agentId: "agent-1", runId: "run-1", channelId: "ch-1" };
  const ctx2 = { actor: "agent", rootTaskId: "task-2", agentId: "agent-2", runId: "run-2", channelId: "ch-2" };

  const tab1 = await manager.open({ url: "https://one.example.com", context: ctx1 });
  const tab2 = await manager.open({ url: "https://two.example.com", context: ctx2 });

  // User clicks directly inside tab1 -> auto-pauses ONLY tab1
  await manager.handleNativeEvent({ type: "user_interact", tabId: tab1.tabId });
  const pausedSnap = manager.getSnapshot();
  assert.equal(pausedSnap.tabs.find((t) => t.tabId === tab1.tabId)?.controlState, "human");
  assert.equal(pausedSnap.tabs.find((t) => t.tabId === tab2.tabId)?.controlState, "agent");

  // Agent 1's next call waits on tab1's manual gate
  let agent1Resolved = false;
  const agent1Pending = manager.click({ ref: "e1", context: ctx1 }).then((res) => {
    agent1Resolved = true;
    return res;
  });

  // Agent 2 on tab2 executes immediately with zero blocking!
  const agent2Res = await manager.click({ ref: "e1", context: ctx2 });
  assert.equal(agent2Res.ok, true);
  assert.equal(agent1Resolved, false);

  // Handback invalidates the old intent even when the URL did not change.
  await manager.resumeFromHuman(tab1.tabId);
  await assert.rejects(agent1Pending, /browser_snapshot/);
  assert.equal(agent1Resolved, false);
  await assert.rejects(manager.click({ ref: "e1", context: ctx1 }), /browser_snapshot/);
  await manager.snapshot({ context: ctx1 });
  assert.equal((await manager.click({ ref: "e1", context: ctx1 })).ok, true);

  // Completing run-1 transitions tab1 to idle without closing it
  manager.markRunCompleted("run-1");
  assert.equal(manager.getSnapshot().tabs.find((t) => t.tabId === tab1.tabId)?.controlState, "idle");
  assert.equal(manager.getSnapshot().tabs.find((t) => t.tabId === tab2.tabId)?.controlState, "agent");
});

test("stopping or closing a manual takeover cancels queued actions; a changed page requires a fresh snapshot", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver });
  const context = { actor: "agent", agentId: "a", channelId: "chat" };
  const { tabId } = await manager.open({ url: "https://studio.example/work", context });
  manager.beginManualTakeover(tabId);
  const click = assert.rejects(manager.click({ tabId, context, ref: "e1" }), /已停止/);
  await assert.rejects(manager.closeTab({ tabId, context }), /接管/);
  await manager.cancelTakeover(tabId);
  await click;

  manager.beginManualTakeover(tabId);
  const type = assert.rejects(manager.type({ tabId, context, ref: "e2", text: "draft" }), /browser_snapshot/);
  // A login redirect can finish before native navigation notifications arrive.
  driver.pages.get(tabId).url = "https://studio.example/other";
  await manager.resumeFromHuman(tabId);
  await type;
  assert.equal((await manager.snapshot({ tabId, context })).url, "https://studio.example/other");

  manager.beginManualTakeover(tabId);
  const closed = assert.rejects(manager.click({ tabId, context, ref: "e3" }), /关闭/);
  await manager.closeTab({ tabId, context: { actor: "human" } });
  await closed;
  assert.equal(driver.calls.some(([name]) => name === "click" || name === "type"), false);
});

test("login approval shares a manual pause, blocks concurrent commands, and releases only on approval", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    driver,
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });
  const context = { actor: "agent", agentId: "a", channelId: "chat", runId: "run" };
  const { tabId } = await manager.open({ url: "https://studio.example/", context });
  const params = { ...context, tabId, reason: "login", summary: "请登录" };
  manager.beginManualTakeover(tabId);
  const reading = manager.snapshot({ tabId, context });
  const takeover = manager.requestHumanTakeover(params);
  await assert.rejects(manager.requestHumanTakeover(params), /等待人工接管/);
  assert.equal((await takeover).resumed, true);
  assert.equal((await reading).tabId, tabId);
  assert.equal(manager.getSnapshot().tabs[0].controlState, "agent");

  let decide;
  const rejected = new ControlledBrowserManager({
    driver,
    requestTakeoverApproval: (_, __, created) => new Promise(resolve => {
      decide = resolve;
      created({ id: "approval" });
    }),
    resolveApproval: (id, status, note, chosenOptionId) => {
      assert.equal(id, "approval");
      decide({ status, note, chosenOptionId });
    },
  });
  const fresh = await rejected.open({ url: "https://studio.example/login", context });
  const login = rejected.requestHumanTakeover({ ...params, tabId: fresh.tabId });
  const click = assert.rejects(rejected.click({ context, ref: "e1" }), /已停止/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(driver.calls.some(([name]) => name === "click"), false);
  await rejected.cancelTakeover(fresh.tabId);
  assert.equal((await login).cancelled, true);
  await click;
  assert.equal(rejected.getSnapshot().tabs[0].controlState, "idle");
});

test("Native meta updates and target=_blank new_tab inherit parent tab ownership", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    resolveOwnerLabels: () => ({ taskTitle: "资料收集", agentName: "研究伙伴" }),
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });

  const ctx = { actor: "agent", rootTaskId: "task-research", agentId: "agent-r", runId: "run-r", channelId: "ch-r" };
  const parent = await manager.open({ url: "https://root.example.com", context: ctx });

  await manager.handleNativeEvent({
    type: "meta",
    tabId: parent.tabId,
    url: "https://root.example.com/loaded",
    title: "已加载标题",
    isLoading: false,
    progress: 1,
    canGoBack: true,
    canGoForward: false,
  });
  const afterMeta = manager.getSnapshot().tabs[0];
  assert.equal(afterMeta.title, "已加载标题");
  assert.equal(afterMeta.canGoBack, true);

  // target="_blank" spawns child tab with identical owner & group
  await manager.handleNativeEvent({
    type: "new_tab",
    parentTabId: parent.tabId,
    url: "https://child.example.com/detail",
  });
  const snap = manager.getSnapshot();
  assert.equal(snap.tabs.length, 2);
  const child = snap.tabs[1];
  assert.equal(child.owner.kind, "agent");
  assert.equal(child.owner.scopeKey, "task-research");
  assert.equal(child.owner.agentId, "agent-r");
  assert.equal(child.owner.groupColorIndex, afterMeta.owner.groupColorIndex);
});

test("Native-created about:blank OAuth popup is adopted without duplicate createTab and restores parent on tab_closed", async () => {
  const driver = createFakeEmbeddedDriver();
  let createTabCalls = 0;
  const closedTabs = [];
  const origCreate = driver.createTab.bind(driver);
  const origClose = driver.closeTab.bind(driver);
  driver.createTab = async (...args) => {
    createTabCalls += 1;
    return origCreate(...args);
  };
  driver.closeTab = async (tabId) => {
    closedTabs.push(tabId);
    return origClose(tabId);
  };

  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });

  const parent = await manager.open({ url: "https://superun.example/web/login", context: { actor: "human" } });
  assert.equal(createTabCalls, 1);

  await manager.handleNativeEvent({
    type: "new_tab",
    tabId: "tab_oauth001",
    nativeCreated: true,
    parentTabId: parent.tabId,
    url: "about:blank",
  });
  // Native popup already exists in WKWebView — must adopt without calling driver.createTab again.
  assert.equal(createTabCalls, 1);
  let snap = manager.getSnapshot();
  assert.equal(snap.tabs.length, 2);
  assert.equal(snap.activeTabId, "tab_oauth001");
  assert.equal(snap.tabs[1].tabId, "tab_oauth001");
  assert.equal(snap.tabs[1].url, "about:blank");

  await manager.handleNativeEvent({
    type: "meta",
    tabId: "tab_oauth001",
    url: "https://open.weixin.qq.com/connect/qrconnect?appid=wx123",
    title: "微信登录",
    isLoading: false,
  });
  snap = manager.getSnapshot();
  assert.equal(snap.tabs[1].url, "https://open.weixin.qq.com/connect/qrconnect?appid=wx123");

  // window.close() emits tab_closed -> removes popup and switches active tab back to opener.
  await manager.handleNativeEvent({
    type: "tab_closed",
    tabId: "tab_oauth001",
    parentTabId: parent.tabId,
  });
  snap = manager.getSnapshot();
  assert.equal(snap.tabs.length, 1);
  assert.equal(snap.activeTabId, parent.tabId);

  // Rejected native popup (unknown parent) cleans up native WKWebView via driver.closeTab.
  await manager.handleNativeEvent({
    type: "new_tab",
    tabId: "tab_orphan01",
    nativeCreated: true,
    parentTabId: "tab_missing",
    url: "about:blank",
  });
  assert.ok(closedTabs.includes("tab_orphan01"));
});

test("requestHumanTakeover reveals exact tab and integrates with TeamOrchestrator + remote IM approval", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-browser-test-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const orchestrator = new TeamOrchestrator(store, {
    onStateChange: () => {},
    onPublish: () => {},
    onTickBackground: () => {},
  });
  onCleanup(() => orchestrator.close());
  const driver = createFakeEmbeddedDriver();
  const agents = store.workspace.listAgents();
  const agent = agents[0];
  const submission = store.begin({
    requestId: "req-takeover",
    text: "帮我登录后台",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
  }, "帮我登录后台");

  let createdApproval = null;
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    resolveOwnerLabels: () => ({ taskTitle: "登录后台", agentName: agent.name }),
    requestTakeoverApproval: (input, signal, onCreated) =>
      orchestrator.requestApprovalDecision(input, signal, (approval) => {
        createdApproval = approval;
        onCreated?.(approval);
      }),
    resolveApproval: (approvalId, status, note, chosenOptionId) =>
      orchestrator.resolveApproval(approvalId, status, note, chosenOptionId),
  });
  onCleanup(() => manager.closeAll());

  const ctx = {
    actor: "agent",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    runId: submission.runId,
  };
  const opened = await manager.open({ url: "https://portal.example.com/login", context: ctx });

  const takeoverPromise = manager.requestHumanTakeover({
    tabId: opened.tabId,
    reason: "login",
    summary: "请扫码登录后台账号",
    channelId: DEFAULT_CHANNEL_ID,
    runId: submission.runId,
    agentId: agent.id,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.ok(createdApproval, "takeover should create a browser_takeover approval");
  assert.equal(createdApproval.detail?.tabId, opened.tabId);
  assert.equal(driver.revealed.length, 1);
  assert.equal(driver.revealed[0].tabId, opened.tabId);
  assert.equal(manager.getSnapshot().awaitingTakeoverCount, 1);

  const prompt = formatRemoteApprovalPrompt({
    approval: createdApproval,
    shortCode: "A1",
    agentName: agent.name,
  });
  assert.match(prompt, /扫码 \/ 账号登录/);
  const parsed = parseOwnerApprovalReply("A1 已完成，已登录", [
    { shortCode: "A1", approval: createdApproval },
  ]);
  assert.equal(parsed?.status, "approved");

  orchestrator.resolveApproval(createdApproval.id, parsed.status, parsed.note, parsed.chosenOptionId);
  const outcome = await takeoverPromise;
  assert.equal(outcome.resumed, true);
  assert.equal(outcome.tabId, opened.tabId);
  assert.equal(manager.getSnapshot().awaitingTakeoverCount, 0);
});

test("remote runtime approvals put the concrete review reason before the command summary", () => {
  const reason = "将在远端共享分支增加提交，请核对目标分支。";
  const summary = "检查本地差异并运行测试。";
  const prompt = formatRemoteApprovalPrompt({
    shortCode: "A1",
    approval: {
      title: "许可终端操作",
      actionKind: "destructive_command",
      summary,
      detail: { source: "runtime_permission", aiAutoReview: { decision: "ask", reason } },
    },
  });
  assert.ok(prompt.indexOf(reason) >= 0);
  assert.ok(prompt.indexOf(summary) > prompt.indexOf(reason));
});

test("rapid conversation clicks reuse one native preview in order without reloading identical URLs", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver, hostCall: async () => ({}) });
  const chat = { channelId: "chat", agentId: "p" };
  const urls = ["https://canvas.example/a#one", "https://canvas.example/a#two", "https://other.example/b"];
  const results = await Promise.all(urls.map((url) => manager.openPreview(url, chat)));
  const { tabId } = results[0];
  assert.deepEqual(results.map((r) => r.isNewTab), [true, false, false]);
  assert.deepEqual(results.map((r) => r.tabId), [tabId, tabId, tabId]);
  assert.equal((await manager.openPreview(urls[2], chat)).tabId, tabId);
  assert.deepEqual(driver.calls, [
    ["createTab", tabId, urls[0]],
    ["navigate", tabId, "url", urls[1]],
    ["navigate", tabId, "url", urls[2]],
  ]);
  assert.equal(manager.getStatus().tabs[0].preview, true);
  await manager.closeTab({ tabId, context: { actor: "human" } });
  assert.notEqual((await manager.openPreview(urls[0], chat)).tabId, tabId);
  await assert.rejects(manager.openPreview(urls[1], {}));
  await assert.rejects(manager.openPreview("file:///local", chat));
});

test("previews cannot replace a manual tab, a partner's page or a different conversation", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver, hostCall: async () => ({}) });
  const chat = { channelId: "same", agentId: "p" };
  const agent = await manager.open({ url: "https://example.com/agent", context: chat });
  const manual = await manager.open({ url: "https://example.com/manual", newTab: true, context: { ...chat, actor: "human" } });
  const preview = await manager.openPreview("https://example.com/chat", chat);
  const task = await manager.openPreview("https://example.com/task", { rootTaskId: "same", taskId: "sub" });
  const other = await manager.openPreview("https://example.com/other", { ...chat, channelId: "other" });
  assert.equal((await manager.openPreview("https://example.com/root", { taskId: "same" })).tabId, task.tabId);
  assert.equal((await manager.openPreview("https://example.com/next", chat)).tabId, preview.tabId);
  assert.equal(driver.pages.size, 5);
  for (const tab of [agent, manual, other]) assert.equal(driver.pages.get(tab.tabId).url, tab.url);
  assert.equal(manager.getStatus().tabs.filter((tab) => tab.preview).length, 3);
});

test("activating a tab preserves reuse, while keeping it or interacting with the page protects it", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver, hostCall: async () => ({}) });
  const open = (name) => manager.openPreview("https://example.com/" + name, { channelId: "c" });
  const a = await open("a");
  manager.activateTab(a.tabId);
  assert.equal((await open("b")).tabId, a.tabId);
  assert.ok(!manager.keepTab(a.tabId).tabs[0].preview);
  const c = await open("c");
  assert.notEqual(c.tabId, a.tabId);
  await manager.handleNativeEvent({ type: "user_edit", tabId: c.tabId });
  assert.ok(!manager.getStatus().tabs.some((tab) => tab.preview));
  const d = await open("d");
  assert.notEqual(d.tabId, c.tabId);
  await manager.handleNativeEvent({ type: "user_interact", tabId: d.tabId });
  assert.ok(!manager.getStatus().tabs.some((tab) => tab.preview));
  assert.notEqual((await open("e")).tabId, d.tabId);
  assert.equal(driver.pages.get(d.tabId).url, d.url);
  assert.equal(driver.pages.get(c.tabId).url, c.url);
  assert.equal(driver.pages.get(a.tabId).url, "https://example.com/b");
});

test("manual toolbar navigation keeps the tab, background load events do not", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver, hostCall: async () => ({}) });
  for (const action of ["back", "forward", "url", "reload", "stop"]) {
    const { tabId, url } = await manager.openPreview("https://example.com/" + action, { taskId: "t" });
    await manager.handleNativeEvent({ type: "meta", tabId, url, title: "Ready", isLoading: false });
    assert.equal(manager.getStatus().tabs.find((t) => t.tabId === tabId).preview, true);
    await manager.navigate({ action, tabId, url: "https://example.com/typed", context: { actor: "human" } });
    assert.ok(!manager.getStatus().tabs.some((tab) => tab.preview));
  }
  assert.equal(driver.pages.size, 5);
});

test("deferred interaction checks keep the page on interaction, failure, or manual keep while checking", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver, hostCall: async () => ({}) });
  const open = (name) => manager.openPreview("https://example.com/" + name, { taskId: "t" });
  driver.hasPreviewInteraction = async () => false;
  const a = await open("a");
  assert.equal((await open("b")).tabId, a.tabId);
  driver.hasPreviewInteraction = async () => true;
  const c = await open("c");
  assert.notEqual(c.tabId, a.tabId);
  driver.hasPreviewInteraction = async () => { throw new Error("unavailable"); };
  const d = await open("d");
  assert.notEqual(d.tabId, c.tabId);
  driver.hasPreviewInteraction = async (id) => { manager.keepTab(id); return false; };
  assert.notEqual((await open("e")).tabId, d.tabId);
  assert.equal(driver.pages.size, 4);
});

test("implicit opens respect the requested profile even when a private tab was most recently used", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver, hostCall: async () => ({}) });
  const context = { agentId: "p", channelId: "chat" };
  const url = "https://canvas.example/art";
  const first = await manager.open({ url, context });
  const work = await manager.open({ url, context, profileId: "work" });
  const temp = await manager.open({ url, context, profileId: "ephemeral" });
  assert.equal(new Set([first.tabId, work.tabId, temp.tabId]).size, 3);
  assert.equal((await manager.open({ url, context })).tabId, first.tabId);
  assert.equal((await manager.open({ url, context, profileId: "work" })).tabId, work.tabId);
  assert.equal((await manager.open({ url, context, tabId: temp.tabId })).tabId, temp.tabId);
  await assert.rejects(manager.open({ url, context, tabId: work.tabId, profileId: "default" }), /配置不一致/);
  assert.equal((await manager.snapshot({ context })).tabId, temp.tabId);
  assert.equal((await manager.open({ url, context, profileId: "default", reveal: true })).tabId, first.tabId);
});

test("presenting a scoped work product keeps the current viewport, manual control and page state intact", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    driver, hostCall: async () => ({}),
    requestTakeoverApproval: async () => assert.fail("no approval for showing a page"),
  });
  const context = { agentId: "p1", channelId: "chat", taskId: "child", rootTaskId: "matter" };
  const url = "https://studio.example/work?project=1&token=private#frame";
  const human = await manager.open({ url, context: { actor: "human" } });
  const work = await manager.open({ context, url });
  const scratch = await manager.open({ context, url: "https://search.example", newTab: true });
  assert.equal(driver.revealed.length, 0);
  assert.equal(manager.visibleContext(context), undefined);
  manager.setVisibleTab(human.tabId);
  assert.equal(manager.visibleContext(context), undefined);
  manager.setVisibleTab(work.tabId);
  const hint = manager.visibleContext(context);
  assert.ok(hint.includes(work.tabId));
  assert.ok(hint.includes("studio.example"));
  assert.doesNotMatch(hint, /private|project=|frame/);
  assert.equal(manager.visibleContext({ ...context, rootTaskId: "other" }), undefined);
  assert.equal(manager.visibleContext({ ...context, agentId: "p2" }), undefined);
  const reused = await manager.open({ context, url, reveal: true });
  assert.equal(reused.isNewTab, false);
  assert.equal(reused.tabId, work.tabId);
  assert.equal(driver.calls.some(([key]) => key === "navigate"), false);
  assert.equal(driver.revealed[0].reason, "present");
  assert.equal(driver.revealed[0].rootTaskId, "matter");
  assert.equal(manager.getStatus().activeTabId, human.tabId);
  assert.equal(manager.getStatus().awaitingTakeoverCount, 0);
  const lookup = await manager.open({ context, url: "https://research.example/" });
  assert.notEqual(lookup.tabId, work.tabId);
  assert.equal(driver.revealed.length, 1);
  assert.equal(driver.pages.get(work.tabId).url, url);
  const next = await manager.open({ context, url: "https://studio.example/work?project=2", reveal: true });
  assert.notEqual(work.tabId, next.tabId);
  assert.notEqual(scratch.tabId, next.tabId);
  const other = await manager.open({ context: { ...context, agentId: "p2" }, url, reveal: true });
  assert.notEqual(other.tabId, work.tabId);
  manager.beginManualTakeover(work.tabId);
  await manager.switchTab({ context, tabId: work.tabId, reveal: true });
  assert.equal(manager.getStatus().tabs.find(t => t.tabId === work.tabId).controlState, "human");
  const shot = await manager.screenshot({ context: { actor: "human" }, tabId: work.tabId });
  assert.equal(shot.tabId, work.tabId);
  manager.setVisibleTab(null);
  assert.equal(manager.visibleContext(context), undefined);
});

test("LocalMcpBridge exposes multi-tab embedded browser tools and enforces per-grant isolation", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-browser-test-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });
  onCleanup(() => manager.closeAll());
  const mcp = new LocalMcpBridge(store, {
    hostCall: async () => ({ ok: true }),
    browser: manager,
  });
  onCleanup(() => mcp.close());

  const agents = store.workspace.listAgents();
  const agent = agents[0];

  const grant1 = await mcp.issueToken({
    runId: "run-mcp-1",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "leader",
    agent,
    taskId: "task-mcp-1",
    rootTaskId: "task-mcp-1",
    cwd: dir,
    taskDir: dir,
    externalTrustScope: "owner",
  });
  const grant2 = await mcp.issueToken({
    runId: "run-mcp-2",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "leader",
    agent,
    taskId: "task-mcp-2",
    rootTaskId: "task-mcp-2",
    cwd: dir,
    taskDir: dir,
    externalTrustScope: "owner",
  });

  async function callMcp(grant, method, params) {
    const res = await fetch(grant.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${grant.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }

  // By default browser tools live in on-demand `browser` toolset; unlocking via keyline_toolset_help exposes them
  const initialList = await callMcp(grant1, "tools/list", {});
  assert.ok(initialList.tools.some((t) => t.name === "keyline_toolset_help"));
  assert.equal(initialList.tools.some((t) => t.name === "browser_open"), false, "browser tools stay on-demand unless hotContext.browser is set");
  const helpBrowser = JSON.parse((await callMcp(grant1, "tools/call", {
    name: "keyline_toolset_help",
    arguments: { toolset: "browser" },
  })).content[0].text);
  assert.ok(helpBrowser.tools.some((t) => t.name === "browser_open"));

  const list = await callMcp(grant1, "tools/list", {});
  const names = list.tools.map((tool) => tool.name);
  assert.ok(names.includes("browser_open"));
  assert.ok(names.includes("browser_tabs"));
  assert.ok(names.includes("browser_snapshot"));
  const openSchema = list.tools.find((tool) => tool.name === "browser_open").inputSchema;
  assert.equal("backend" in openSchema.properties, false, "external Chrome CDP backend param should be removed");

  const opened1 = JSON.parse((await callMcp(grant1, "tools/call", {
    name: "browser_open",
    arguments: { url: "https://task1.example.com" },
  })).content[0].text);
  const opened2 = JSON.parse((await callMcp(grant2, "tools/call", {
    name: "browser_open",
    arguments: { url: "https://task2.example.com" },
  })).content[0].text);

  assert.notEqual(opened1.tabId, opened2.tabId);
  assert.equal(driver.revealed.length, 0);
  assert.equal(openSchema.properties.reveal.type, "boolean");
  const shown = await callMcp(grant1, "tools/call", {
    name: "browser_open", arguments: { url: "https://task1.example.com", reveal: true },
  });
  const shownPayload = JSON.parse(shown.content[0].text);
  assert.equal(shownPayload.url, "https://task1.example.com/");
  assert.equal(shownPayload.sidebarLink, undefined, "ordinary default-profile pages should use direct URLs instead of internal tab protocol");
  const switched = await callMcp(grant1, "tools/call", {
    name: "browser_tabs", arguments: { action: "switch", tabId: opened1.tabId, reveal: true },
  });
  assert.equal(JSON.parse(switched.content[0].text).sidebarLink, undefined);
  const isolated = JSON.parse((await callMcp(grant1, "tools/call", {
    name: "browser_open", arguments: { url: "https://work.example.com", profileId: "work", reveal: true },
  })).content[0].text);
  assert.equal(isolated.sidebarLink, "keyline://browser/tab/" + isolated.tabId);
  const switchedIsolated = JSON.parse((await callMcp(grant1, "tools/call", {
    name: "browser_tabs", arguments: { action: "switch", tabId: isolated.tabId, reveal: true },
  })).content[0].text);
  assert.equal(switchedIsolated.sidebarLink, "keyline://browser/tab/" + isolated.tabId);
  assert.deepEqual(driver.revealed.map(r => r.tabId), [opened1.tabId, opened1.tabId, isolated.tabId, isolated.tabId]);

  const tabs1 = JSON.parse((await callMcp(grant1, "tools/call", {
    name: "browser_list_tabs",
    arguments: {},
  })).content[0].text).tabs;
  assert.equal(tabs1.length, 2);
  assert.equal(tabs1[0].tabId, opened1.tabId);

  // Referencing a human tab grants only the requested read to this conversation.
  const url = "https://studio.example/board?work=1";
  const user = await manager.open({ url, newTab: true, context: { actor: "human" } });
  const args = { scopeId: "task:task-mcp-1", tabId: user.tabId, url, selector: "#send", elementLabel: "提交" };
  const ref = manager.createReference(args);
  assert.equal(driver.calls.filter(([name]) => name === "readReference").length, 0);
  const snapshotRequest = { name: "browser_snapshot", arguments: { tabId: ref.id } };
  const response = await callMcp(grant1, "tools/call", snapshotRequest);
  const resolved = JSON.parse(response.content[0].text);
  assert.equal(resolved.target.cssSelector, "#send");
  assert.equal(resolved.textExcerpt, "提交");
  assert.equal(resolved.tabId, ref.id);
  await assert.rejects(callMcp(grant2, "tools/call", snapshotRequest), /引用已失效/);
  driver.readSelection = async () => ({ url, selection: "只读取这一段" });
  const quote = await manager.quoteCurrentSelection({ scopeId: args.scopeId, tabId: user.tabId, url });
  const selectionRequest = { name: "browser_snapshot", arguments: { tabId: quote.id } };
  const selection = await callMcp(grant1, "tools/call", selectionRequest);
  assert.equal(JSON.parse(selection.content[0].text).textExcerpt, "只读取这一段");
  await assert.rejects(callMcp(grant2, "tools/call", selectionRequest), /引用已失效/);
  await assert.rejects(callMcp(grant1, "tools/call", {
    name: "browser_click", arguments: { tabId: ref.id, selector: "#send" },
  }), /不存在|无权/);
  await assert.rejects(callMcp(grant1, "tools/call", {
    name: "browser_snapshot", arguments: { tabId: user.tabId },
  }), /无权/);
  assert.equal(driver.calls.some(([method]) => method === "click"), false);

  // Grant 1 trying to snapshot Grant 2's tab should error cleanly
  await assert.rejects(
    () => callMcp(grant1, "tools/call", {
      name: "browser_snapshot",
      arguments: { tabId: opened2.tabId },
    }),
    /无权操作/,
  );
});

test("reference snapshots read only the requested node and never set data attributes or read form values", () => {
  const url = "https://studio.example/test";
  const selector = "#product";
  const node = {
    localName: "button", innerText: "查看详情", getAttribute: () => null, closest: () => null,
    getBoundingClientRect: () => ({ x: 30, y: 32, width: 100, height: 54 }), querySelectorAll: () => [],
  };
  const document = {
    title: "产品图",
    body: { ...node, localName: "body", innerText: "周围的内容" },
    querySelectorAll: (q) => q === selector ? [node] : [],
  };
  const read = (target) => vm.runInNewContext(buildReferenceSnapshotScript(target), { document, location: { href: url }, URL });
  assert.equal(JSON.parse(read()).textExcerpt, "周围的内容");
  const element = JSON.parse(read(selector));
  assert.equal(element.target.cssSelector, selector);
  assert.equal(element.textExcerpt, "查看详情");
  assert.doesNotMatch(JSON.stringify(element), /周围的内容/);
  assert.equal(read("#gone"), null);
  node.currentSrc = "https://studio.example/image.jpg";
  assert.equal(JSON.parse(read(selector)).target.resourceUrl, node.currentSrc);
  node.currentSrc = "data:image/png;base64,AAAA";
  assert.equal(JSON.parse(read(selector)).target.resourceUrl, undefined);
  Object.assign(node, { localName: "input", value: "secret", closest: () => node });
  assert.doesNotMatch(read(selector), /secret|查看详情/);
  document.querySelectorAll = () => [node, node];
  assert.equal(read(selector), null);
});

test("toolbar captures only selected text and permits a page mention only for an explicitly empty selection", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver });
  const url = "https://studio.example/work?token=secret";
  const context = { actor: "agent", agentId: "a", channelId: "chat" };
  const { tabId } = await manager.openPreview(url, context);
  const args = { scopeId: "channel:chat", url, tabId };
  await assert.rejects(manager.quoteCurrentSelection(args), /无法读取/);
  let activeElement;
  let selected = { isCollapsed: false, toString: () => "  选中的段落  " };
  const webview = new EmbeddedWebViewDriver(async (method, params) => {
    assert.equal(method, "browser_tab_eval");
    assert.equal(params.tabId, tabId);
    return { result: vm.runInNewContext(params.script, {
      document: { activeElement }, window: { location: { href: url }, getSelection: () => selected },
    }) };
  });
  driver.readSelection = id => webview.readSelection(id);
  const ref = await manager.quoteCurrentSelection(args);
  assert.equal(ref.source, "selection");
  assert.doesNotMatch(JSON.stringify(ref), /token|secret/);
  const quoted = await manager.snapshot({ tabId: ref.id, context });
  assert.equal(quoted.textExcerpt, "选中的段落");
  assert.equal(quoted.url,"https://studio.example");
  assert.doesNotMatch(JSON.stringify(quoted),/token|secret|work/);
  await assert.rejects(manager.screenshot({ tabId: ref.id, context }), /选文或元素/);
  assert.equal(driver.calls.some(([method]) => method === "readReference"), false);
  selected = { isCollapsed: true };
  assert.equal((await manager.quoteCurrentSelection(args)).source, "page");
  activeElement = { closest: selector => selector.includes("input") };
  await assert.rejects(manager.quoteCurrentSelection(args), /无法读取/);
  activeElement = null;
  selected = { isCollapsed: false, toString: () => "   " };
  await assert.rejects(manager.quoteCurrentSelection(args), /无法读取/);
  selected = { isCollapsed: false, toString: () => "文".repeat(2401) };
  await assert.rejects(manager.quoteCurrentSelection(args), /超过/);
  driver.readSelection = async () => {
    await manager.handleNativeEvent({ type: "meta", tabId, url: "https://studio.example/next" });
    await manager.handleNativeEvent({ type: "meta", tabId, url });
    return { url, selection: "" };
  };
  await assert.rejects(manager.quoteCurrentSelection(args), /网页已变更/);
});

test("web mentions resolve on demand without switching focus, opening a tab or consuming takeovers", async () => {
  const driver = createFakeEmbeddedDriver();
  const mgr = new ControlledBrowserManager({ driver });
  const url = "https://studio.example/work?id=123&token=secret";
  const { tabId } = await mgr.openPreview(url, { channelId: "chat" });
  const args = { tabId, url, scopeId: "channel:chat" };
  const ref = mgr.createReference(args);
  assert.deepEqual(mgr.createReference(args), ref);
  assert.doesNotMatch(JSON.stringify(ref), /token|secret|id=123/);
  assert.throws(() => mgr.createReference({ ...args, url: url + "2" }), /已失效/);
  const selection = mgr.createReference({ ...args, selection: "标题中选中的文字" });
  const ctx = { actor: "agent", agentId: "p", channelId: "chat" };
  const current = await mgr.openPreview("https://second.example", { channelId: "chat" });
  assert.notEqual(current.tabId, tabId);
  assert.equal((await mgr.snapshot({ tabId: selection.id, context: ctx })).textExcerpt, "标题中选中的文字");
  await assert.rejects(mgr.screenshot({ tabId: selection.id, context: ctx }), /选文或元素/);
  await assert.rejects(mgr.snapshot({ tabId: ref.id, context: { ...ctx, channelId: "other" } }), /已失效/);
  assert.ok(!driver.calls.some(([kind]) => kind === "readReference"));
  assert.equal((await mgr.snapshot({ tabId: ref.id, context: ctx })).textExcerpt, "页面内容");
  assert.equal((await mgr.screenshot({ tabId: ref.id, context: ctx })).mimeType, "image/png");
  assert.equal(mgr.getStatus().activeTabId, current.tabId);
  assert.equal(mgr.getStatus().tabs.find(t => t.tabId === tabId).owner.kind, "user");
  assert.equal(driver.revealed.length, 0);
  driver.pages.get(tabId).url = "https://new.example/";
  await assert.rejects(mgr.snapshot({ tabId: ref.id, context: ctx }), /已失效/);
  await assert.rejects(mgr.screenshot({ tabId: ref.id, context: ctx }), /已失效/);
  await mgr.handleNativeEvent({ type: "meta", tabId, url: "https://new.example/" });
  await mgr.handleNativeEvent({ type: "meta", tabId, url });
  await assert.rejects(mgr.snapshot({ tabId: selection.id, context: ctx }), /已失效/);
});

test("new-task references bind only to the created matter and are invalidated during in-flight reads", async () => {
  const { formatBrowserReference } = await import("./browser/references.ts");
  const driver = createFakeEmbeddedDriver();
  const mgr = new ControlledBrowserManager({ driver });
  const url = "https://studio.example/";
  const { tabId } = await mgr.open({ url, context: { actor: "human" } });
  const ref = mgr.createReference({ tabId, url, scopeId: "new" });
  const params = { tabId: ref.id, context: { taskId: "child", rootTaskId: "root" } };
  await assert.rejects(mgr.snapshot(params), /已失效/);
  mgr.bindNewTaskReferences(formatBrowserReference(ref), "root");
  mgr.bindNewTaskReferences(formatBrowserReference(ref), "other");
  await assert.rejects(mgr.snapshot({ ...params, context: { taskId: "other" } }), /已失效/);
  assert.equal((await mgr.snapshot(params)).textExcerpt, "页面内容");
  driver.readReference = async () => {
    await mgr.closeAll();
    return { url, title: "closed", elements: [], textExcerpt: "must not be delivered" };
  };
  await assert.rejects(mgr.snapshot(params), /已失效/);
});

test("ControlledBrowserManager preserves conversation scope on human-opened tabs and supports closeAll", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    resolveOwnerLabels: ({ rootTaskId, agentId }) => ({
      ...(rootTaskId === "matter_1" ? { taskTitle: "竞品分析" } : {}),
      ...(agentId === "ag_1" ? { agentName: "小研" } : {}),
    }),
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
  });

  const taskUserTab = await manager.open({
    url: "https://example.com/task",
    newTab: true,
    context: { actor: "human", rootTaskId: "matter_1", taskId: "matter_1" },
  });
  const partnerUserTab = await manager.open({
    url: "https://example.com/chat",
    newTab: true,
    context: { actor: "human", channelId: "ch_1", agentId: "ag_1" },
  });
  const plainUserTab = await manager.open({
    url: "https://example.com/plain",
    newTab: true,
    context: { actor: "human" },
  });

  const snap = manager.getSnapshot();
  const tTask = snap.tabs.find((t) => t.tabId === taskUserTab.tabId);
  const tChat = snap.tabs.find((t) => t.tabId === partnerUserTab.tabId);
  const tPlain = snap.tabs.find((t) => t.tabId === plainUserTab.tabId);

  assert.equal(tTask.owner.kind, "user");
  assert.equal(tTask.owner.rootTaskId, "matter_1");
  assert.equal(tTask.owner.scopeKey, "matter_1");
  assert.equal(tTask.owner.taskTitle, "竞品分析");

  assert.equal(tChat.owner.kind, "user");
  assert.equal(tChat.owner.channelId, "ch_1");
  assert.equal(tChat.owner.agentId, "ag_1");
  assert.equal(tChat.owner.agentName, "小研");

  assert.deepEqual(tPlain.owner, { kind: "user" });

  await manager.closeAll();
  assert.equal(manager.getSnapshot().tabs.length, 0);
});

test("detached browser_takeover resumes via continuation follow-up instead of flipping Matter to ready_to_close", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-browser-test-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const agent = store.workspace.getSecretaryAgent();

  const activeRunIds = new Set(["run-takeover-early-exit"]);
  let tickCount = 0;
  const orchestrator = new TeamOrchestrator(store, {
    onStateChange: () => {},
    scheduleTick: () => { tickCount += 1; },
    isRunActive: (runId) => activeRunIds.has(runId),
  });
  onCleanup(() => orchestrator.close());

  const matter = store.createBackgroundTask({
    requestId: "req-matter-takeover",
    title: "Mofli 捏宠测试",
    text: "打开工坊并上传白兔参考图生成首版",
    channelId: DEFAULT_CHANNEL_ID,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });
  store.updateMatterMeta(matter.id, { status: "completed", matterPhase: "completed", disposition: "needs_action" });

  const followup = store.createBackgroundTask({
    requestId: "req-followup-takeover",
    title: "跟进：上传参考图",
    text: "打开工坊并上传参考图",
    channelId: DEFAULT_CHANNEL_ID,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  });
  const submission = store.begin({
    requestId: "req-run-takeover-early-exit",
    text: "打开工坊并上传参考图",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
  }, "打开工坊并上传参考图");
  const earlyRunId = submission.id;
  activeRunIds.clear();
  activeRunIds.add(earlyRunId);
  store.background.updateMatterMeta(followup.id, { status: "running" }, Date.now());

  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    requestTakeoverApproval: (input, signal, onCreated) => orchestrator.requestApprovalDecision(input, signal, onCreated),
    resolveApproval: (approvalId, status, note, chosenOptionId) =>
      orchestrator.resolveApproval(approvalId, status, note, chosenOptionId, "desktop"),
  });
  onCleanup(() => manager.closeAll());

  const opened = await manager.open({
    url: "https://mofli.superun.yun/studio",
    context: {
      actor: "agent",
      runId: earlyRunId,
      agentId: agent.id,
      taskId: followup.id,
      rootTaskId: matter.id,
      channelId: DEFAULT_CHANNEL_ID,
    },
  });

  const takeoverPromise = manager.requestHumanTakeover({
    tabId: opened.tabId,
    reason: "login",
    summary: "请在工坊完成手机号登录并上传 IMG_2799.JPG 后交还给我。",
    channelId: DEFAULT_CHANNEL_ID,
    taskId: followup.id,
    rootTaskId: matter.id,
    runId: earlyRunId,
    agentId: agent.id,
  });

  await new Promise((r) => setImmediate(r));
  const pendingBefore = store.workspace.listApprovals({ rootTaskId: matter.id, status: "pending" });
  assert.equal(pendingBefore.length, 1);
  assert.equal(manager.getSnapshot().tabs[0].controlState, "awaiting_human");

  // Simulate Codex ending its turn early while the user is still logging in
  activeRunIds.delete(earlyRunId);
  store.background.updateMatterMeta(followup.id, { status: "completed", finishedAt: Date.now() }, Date.now());
  orchestrator.onRunEnded(earlyRunId, "completed");
  orchestrator.onTaskRunFinished(followup.id, "completed", "已发起接管，请完成登录后点击「已完成，交还伙伴继续」。");

  // Approval MUST remain pending while the user logs in, and Matter stays in needs_boss (not completed)
  assert.equal(store.workspace.listApprovals({ rootTaskId: matter.id, status: "pending" }).length, 1);
  assert.equal(store.getMatterXray(matter.id).matter.matterPhase, "needs_boss");
  assert.equal(manager.getSnapshot().tabs[0].controlState, "awaiting_human");

  // User finishes login and hands control back
  const ticksBeforeResume = tickCount;
  await manager.resumeFromHuman(opened.tabId, "已登录并上传兔子图");
  const outcome = await takeoverPromise;

  assert.equal(outcome.resumed, true);
  assert.equal(manager.getSnapshot().tabs[0].pendingApprovalId, undefined);
  assert.equal(manager.getSnapshot().tabs[0].controlState, "idle");
  assert.ok(tickCount > ticksBeforeResume, "should schedule background tick for continuation follow-up");

  const followupsAfter = store.listFollowupsForMatter(matter.id, false);
  const continuation = store.background.findRequest(`takeover:${pendingBefore[0].id}`);
  assert.ok(continuation, "should enqueue a continuation follow-up task when takeover resolves after run exited");
  assert.equal(followupsAfter.some((f) => f.id === continuation.id), true);
  assert.equal(continuation.status, "queued");
  assert.match(continuation.title, /^承接网页接管：/);
  assert.match(continuation.text, /browser_tabs.*browser_open.*browser_snapshot/s);
  assert.doesNotMatch(continuation.text, new RegExp(opened.tabId));
  assert.match(continuation.text, /不要重复提交/);
  assert.match(continuation.text, /已登录并上传兔子图/);

  // Handback happened after the original task finished. The new task can use
  // the same browser profile, but cannot access its sibling's live tab.
  const context = {
    actor: "agent", runId: "continuation-run", agentId: agent.id,
    taskId: continuation.id, rootTaskId: matter.id, channelId: DEFAULT_CHANNEL_ID,
  };
  assert.deepEqual(manager.listTabs(context), []);
  await assert.rejects(manager.snapshot({ tabId: opened.tabId, context }), /无权操作/);
  const fresh = await manager.open({ url: opened.url, context });
  assert.notEqual(fresh.tabId, opened.tabId);
  assert.equal((await manager.snapshot({ tabId: fresh.tabId, context })).url, opened.url);

  const xrayAfter = store.getMatterXray(matter.id);
  assert.equal(xrayAfter.matter.matterPhase, "running");
  assert.equal(xrayAfter.matter.disposition, "in_progress");
  assert.match(xrayAfter.matter.bossSummary, /已完成网页接管/);
});

test("cancelling a detached browser_takeover pauses with needs_next_step without cancelling the Matter", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-browser-test-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const agent = store.workspace.getSecretaryAgent();

  const activeRunIds = new Set(["run-takeover-cancel"]);
  const orchestrator = new TeamOrchestrator(store, {
    onStateChange: () => {},
    scheduleTick: () => {},
    isRunActive: (runId) => activeRunIds.has(runId),
  });
  onCleanup(() => orchestrator.close());

  const matter = store.createBackgroundTask({
    requestId: "req-matter-takeover-cancel",
    title: "网页操作取消测试",
    text: "打开后台检查数据",
    channelId: DEFAULT_CHANNEL_ID,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });
  store.updateMatterMeta(matter.id, { status: "completed", matterPhase: "completed", disposition: "needs_action" });

  const cancelSubmission = store.begin({
    requestId: "req-run-takeover-cancel",
    text: "打开后台检查数据",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
  }, "打开后台检查数据");
  const cancelRunId = cancelSubmission.id;
  activeRunIds.clear();
  activeRunIds.add(cancelRunId);

  let approvalId = "";
  const approvalPromise = orchestrator.requestApprovalDecision({
    channelId: DEFAULT_CHANNEL_ID,
    taskId: matter.id,
    rootTaskId: matter.id,
    runId: cancelRunId,
    agentId: agent.id,
    actionKind: "browser_takeover",
    title: "网页需要你接管：扫码 / 账号登录",
    summary: "请登录后继续",
    options: [
      { id: "resume", label: "已完成，交还伙伴继续", tone: "primary" },
      { id: "cancel", label: "停止当前网页操作", tone: "destructive" },
    ],
  }, undefined, (ap) => { approvalId = ap.id; });

  activeRunIds.delete(cancelRunId);
  orchestrator.onRunEnded(cancelRunId, "completed");

  orchestrator.resolveApproval(approvalId, "rejected", "先不登了", "cancel", "desktop");
  const decision = await approvalPromise;
  assert.equal(decision.status, "rejected");
  assert.equal(decision.detached, true);

  const xray = store.getMatterXray(matter.id);
  assert.notEqual(xray.matter.matterPhase, "cancelled", "cancelling a browser step must not cancel the parent Matter");
  assert.equal(xray.matter.disposition, "needs_action");
  assert.match(xray.matter.bossSummary, /已停止当前网页操作/);
  assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);
});

test("live browser_takeover resumes in-turn without creating a duplicate continuation follow-up", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-browser-test-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const agent = store.workspace.getSecretaryAgent();

  const activeRunIds = new Set(["run-takeover-live"]);
  const orchestrator = new TeamOrchestrator(store, {
    onStateChange: () => {},
    scheduleTick: () => {},
    isRunActive: (runId) => activeRunIds.has(runId),
  });
  onCleanup(() => orchestrator.close());

  const matter = store.createBackgroundTask({
    requestId: "req-matter-takeover-live",
    title: "同轮网页接管恢复",
    text: "打开网站登录并抓取结果",
    channelId: DEFAULT_CHANNEL_ID,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });
  store.background.updateMatterMeta(matter.id, { status: "running", matterPhase: "running" }, Date.now());

  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({
    hostCall: async () => ({ ok: true }),
    driver,
    requestTakeoverApproval: (input, signal, onCreated) => orchestrator.requestApprovalDecision(input, signal, onCreated),
    resolveApproval: (approvalId, status, note, chosenOptionId) =>
      orchestrator.resolveApproval(approvalId, status, note, chosenOptionId, "desktop"),
  });
  onCleanup(() => manager.closeAll());

  const liveSubmission = store.begin({
    requestId: "req-run-takeover-live",
    text: "打开网站登录并抓取结果",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
  }, "打开网站登录并抓取结果");
  const liveRunId = liveSubmission.id;
  activeRunIds.clear();
  activeRunIds.add(liveRunId);

  const opened = await manager.open({
    url: "https://example.com/login",
    context: {
      actor: "agent",
      runId: liveRunId,
      agentId: agent.id,
      taskId: matter.id,
      rootTaskId: matter.id,
      channelId: DEFAULT_CHANNEL_ID,
    },
  });

  const takeoverPromise = manager.requestHumanTakeover({
    tabId: opened.tabId,
    reason: "login",
    summary: "请登录账号",
    channelId: DEFAULT_CHANNEL_ID,
    taskId: matter.id,
    rootTaskId: matter.id,
    runId: liveRunId,
    agentId: agent.id,
  });

  await new Promise((r) => setImmediate(r));
  await manager.resumeFromHuman(opened.tabId);
  const outcome = await takeoverPromise;

  assert.equal(outcome.resumed, true);
  assert.equal(manager.getSnapshot().tabs[0].controlState, "agent");
  assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);
  const xray = store.getMatterXray(matter.id);
  assert.equal(xray.matter.matterPhase, "running");
  assert.equal(xray.matter.bossSummary, "已完成网页接管，伙伴正在继续执行");
});

test("run end and revocation cancel waiters immediately, even if the user hands back later", async () => {
  for (const finish of ["cancelRun","markRunCompleted"]) {
    const driver = createFakeEmbeddedDriver();
    const manager = new ControlledBrowserManager({ driver });
    const context = { agentId:"a", channelId:"chat", runId:"run" };
    const { tabId } = await manager.open({url:"https://studio.example/work",context});
    manager.beginManualTakeover(tabId);
    const pending = assert.rejects(manager.click({context, ref:"e1"}),/已结束|已撤销/);
    const reading = assert.rejects(manager.snapshot({context}),/已结束|已撤销/);
    manager[finish]("run");
    await Promise.all([pending,reading]);
    await manager.resumeFromHuman(tabId);
    if (finish === "markRunCompleted") assert.equal(manager.getStatus().tabs[0].controlState,"idle");
    assert.equal(driver.calls.some(([name])=>name==="click"),false);
    const renewed = {...context,runId:finish==="cancelRun"?"run":"next"};
    await manager.snapshot({context:renewed});
    assert.ok((await manager.click({context:renewed,ref:"e1"})).ok);
  }
});

test("stopped runs cannot reacquire the page and manual popups never become an agent target", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({ driver });
  const context = {agentId:"a",taskId:"one",rootTaskId:"root",runId:"run"};
  const {tabId} = await manager.open({url:"https://studio.example/work",context});
  const sibling = {...context,taskId:"two"};
  assert.deepEqual(manager.listTabs(sibling),[]);
  await assert.rejects(manager.snapshot({context:sibling,tabId}),/无权/);
  manager.beginManualTakeover(tabId);
  await manager.handleNativeEvent({type:"new_tab",parentTabId:tabId,url:"https://studio.example/login"});
  const child = manager.getStatus().tabs.find(t=>t.tabId!==tabId);
  assert.equal(child.owner.kind,"user");
  assert.equal(manager.listTabs(context).length,1);
  await assert.rejects(manager.click({tabId:child.tabId,context,ref:"e1"}),/无权/);
  const pending = assert.rejects(manager.click({context,ref:"e1"}),/停止/);
  await manager.cancelTakeover(tabId);
  await pending;
  await assert.rejects(manager.snapshot({context}),/停止/);
  await assert.rejects(manager.type({context,ref:"e1",text:"draft"}),/停止/);
  assert.equal(driver.calls.some(([name])=>name==="click" || name==="type"),false);
});

test("suppressed review times out without unlocking; stale approval cannot survive a same-URL handback", async () => {
  const driver = createFakeEmbeddedDriver();
  const manager = new ControlledBrowserManager({driver,presentationTimeoutMs:10});
  const context={agentId:"a",channelId:"c",runId:"run"};
  const {tabId,url} = await manager.open({url:"https://studio.example/work",context,reveal:true});
  const expectedRevision=manager.actionRevision(tabId);
  manager.beginReceiptReview(tabId,context.runId);
  await assert.rejects(manager.snapshot({tabId,context}),/尚未显示/);
  assert.equal(manager.getStatus().tabs[0].controlState,"human");
  manager.setVisibleTab(tabId);
  const read=manager.snapshot({tabId,context});
  await manager.resumeFromHuman(tabId);
  await read;
  await assert.rejects(manager.click({tabId,context,ref:"e1",expectedUrl:url,expectedRevision}),/审批期间/);
  await assert.rejects(manager.type({tabId,context,ref:"e1",text:"test",expectedUrl:url+"/other"}),/审批期间/);
  assert.equal(driver.calls.some(([name])=>name==="click"||name==="type"),false);
});

test("closed conversation tabs are remembered for same-conversation reopen while excluding private profiles", async () => {
  const driver = createFakeEmbeddedDriver();
  let persisted = [];
  const manager = new ControlledBrowserManager({
    driver,
    onRememberedTabsChange: (records) => { persisted = records; },
  });
  const chatScope = { channelId: "ch_alpha", agentId: "ag_1" };
  const otherScope = { channelId: "ch_beta", agentId: "ag_1" };

  const opened = await manager.open({
    url: "http://localhost:3000/preview",
    reveal: true,
    context: { ...chatScope, runId: "run_1", actor: "agent" },
  });
  const incognito = await manager.open({
    url: "https://private.example.com/secret",
    profileId: "incognito",
    newTab: true,
    context: { ...chatScope, runId: "run_1", actor: "agent" },
  });

  await manager.closeTab({ tabId: opened.tabId, context: { actor: "human" } });
  await manager.closeTab({ tabId: incognito.tabId, context: { actor: "human" } });

  const snap = manager.getSnapshot();
  assert.equal(snap.tabs.length, 0);
  assert.equal(snap.closedTabs?.length, 1);
  assert.equal(snap.closedTabs?.[0]?.tabId, opened.tabId);
  assert.equal(snap.closedTabs?.[0]?.url, "http://localhost:3000/preview");

  assert.equal(manager.lookupScopedTab(opened.tabId, chatScope)?.live, false);
  assert.equal(manager.lookupScopedTab(opened.tabId, otherScope), null);
  assert.equal(manager.lookupScopedTab(incognito.tabId, chatScope), null);

  // Restoring from persisted records after restart preserves closed-tab lookup
  const restarted = new ControlledBrowserManager({
    driver,
    initialRememberedTabs: persisted,
  });
  const restored = restarted.lookupScopedTab(opened.tabId, chatScope);
  assert.equal(restored?.live, false);
  assert.equal(restored?.remembered.url, "http://localhost:3000/preview");
  assert.equal(restarted.lookupScopedTab(opened.tabId, otherScope), null);
  assert.equal(restarted.lookupScopedTab(incognito.tabId, chatScope), null);
});
