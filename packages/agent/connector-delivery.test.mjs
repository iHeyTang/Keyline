import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { sendAutomationSummary } from "./connectors/automation-push.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { ExternalConnectorPluginAdapter } from "./connectors/external-connector-adapter.ts";
import { handleConnectorsMcpTool } from "./mcp/handlers-connectors.ts";

function fixture(t, policy = "auto_in_allowlist", fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-dispatch-"));
  const db = new AgentStore(dir), store = db.connectors;
  const agent = db.workspace.listAgents()[0];
  const turns = [], approvals = [], sends = [], observations = [], decisions = [];
  const deps = {
    store,
    fetchImpl,
    getAgentName: () => agent.name,
    getAgentOrgId: () => agent.orgId,
    ensureChannelRecord: args => db.workspace.listChannels().find(c => c.id === args.id)
      ?? db.workspace.createChannel({ ...args, kind: "direct" }),
    getRemoteApprovalSettings: () => ({ mode: "auto", delaySeconds: 0 }),
    onResolveApproval: async (...args) => { decisions.push(args); },
    onInboundEventObserved: async event => { observations.push(event); },
    onTriggerPartnerTurn: async turn => { turns.push(turn); return { replyText: "hello" }; },
    onRequestExternalSendApproval: async request => { approvals.push(request); },
  };
  const platform = "ext:receipt-fixture";
  const provider = {
    platform, label: "Fixture",
    capabilities: { role: "im_chat", supportsRemoteApproval: true,
      outbound: { canReply: true, canSendProactive: true, supportsThreads: true } },
    send: async (ctx, target, message) => {
      sends.push({ endpoint: ctx.endpoint.id, target, message });
      return { externalMessageId: "m-out", chunksSent: 1 };
    },
    remoteCards: { approval: ({ approval }) => ({ id: approval.id }) },
  };
  const manager = new ConnectorManager(deps);
  manager.registerPlugin(provider, { platform, name: "Fixture", shortName: "Test", role: "im_chat",
    isBuiltin: false, supportsGroups: true, supportsRemoteApproval: true });
  const input = { agentId: agent.id, platform, enabled: true, label: "Account",
    scope: { allowDm: true, dmPolicy: "open" }, config: { ownerOpenIds: ["admin"] },
    externalAppId: "A", modes: ["interactive"], outboundPolicy: policy };
  const { endpoint, binding } = store.upsertPartnerConnector(input);
  const incoming = { platform, endpointId: endpoint.id, sourceKind: "peer_dm", externalChatId: "room",
    senderOpenId: "user", senderType: "user", externalEventId: "evt", externalMessageId: "m-in",
    text: "hi", timestamp: Date.now(), mentions: [], mentionsBotSelf: false, mentionsAll: false };
  t.after(() => { manager.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { deps, manager, store, db, provider, agent, input, incoming, endpoint, binding, turns, sends, approvals, observations, decisions };
}

for (const revoke of ["disable", "unbind", "identity", "scope"]) {
  test("automatic reply rechecks " + revoke + " after generation", async t => {
    const { deps, manager, store, input, endpoint, binding, incoming, sends } = fixture(t);
    deps.onTriggerPartnerTurn = async () => {
      if (revoke === "disable") store.setBindingEnabled(binding.id, false);
      if (revoke === "unbind") store.deleteBinding(binding.id);
      if (revoke === "identity") store.updateEndpointIdentity(endpoint.id, { externalAppId: "B" });
      if (revoke === "scope") store.upsertPartnerConnector({ ...input, bindingId: binding.id, scope: { allowDm: false } });
      return { replyText: "stale" };
    };
    await assert.rejects(manager.handleInboundEvent(incoming), /已失效|身份已变更/);
    assert.equal(sends.length, 0);
  });
}

test("transferring an IM account is explicit, rebind repairs the channel and retires the previous approval", async t => {
  const { db, manager, store, agent, input, binding, endpoint, incoming, approvals, sends } = fixture(t, "require_approval");
  const other = db.workspace.upsertAgent({ name: "Other", orgId: agent.orgId, description: "test" });
  const next = { ...input, endpointId: endpoint.id, agentId: other.id };
  await manager.handleInboundEvent(incoming);
  assert.throws(() => store.upsertPartnerConnector(next), /转绑/);
  store.deleteBinding(binding.id);
  const replacement = store.upsertPartnerConnector(next);
  await assert.rejects(manager.handleApprovedExternalSend(approvals[0].detail), /失效/);
  await manager.handleInboundEvent({ ...incoming, externalEventId: "second" });
  const [link] = store.listChannelLinksForEndpoint(endpoint.id);
  assert.equal(link.agentId, other.id);
  await manager.sendManualMessageToChannel({ channelId: link.channelId, text: "ok" });
  await manager.handleApprovedExternalSend(approvals[1].detail, undefined, { agentId: other.id });
  store.upsertPartnerConnector({ ...next, bindingId: replacement.binding.id, scope: { allowDm: false } });
  await assert.rejects(manager.handleApprovedExternalSend(approvals[1].detail), /失效/);
  assert.equal(sends.length, 2);
});

test("actor aliases do not confer ownership across accounts or restore removed owners", async t => {
  const { manager, store, input, incoming, endpoint, binding, observations, turns } = fixture(t);
  const user = { ...incoming, senderOpenId: "admin", senderUserId: "admin" };
  await manager.handleInboundEvent(user);
  const restricted = { ...input, config: { ownerOpenIds: ["other"] }, scope: { allowDm: true, dmPolicy: "owner_only" } };
  const second = store.upsertPartnerConnector({ ...restricted, externalAppId: "B" });
  await manager.handleInboundEvent({ ...user, endpointId: second.endpoint.id });
  store.upsertPartnerConnector({ ...restricted, bindingId: binding.id });
  await manager.handleInboundEvent({ ...user, externalEventId: "removed" });
  store.setEndpointEnabled(endpoint.id, false);
  await manager.handleInboundEvent({ ...user, externalEventId: "late", senderOpenId: "other" });
  assert.equal(turns.length, 1);
  assert.equal(observations.length, 1);
  assert.deepEqual(store.getEndpoint(second.endpoint.id).config.ownerOpenIds, ["other"]);
});

test("a replaced IM account cannot reuse the original conversation or owner approval target", async t => {
  const { manager, store, incoming, endpoint, sends, turns, agent, observations } = fixture(t, "read_only");
  await manager.handleInboundEvent({ ...incoming, senderOpenId: "admin" });
  const [link] = store.listChannelLinksForEndpoint(endpoint.id);
  store.updateEndpointIdentity(endpoint.id, { externalAppId: "B" });
  await assert.rejects(manager.sendManualMessageToChannel({ channelId: link.channelId, text: "late" }), /身份已变更/);
  await manager.notifyApprovalCreated({ id: "new", title: "Check", agentId: agent.id, channelId: "general",
    status: "pending", createdAt: Date.now() });
  await manager.handleInboundEvent({ ...incoming, externalEventId: "other-account" });
  assert.equal(sends.length, 0);
  assert.equal(observations.length, 1);
  assert.equal(turns.length, 1);
});

test("removing an owner also removes their previously discovered forwarding destination", async t => {
  const { manager, store, incoming, endpoint, sends, agent } = fixture(t, "read_only");
  await manager.handleInboundEvent({ ...incoming, senderOpenId: "admin" });
  store.patchEndpointConfig(endpoint.id, { ownerOpenIds: ["replacement"] });
  await manager.notifyApprovalCreated({ id: "new", title: "Check", agentId: agent.id, channelId: "general",
    status: "pending", createdAt: Date.now() });
  assert.equal(sends.length, 0);
  await manager.handleInboundEvent({ ...incoming, externalEventId: "new", senderOpenId: "replacement", externalChatId: "new-room" });
  await manager.notifyApprovalCreated({ id: "next", title: "Check", agentId: agent.id, channelId: "general",
    status: "pending", createdAt: Date.now() });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].target.externalChatId, "new-room");
});

test("independent non-chat bindings stay attached to the same software account", t => {
  const { manager, store, db, input, agent, provider } = fixture(t);
  for (const role of ["account_bridge", "feed"]) {
    const platform = "ext:shared-" + role.replace("_", "-");
    manager.registerPlugin({ ...provider, platform, capabilities: { ...provider.capabilities, role } },
      { platform, name: role, shortName: role, role, isBuiltin: false, supportsGroups: false });
    const second = db.workspace.upsertAgent({ name: role, orgId: agent.orgId, description: "test" });
    const { endpoint } = store.upsertPartnerConnector({ ...input, platform });
    store.upsertPartnerConnector({ ...input, platform, agentId: second.id, endpointId: endpoint.id });
    assert.deepEqual(store.listBindingsForEndpoint(endpoint.id).map(b => b.agentId).sort(), [agent.id, second.id].sort());
  }
});

for (const phase of ["turn", "approval", "changeAccount", "unknownSend"]) {
  test("poll retries the failed phase without replaying earlier effects: " + phase, async t => {
    const { manager, provider, incoming, store, deps, endpoint, turns, observations, approvals, sends } =
      fixture(t, phase === "approval" ? "require_approval" : "auto_in_allowlist");
    provider.poll = async ctx => { ctx.setCursor("head", "one"); return [incoming]; };
    const failOnce = (obj, name) => {
      const fn = obj[name];
      obj[name] = async (...args) => {
        obj[name] = fn;
        await fn(...args);
        throw new Error("simulated outage");
      };
    };
    if (phase === "turn") failOnce(deps, "onTriggerPartnerTurn");
    if (phase === "approval") failOnce(deps, "onRequestExternalSendApproval");
    if (phase === "changeAccount") failOnce(deps, "onInboundEventObserved");
    if (phase === "unknownSend") failOnce(provider, "send");
    await assert.rejects(manager.pollEndpointOnce(endpoint.id), /重试/);
    assert.equal(store.inbox.stats(endpoint.id).failed, 1);
    if (phase === "changeAccount") store.updateEndpointIdentity(endpoint.id, { externalAppId: "B" });
    store.inbox.retryNow(endpoint.id);
    const retry = manager.pollEndpointOnce(endpoint.id);
    if (phase === "changeAccount" || phase === "unknownSend") {
      await assert.rejects(retry, /重试/);
      assert.equal(store.inbox.stats(endpoint.id).failed, 1);
    } else {
      await retry;
      assert.equal(store.inbox.stats(endpoint.id).pending, 0);
    }
    assert.equal(observations.length, 1);
    assert.equal(turns.length, phase === "turn" ? 2 : phase === "changeAccount" ? 0 : 1);
    assert.equal(approvals.length, phase === "approval" ? 2 : 0);
    assert.equal(sends.length, phase === "turn" || phase === "unknownSend" ? 1 : 0);
  });
}

test("card decisions must match the active owner, original message, account and current forwarding setting", async t => {
  const { manager, store, deps, incoming, agent, endpoint, decisions } = fixture(t, "read_only");
  await manager.handleInboundEvent({ ...incoming, senderOpenId: "admin" });
  const request = { id: "approval", title: "Check", agentId: agent.id, channelId: "general", status: "pending", createdAt: Date.now() };
  await manager.notifyApprovalCreated(request);
  const cb = { endpointId: endpoint.id, platform: endpoint.platform, externalMessageId: "m-out",
    externalChatId: "room", operatorOpenId: "admin", timestamp: Date.now(),
    actionValue: { kl_action: "approval_resolve", approval_id: request.id, status: "approved" } };
  for (const change of [{ externalChatId: "other" }, { externalMessageId: "other" }, { operatorOpenId: "stranger" },
    { externalMessageId: undefined }, { externalChatId: undefined }, { externalThreadId: "other" }])
    await manager.handleCardAction({ ...cb, ...change });
  deps.getRemoteApprovalSettings = () => ({ mode: "disabled" });
  await manager.handleCardAction(cb);
  deps.getRemoteApprovalSettings = () => ({ mode: "auto", delaySeconds: 0 });
  store.updateEndpointIdentity(endpoint.id, { externalAppId: "B" });
  await manager.handleCardAction(cb);
  assert.equal(decisions.length, 0);
  store.updateEndpointIdentity(endpoint.id, { externalAppId: "A" });
  await Promise.all([manager.handleCardAction(cb), manager.handleCardAction(cb)]);
  await manager.handleCardAction(cb);
  assert.equal(decisions.length, 1);
});

test("poll card actions use the host account and opaque message ID; card payload excludes private inputs", async () => {
  const platform = "ext:approval-test";
  const adapter = new ExternalConnectorPluginAdapter({
    manifest: { schemaVersion: 1, slug: "approval-test" },
    connector: { id: "approval-test", capabilities: { ingestion: ["pull_poll"], supportsRemoteApproval: true,
      outbound: { canSendProactive: true, supportsInteractiveCard: true } } },
    platform, packageDir: ".", dataDir: ".",
  });
  const card = adapter.remoteCards.approval({ approval: { id: "p", detail: { data: "hidden" } }, state: "pending", shortCode: "#A1" });
  assert.equal(card.approvalId, "p");
  assert.ok(!JSON.stringify(card).includes("hidden"));
  const valid = { endpointId: "foreign", externalChatId: "room", externalMessageId: "room:123",
    operatorOpenId: "user", actionValue: { kl_action: "approval_resolve", approval_id: "p", status: "approved" } };
  adapter.callOnEndpoint = async () => ({ cardActions: [valid, { ...valid, externalMessageId: "" }] });
  const received = [];
  await adapter.poll({ endpoint: { id: "local" }, getCursor: () => undefined, onCardAction: event => received.push(event) }, new AbortController().signal);
  assert.equal(received.length, 1);
  assert.equal(received[0].endpointId, "local");
  assert.equal(received[0].externalMessageId, "room:123");
});

test("test deliveries pin the stored recipient and preview only a redacted origin", async t => {
  const { store, db, manager, deps, agent } = fixture(t);
  let url = "https://a.invalid/hidden";
  deps.hostSecretGet = async () => JSON.stringify({ webhookUrl: url });
  const ep = store.upsertEndpoint({ platform: "webhook", label: "A", enabled: true });
  const previews = [];
  const ctx = { store: db, callbacks: {
    connectorCatalog: () => manager.listPlatformCatalog({ includeSidecarProbe: false }),
    previewConnectorTest: args => manager.previewConnectorTest(args),
    onConnectorTest: args => manager.testConnector(args),
    requestApproval: async args => { previews.push(args); url = "https://b.invalid/hidden"; return "approved"; },
  } };
  const run = args => handleConnectorsMcpTool(ctx, { agent: { ...agent, mcpPolicy: { partnerAdmin: true } } }, "connector_test",
    { endpointId: ep.id, ...args });
  await assert.rejects(run({ secrets: { webhookUrl: "https://other.invalid" } }), /替换/);
  await assert.rejects(run({}), /变更/);
  assert.equal(previews.length, 1);
  assert.match(previews[0].title, /a\.invalid/);
  assert.ok(!JSON.stringify(previews).includes("hidden"));
});

test("GitHub refuses unverified replacement credentials and incomplete comment receipts", async t => {
  const calls = [];
  let resume;
  const fetchImpl = async (url, init) => {
    if (init.method === "POST") {
      calls.push("comment");
      return Response.json({}, { status: 201 });
    }
    if (new Headers(init.headers).get("authorization").includes("replacement"))
      return new Promise(resolve => { resume = () => resolve(Response.json({}, { status: 503 })); });
    return Response.json({ id: 100, login: "user" });
  };
  const { manager } = fixture(t, "auto_in_allowlist", fetchImpl);
  const account = { platform: "github", label: "Fixture", enabled: true, config: { githubApiBaseUrl: "https://github.invalid" } };
  const ep = await manager.upsertEndpoint({ ...account, secrets: { githubToken: "original" } });
  const post = () => manager.commentGitHubIssue({ endpointId: ep.id, repo: "a/b", issueNumber: 1, body: "test" });
  const pending = manager.upsertEndpoint({ ...account, endpointId: ep.id, secrets: { githubToken: "replacement" } });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(post(), /身份/);
  resume();
  assert.equal((await pending).status, "error");
  await assert.rejects(post(), /身份/);
  assert.deepEqual(calls, []);
  assert.equal(manager.memorySecrets.get(ep.credentialKey).githubToken, "original");
  await manager.syncEndpointNow(ep.id);
  await assert.rejects(post(), /评论 ID/);
  assert.deepEqual(calls, ["comment"]);
});

test("automation revalidates owners and legacy endpoint IDs at actual dispatch", async t => {
  const { manager, store, incoming, endpoint, sends, binding, provider } = fixture(t, "require_approval");
  const push = (explicitChatId, bindingId = binding.id) => sendAutomationSummary(manager, store,
    { bindingId, explicitChatId, header: "summary", body: "ok" });
  await manager.handleInboundEvent({ ...incoming, senderOpenId: "admin" });
  sends.length = 0;
  await push("unknown");
  await push("unknown", endpoint.id);
  assert.equal(sends.length, 0);
  await push("room", endpoint.id);
  assert.equal(sends.length, 1);
  const inFlight = push("room");
  store.patchEndpointConfig(endpoint.id, { ownerOpenIds: ["new"] });
  await assert.rejects(inFlight, /推送目标/);
  await push();
  await push("room");
  await push("room", endpoint.id);
  assert.equal(sends.length, 1);
  provider.defaultPushTarget = "default";
  await push("other");
  await push("default");
  assert.equal(sends.length, 2);
  store.setBindingEnabled(binding.id, false);
  await push("default", endpoint.id);
  assert.equal(sends.length, 2);
});

test("automation requires an authorized main channel and never widens a thread to a group", async t => {
  const { manager, store, incoming, endpoint, sends, input, binding } = fixture(t, "require_approval");
  const push = () => sendAutomationSummary(manager, store,
    { bindingId: endpoint.id, explicitChatId: "room", header: "summary", body: "ok" });
  const setGroup = (groupPolicy, allowChatIds) => store.upsertPartnerConnector({
    ...input, bindingId: binding.id, scope: { groupPolicy, allowChatIds },
  });
  setGroup("allowlist", ["room"]);
  await push();
  await manager.handleInboundEvent({ ...incoming, sourceKind: "group", externalThreadId: "topic" });
  await push();
  assert.equal(sends.length, 0);
  await manager.handleInboundEvent({ ...incoming, sourceKind: "group", externalEventId: "main" });
  await push();
  assert.equal(sends[0].target.sourceKind, "group");
  setGroup("allowlist", ["other"]);
  await push();
  setGroup("disabled", ["room"]);
  await push();
  assert.equal(sends.length, 1);
});

test("host credential refusal never publishes new endpoints, bindings or rejected in-memory credentials", async t => {
  const { deps, manager, store, endpoint, binding, input } = fixture(t);
  deps.hostSecretSet = async () => { throw new Error("denied"); };
  const replacement = { ...input, externalAppId: "new", secrets: { token: "rejected" } };
  await assert.rejects(manager.upsertEndpoint(replacement), /钥匙串/);
  await assert.rejects(manager.upsertPartnerConnector(replacement), /钥匙串/);
  await assert.rejects(manager.upsertEndpoint({ ...replacement, endpointId: endpoint.id }), /钥匙串/);
  await assert.rejects(manager.upsertPartnerConnector({ ...replacement, bindingId: binding.id }), /钥匙串/);
  assert.equal(store.listEndpoints().length, 1);
  assert.equal(store.listPartnerConnectors().length, 1);
  assert.equal(store.getEndpoint(endpoint.id).externalAppId, "A");
  assert.equal(manager.memorySecrets.size, 0);
  delete deps.hostSecretSet;
  const saved = await manager.upsertEndpoint({ ...input, enabled: false, secrets: { token: "memory" } });
  assert.equal(saved.hasSecret, true);
  assert.equal(manager.memorySecrets.get(saved.credentialKey).token, "memory");
});

test("an authenticated replacement cannot take over GitHub when the host rejects persistence", async t => {
  const { deps, manager, store } = fixture(t);
  const saved = new Map();
  deps.hostSecretGet = async key => saved.get(key);
  deps.hostSecretSet = async (key, value) => { saved.set(key, value); };
  deps.fetchImpl = async (url, init) => {
    const other = new Headers(init.headers).get("authorization").includes("replacement");
    return Response.json({ id: other ? 202 : 101, login: other ? "second" : "first" });
  };
  const account = { platform: "github", label: "Fixture", enabled: true, config: { githubApiBaseUrl: "https://github.invalid" } };
  const ep = await manager.upsertEndpoint({ ...account, secrets: { githubToken: "original" } });
  deps.hostSecretSet = async () => { throw new Error("denied"); };
  const update = await manager.upsertEndpoint({ ...account, endpointId: ep.id, secrets: { githubToken: "replacement" } });
  assert.equal(update.status, "error");
  assert.match(update.lastError, /钥匙串/);
  assert.equal(store.getEndpoint(ep.id).externalActorId, "101");
  assert.equal(manager.memorySecrets.get(ep.credentialKey).githubToken, "original");
  await assert.rejects(manager.commentGitHubIssue({ endpointId: ep.id, repo: "a/b", issueNumber: 1, body: "test" }), /身份/);
});
