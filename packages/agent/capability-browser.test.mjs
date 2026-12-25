import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { parseCapabilities } from "./plugins/capability-manifest.ts";
import { AgentStore } from "./store.ts";

const origin = "https://board.example";
const homeUrl = origin + "/workspace";
const url = origin + "/project/1";
const detailUrl = "https://team.board.example/page/123?view=table";
const site = { id: "workspace", title: "Board", account: "work", origins: [origin], hosts: ["board.example"], homeUrl };

// Only the connector, plugin catalog and native WebView are fixtures. Exercise the
// desktop RPCs, live account checks, receipt journal and MCP callbacks together.
function fixture(t, webApps = [site]) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-browser-handoff-"));
  const store = new AgentStore(dir);
  const pages = new Map();
  const reveals = [];
  const engine = new AgentEngine(store, async (method, args) => {
    if (method === "browser_tab_create") {
      const page = { ...args, title: "Board" };
      pages.set(args.tabId, page);
      return { url: page.url, title: page.title };
    }
    if (method === "browser_tab_navigate") {
      const existing = pages.get(args.tabId);
      if (existing && args.url) existing.url = args.url;
      return { url: existing?.url ?? args.url ?? "", title: existing?.title ?? "Board" };
    }
    if (method === "browser_tab_list") return [...pages.values()];
    if (method === "browser_tab_close") {
      pages.delete(args.tabId);
      return { ok: true };
    }
    if (method === "browser_tab_close_all") {
      pages.clear();
      return { ok: true };
    }
    if (method === "browser_reveal_tab") reveals.push(args);
    if (method === "browser_tab_eval") {
      return { result: JSON.stringify({ url: pages.get(args.tabId).url, title: "Board", textExcerpt: "Summary", elements: [] }) };
    }
    return {};
  }, () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const endpoints = ["Personal", "Team"].map(label => ({ id: randomUUID(), label, enabled: true, createdAt: 1 }));
  const manifest = {
    slug: "test-board", name: "Board", author: "Fixture", version: "1.0.0",
    contributes: parseCapabilities({
      accounts: [{ id: "work", title: "Work", connectorId: "account" }],
      resources: [{ id: "project", title: "Project", account: "work", hosts: ["board.example"] }],
      actions: [{ id: "list", title: "List", account: "work", handler: "connector.list", resource: "project",
        risk: "read", expose: ["panel", "agent"], inputSchema: { type: "object", properties: {} } }],
      webApps,
    }, ["account"]),
  };
  t.mock.method(engine.plugins, "capabilityManifests", () => [
    { manifest, generation: "1", platforms: new Map([["account", "board"]]) },
  ]);
  t.mock.method(store.connectors, "listEndpoints", platform => platform === "board" ? endpoints : []);
  const external = new Set();
  t.mock.method(store.connectors, "listChannelLinksByChannelIds", ids =>
    ids.some(id => external.has(id)) ? [{ trustScope: "external" }] : []);
  t.mock.method(engine.connectors, "invokeCapability", async () => ({
    url, data: { items: [
      { id: "page", title: "Page", url: detailUrl },
      { id: "wrong-host", url: "https://board.example.invalid/project" },
      { id: "duplicate", url: origin + "/one" }, { id: "duplicate", url: origin + "/two" },
    ] },
  }));
  const scope = { channelId: store.workspace.listChannels()[0].id, agentId: store.workspace.listAgents()[0].id };
  const target = (account = 0) => ({ slug: manifest.slug, endpointId: endpoints[account].id, actionId: "list" });
  const call = (name, args = {}, s = scope) => engine.handle("plugin_capability_" + name, { ...s, ...args });
  const sites = async s => (await call("list", { sitesOnly: true }, s)).filter(item => item.homeUrl === homeUrl);
  const open = (siteKey, s) => call("open", { siteKey }, s);
  const invoke = async (s = scope, account = 0) => {
    await call("grant", { ...target(account), enabled: true }, s);
    const tool = engine.capabilities.listTools(s).find(item => item.target.endpointId === endpoints[account].id);
    return engine.capabilities.callTool(manifest.slug, tool.tool.name, {}, s);
  };
  const mcp = async (args, s = scope, name = "browser_open") => {
    const grant = await engine.mcp.issueToken({
      ...s, runId: "run", role: "leader", agent: store.workspace.getAgent(scope.agentId),
      cwd: dir, taskDir: dir, externalTrustScope: "owner", unlockedToolsets: ["browser"],
    });
    const response = await fetch(grant.url, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + grant.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await response.json();
    if (body.error) throw new Error(body.error.message);
    return JSON.parse(body.result.content[0].text);
  };
  return { scope, engine, store, endpoints, pages, reveals, external, target, call, sites, open, invoke, mcp };
}

test("desktop account and website icons are opt-in and do not change site identity", async t => {
  const { call, engine, endpoints, sites } = fixture(t);
  const icon = "data:image/png;base64,Ym9hcmQ=";
  t.mock.method(engine.plugins, "capabilityIcon", slug => slug === "test-board" ? icon : undefined);
  const plugin = async args => (await call("list", args)).plugins.find(p => p.slug === "test-board");
  const cards = async () => (await call("list", { sitesOnly: true, includeIcons: true }))
    .filter(item => item.homeUrl === homeUrl);
  assert.equal((await plugin({ includeIcons: true })).iconDataUrl, icon);
  assert.equal((await plugin({})).iconDataUrl, undefined);
  assert.deepEqual(await cards(), (await sites()).map(item => ({ ...item, iconDataUrl: icon })));
  endpoints.length = 0;
  assert.equal((await cards())[0].iconDataUrl, icon);
  assert.equal((await sites())[0].iconDataUrl, undefined);
});

test("site shortcuts reuse a human tab per account and conversation and expire after an account switch", async t => {
  const { sites, scope, endpoints, open, external, pages } = fixture(t);
  const [first, second] = await sites();
  assert.deepEqual([first.accountLabel, second.accountLabel], ["Personal", "Team"]);
  assert.notEqual(first.key, second.key);
  const a = await open(first.key);
  const b = await open(second.key);
  const c = await open(first.key, { ...scope, channelId: "other" });
  assert.equal(new Set([a.activeTabId, b.activeTabId, c.activeTabId]).size, 3);
  assert.equal((await open(first.key)).activeTabId, a.activeTabId);
  assert.equal(pages.size, 3);
  assert.equal(a.tabs[0].owner.kind, "user");
  assert.equal(pages.get(a.activeTabId).url, homeUrl);
  assert.notEqual(pages.get(a.activeTabId).profileId, pages.get(b.activeTabId).profileId);
  external.add(scope.channelId);
  assert.deepEqual(await sites(), []);
  await assert.rejects(open(first.key));
  external.clear();
  endpoints[0].externalActorId = "replacement";
  await assert.rejects(open(first.key));
  assert.notEqual((await sites())[0].key, first.key);
  assert.equal(pages.size, 3);
});

test("opening a site replaces only the original empty start tab",async t=>{
  const {engine,scope,sites,call,pages} = fixture(t);
  const [site] = await sites();
  const blank = await engine.handle("browser_tab_create",{...scope});
  const other = await engine.handle("browser_tab_create",{...scope,channelId:"another-chat"});
  const open = startTabId => call("open",{siteKey:site.key,startTabId});
  const result = await open(blank.tabId);
  assert.ok(!result.tabs.some(t=>t.tabId===blank.tabId));
  assert.equal(pages.has(blank.tabId), false);
  assert.ok((await open(other.tabId)).tabs.some(t=>t.tabId===other.tabId));
  const article = await engine.handle("browser_tab_create",{...scope,url:detailUrl});
  assert.ok((await open(article.tabId)).tabs.some(t=>t.tabId===article.tabId));
});

test("a task website keeps its owner and channel, even when the same partner has a direct chat",async t=>{
  const {sites,scope,open,external} = fixture(t);
  const task = {...scope,taskId:"demo-task"};
  const [site] = await sites(task);
  const direct = await open(site.key,scope);
  const result = await open(site.key,task);
  const tab = result.tabs.find(t=>t.tabId === result.activeTabId);
  assert.notEqual(result.activeTabId,direct.activeTabId);
  assert.equal(tab.owner.taskId,task.taskId);
  assert.equal(tab.owner.agentId,scope.agentId);
  assert.equal(tab.owner.channelId,scope.channelId);
  assert.equal((await open(site.key,task)).activeTabId,tab.tabId);
  external.add(scope.channelId);
  assert.deepEqual(await sites(task),[]);
  await assert.rejects(open(site.key,task));
});

test("a verified result opens in its account profile and remains under manual control until handed back", async t => {
  const { engine, mcp, invoke, call, pages, scope, sites, open, reveals } = fixture(t);
  const home = await open((await sites())[0].key);
  const receipt = await invoke();
  assert.deepEqual(receipt.result.links.map(x => x.id), ["page"]);
  const fromMessage = await call("open", { id: receipt.id, linkId: "page" });
  assert.equal((await call("open", { id: receipt.id, linkId: "page" })).tabId, fromMessage.tabId);
  assert.equal(pages.get(fromMessage.tabId).profileId, pages.get(home.activeTabId).profileId);
  const request = { receiptId: receipt.id, linkId: "page", url: detailUrl, reveal: true };
  const first = await mcp(request);
  assert.notEqual(first.tabId, fromMessage.tabId);
  assert.equal(first.sidebarLink, "keyline://browser/tab/" + first.tabId);
  assert.equal(first.url, detailUrl);
  assert.equal(pages.get(first.tabId).profileId, pages.get(home.activeTabId).profileId);
  assert.equal((await mcp(request)).tabId, first.tabId);
  assert.equal(reveals.at(-1).tabId, first.tabId);
  const state = await engine.handle("browser_status", {});
  assert.equal(state.tabs.find(tab => tab.tabId === fromMessage.tabId).owner.kind, "user");
  assert.equal(state.tabs.find(tab => tab.tabId === first.tabId).controlState, "human");
  const read = mcp({ tabId: first.tabId }, scope, "browser_snapshot");
  await engine.handle("browser_takeover_resume", { tabId: first.tabId });
  assert.equal((await read).textExcerpt, "Summary");
  const main = await mcp({ receiptId: receipt.id, url, reveal: true });
  assert.equal((await call("open", { id: receipt.id })).tabId, main.tabId);
  const other = await invoke(scope, 1);
  const team = await mcp({ ...request, receiptId: other.id });
  assert.notEqual(pages.get(team.tabId).profileId, pages.get(first.tabId).profileId);
  const separate = { ...scope, channelId: "separate" };
  const another = await invoke(separate);
  assert.notEqual((await mcp({ ...request, receiptId: another.id }, separate)).tabId, first.tabId);
});

test("receipt navigation rejects untrusted contexts, altered targets, retired grants and unsupported combinations", async t => {
  const { call, invoke, target, mcp, scope, pages, external } = fixture(t);
  const panel = await call("invoke", { ...target(), requestId: randomUUID(), input: {} });
  const receipt = await invoke();
  const request = { receiptId: receipt.id, reveal: true, url };
  for (const invalid of [
    { receiptId: "missing" }, { receiptId: panel.id }, { url: detailUrl }, { linkId: "page" },
    { linkId: "wrong-host", url: "https://board.example.invalid/project" }, { linkId: "duplicate", url: origin + "/one" },
    { url: url + "?changed" }, { reveal: false }, { profileId: "private" }, { tabId: "other" },
  ]) await assert.rejects(mcp({ ...request, ...invalid }));
  await assert.rejects(mcp({ url, linkId: "page", reveal: true }));
  await assert.rejects(mcp({ url, profileId: "kl-site-forged" }));
  await assert.rejects(mcp(request, { ...scope, channelId: "other" }));
  await assert.rejects(mcp(request, { ...scope, agentId: "other" }));
  external.add(scope.channelId);
  await assert.rejects(mcp(request));
  external.clear();
  await call("grant", { ...target(), enabled: false });
  await assert.rejects(mcp(request));
  assert.equal(pages.size, 0);
});

test("a child task can hand back a receipt page and read it in its root matter's browser", async t => {
  const { invoke, scope, engine, mcp, reveals } = fixture(t);
  const task = { ...scope, taskId: "child", rootTaskId: "root" };
  const receipt = await invoke(task);
  const request = { receiptId: receipt.id, url, reveal: true };
  await assert.rejects(mcp(request, { ...task, taskId: "other" }));
  const { tabId } = await mcp(request, task);
  assert.equal(reveals.at(-1).rootTaskId, task.rootTaskId);
  const sibling = { ...task, taskId: "other" };
  const second = await invoke(sibling);
  const other = await mcp({ ...request, receiptId: second.id }, sibling);
  assert.notEqual(other.tabId, tabId);
  assert.equal((await mcp(request, task)).tabId, tabId);
  await engine.handle("browser_takeover_resume", { tabId });
  assert.equal((await mcp({ tabId }, task, "browser_snapshot")).url, url);
});

test("legacy plugins without a site entry retain resource previews and ordinary browser_open", async t => {
  const { sites, invoke, call, mcp, pages } = fixture(t, []);
  assert.deepEqual(await sites(), []);
  const receipt = await invoke();
  assert.equal(receipt.result.url, url);
  assert.equal(receipt.result.links, undefined);
  const preview = await call("open", { id: receipt.id });
  assert.equal(pages.get(preview.tabId).preview, true);
  assert.equal(pages.get(preview.tabId).profileId, undefined);
  await assert.rejects(mcp({ receiptId: receipt.id, url, reveal: true }));
  assert.equal((await mcp({ url, profileId: "default" })).url, url);
});

test("a web app without homeUrl still opens its original result without adding a shortcut or changing profiles", async t => {
  const { sites, invoke, call, pages } = fixture(t, [{ ...site, homeUrl: undefined }]);
  assert.deepEqual(await sites(), []);
  const receipt = await invoke();
  const opened = await call("open", { id: receipt.id });
  assert.equal(opened.url, url);
  assert.equal(pages.get(opened.tabId).profileId, undefined);
  assert.equal(pages.get(opened.tabId).preview, undefined);
});

test("the live MCP catalog exposes receipt navigation and routes a granted plugin result to the browser", async t => {
  const { scope, engine, target, call, store, pages } = fixture(t);
  await call("grant", { ...target(), enabled: true });
  const grant = await engine.mcp.issueToken({
    ...scope, runId: randomUUID(), role: "leader", agent: store.workspace.getAgent(scope.agentId),
    cwd: store.dataDir, taskDir: store.dataDir, externalTrustScope: "owner", unlockedToolsets: ["browser"],
  });
  async function rpc(method, params = {}) {
    const response = await fetch(grant.url, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + grant.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = await response.json();
    assert.equal(body.error, undefined, body.error?.message);
    return body.result;
  }
  const { tools } = await rpc("tools/list");
  const fields = tools.find(tool => tool.name === "browser_open").inputSchema.properties;
  assert.equal(fields.receiptId.type, "string");
  assert.equal(fields.linkId.type, "string");
  const run = async (name, args) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text);
  const receipt = await run(tools.find(tool => tool.name.startsWith("kl_list_")).name, {});
  const link = receipt.result.links[0];
  const opened = await run("browser_open", { receiptId: receipt.id, linkId: link.id, url: link.url, reveal: true });
  assert.equal(pages.get(opened.tabId).url, detailUrl);
  assert.equal(opened.sidebarLink, "keyline://browser/tab/" + opened.tabId);
});

test("website declarations reject credentialed, unrelated and non-HTTPS entry URLs or malformed field names", () => {
  const parse = patch => parseCapabilities({
    accounts:[{id:"work", title:"Work", mcpUrl:origin+"/mcp", mcpDiscovery:true}],
    webApps:[{...site,...patch}],
  },[]);
  assert.equal(parse({urlKeys:["link"]}).webApps[0].homeUrl,homeUrl);
  for (const patch of [
    {homeUrl:"http://board.example"}, {homeUrl:"https://me@board.example"},
    {homeUrl:"https://board.example.invalid"}, {homeUrl:homeUrl+"?access_token=test"},
    {hosts:["example"]}, {hosts:["other.example"]}, {hosts:["*.board.example"]},
    {urlKeys:["arbitrary.field"]}, {urlKeys:["__proto__"]}, {urlKeys:"url"}
  ]) assert.throws(()=>parse(patch));
});

test("a historical result without an active agent opens a user-owned tab and never queues a handback", async t=>{
  const {engine,call,invoke}=fixture(t);
  const receipt=await invoke();
  const opened=await call("open",{id:receipt.id});
  const tab=engine.browser.getStatus().tabs.find(t=>t.tabId===opened.tabId);
  assert.equal(tab.owner.kind,"user");
  assert.equal(tab.controlState,"idle");
  assert.equal((await call("open",{id:receipt.id})).tabId,opened.tabId);
});

test("explicit receipt previews stay read-only to the agent even when the UI is hidden", async t=>{
  const {engine,mcp,invoke,call,reveals}=fixture(t);
  const receipt=await invoke();
  const args={receiptId:receipt.id,url,reveal:true,previewOnly:true};
  const view=await mcp(args);
  assert.equal(view.previewOnly,true);
  assert.equal(reveals.at(-1).tabId,view.tabId);
  assert.equal((await call("open",{id:receipt.id})).tabId,view.tabId);
  const tab=engine.browser.getStatus().tabs.find(t=>t.tabId===view.tabId);
  assert.equal(tab.owner.kind,"user");
  assert.equal(tab.controlState,"idle");
  await assert.rejects(mcp({tabId:view.tabId},undefined,"browser_snapshot"),/无权/);
  await assert.rejects(mcp({...args,url:detailUrl}));
  const collaboration=await mcp({...args,previewOnly:false});
  assert.notEqual(collaboration.tabId,view.tabId);
  assert.equal(engine.browser.getStatus().tabs.find(t=>t.tabId===collaboration.tabId).controlState,"human");
});

test("handback rechecks the originating capability grant before a queued browser read", async t=>{
  const {engine,call,invoke,mcp,target,scope}=fixture(t);
  const receipt=await invoke();
  const {tabId}=await mcp({receiptId:receipt.id,url,reveal:true});
  const context={...scope,runId:"run"};
  const read=assert.rejects(engine.browser.snapshot({tabId,context}),/获准|授权|变更|无可引用结果/);
  await call("grant",{...target(),enabled:false});
  await engine.handle("browser_takeover_resume",{tabId});
  await read;
  await assert.rejects(mcp({tabId},scope,"browser_snapshot"),/获准|授权|变更|无可引用结果/);
});

test("browser_tab_reopen reopens closed tabs, reuses reopened live tabs, recovers legacy tool_executions, and enforces scope & profile safety", async t => {
  const { engine, store, scope, invoke, mcp, pages, external, endpoints } = fixture(t);

  // 1. Closed ordinary tab in same conversation reopens cleanly and survives restart
  const previewUrl = "http://localhost:3000/preview";
  const created = await engine.handle("browser_tab_create", { ...scope, url: previewUrl, newTab: true });
  await engine.handle("browser_tab_close", { tabId: created.tabId });
  assert.equal(pages.has(created.tabId), false);

  // Cross-conversation reopen is rejected
  const wrongScope = await engine.handle("browser_tab_reopen", {
    tabId: created.tabId, channelId: "other-channel", agentId: scope.agentId,
  });
  assert.equal(wrongScope.found, false);

  // Same-conversation reopen opens a fresh tab with the original URL
  const reopened = await engine.handle("browser_tab_reopen", { ...scope, tabId: created.tabId, preview: true });
  assert.equal(reopened.found, true);
  assert.equal(reopened.reopened, true);
  assert.equal(reopened.url, previewUrl);
  assert.notEqual(reopened.tabId, created.tabId);
  assert.equal(pages.get(reopened.tabId).url, previewUrl);

  // Second click on the old tabId focuses the live reopened tab instead of duplicating
  const reused = await engine.handle("browser_tab_reopen", { ...scope, tabId: created.tabId, preview: true });
  assert.equal(reused.found, true);
  assert.equal(reused.reopened, false);
  assert.equal(reused.tabId, reopened.tabId);

  // 2. Closed incognito tab is never revived
  const priv = await engine.handle("browser_tab_create", {
    ...scope, url: "https://secret.example.com/", profileId: "incognito", newTab: true,
  });
  await engine.handle("browser_tab_close", { tabId: priv.tabId });
  const privReopen = await engine.handle("browser_tab_reopen", { ...scope, tabId: priv.tabId });
  assert.equal(privReopen.found, false);

  // 3. Closed capability kl-site-* tab reopens in the same profile when allowed, and is blocked if channel turns external or principal changes
  const receipt = await invoke();
  const capTab = await mcp({ receiptId: receipt.id, url, reveal: true, previewOnly: true });
  const capProfile = pages.get(capTab.tabId).profileId;
  assert.ok(capProfile?.startsWith("kl-site-"));
  await engine.handle("browser_tab_close", { tabId: capTab.tabId });

  const capReopened = await engine.handle("browser_tab_reopen", { ...scope, tabId: capTab.tabId });
  assert.equal(capReopened.found, true);
  assert.equal(capReopened.url, url);
  assert.equal(pages.get(capReopened.tabId).profileId, capProfile);
  await engine.handle("browser_tab_close", { tabId: capReopened.tabId });

  external.add(scope.channelId);
  const blockedExternal = await engine.handle("browser_tab_reopen", { ...scope, tabId: capTab.tabId });
  assert.equal(blockedExternal.found, false);
  external.clear();

  endpoints[0].externalActorId = "switched-user";
  const blockedSwitched = await engine.handle("browser_tab_reopen", { ...scope, tabId: capTab.tabId });
  assert.equal(blockedSwitched.found, false);

  // 4. Legacy pre-update tabId (not in browser-tab-history.json) is recovered from SQLite tool_executions within the same conversation only
  const legacyTabId = "tab_fdceee89";
  const legacyUrl = "http://localhost:3100/home";
  const run = store.begin({
    requestId: randomUUID(),
    text: "preview my site",
    channelId: scope.channelId,
    agentId: scope.agentId,
    connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "preview my site");
  store.toolEnd(
    run.id,
    "call_legacy_open",
    "browser_open",
    undefined,
    JSON.stringify({ tabId: legacyTabId, url: legacyUrl, title: "iHeyTang", sidebarLink: `keyline://browser/tab/${legacyTabId}` }),
    { input: JSON.stringify({ url: legacyUrl, reveal: true }) },
  );
  const legacyWrongChat = await engine.handle("browser_tab_reopen", {
    tabId: legacyTabId, channelId: "unrelated-chat", agentId: scope.agentId,
  });
  assert.equal(legacyWrongChat.found, false);
  const legacyRecovered = await engine.handle("browser_tab_reopen", { ...scope, tabId: legacyTabId, preview: true });
  assert.equal(legacyRecovered.found, true);
  assert.equal(legacyRecovered.reopened, true);
  assert.equal(legacyRecovered.url, legacyUrl);
  assert.equal(pages.get(legacyRecovered.tabId).url, legacyUrl);

  // Legacy incognito tool execution is never recovered
  const legacyIncognitoTabId = "tab_incognito1";
  store.toolEnd(
    run.id,
    "call_legacy_inc",
    "browser_open",
    undefined,
    JSON.stringify({ tabId: legacyIncognitoTabId, url: "https://private.example.org/" }),
    { input: JSON.stringify({ url: "https://private.example.org/", profileId: "incognito" }) },
  );
  const legacyIncBlocked = await engine.handle("browser_tab_reopen", { ...scope, tabId: legacyIncognitoTabId });
  assert.equal(legacyIncBlocked.found, false);

  // 5. Persisted browser-tab-history.json survives an AgentEngine restart
  const restartedPages = new Map();
  const restarted = new AgentEngine(store, async (method, args) => {
    if (method === "browser_tab_create") {
      restartedPages.set(args.tabId, { ...args, title: "Restored" });
      return { url: args.url, title: "Restored" };
    }
    if (method === "browser_tab_list") return [...restartedPages.values()];
    return { ok: true };
  }, () => {});
  t.after(async () => { await restarted.close(); });
  const afterRestart = await restarted.handle("browser_tab_reopen", { ...scope, tabId: created.tabId, preview: true });
  assert.equal(afterRestart.found, true);
  assert.equal(afterRestart.reopened, true);
  assert.equal(afterRestart.url, previewUrl);
  assert.equal(restartedPages.get(afterRestart.tabId).url, previewUrl);
});
