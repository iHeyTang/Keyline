import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AsyncWakeupManager, AsyncWakeupStore } from "./async-wakeup-manager.ts";
import { LocalCliServer } from "./local-cli-server.ts";
import { canShareFlow } from "./portable-flows.ts";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { SignalFlowStore } from "./signal-flow-store.ts";
import { AgentStore } from "./store.ts";
import { SharedTriggerRuntime } from "./triggers/index.ts";

const defaultTarget = {
  kind: "wake_or_create_matter",
  ownerAgentId: "agent-a",
  promptTemplate: "处理告警 {{title}}",
};

test("multi-trigger SignalFlow deduplicates shared entities across real-time webhook and fallback micro_tool poll, and catches missed items", async (t) => {
  const db = new DatabaseSync(":memory:");
  const store = new SignalFlowStore(db);
  store.initialize();
  const triggerRuntime = new SharedTriggerRuntime();
  const created = [];
  const woken = [];
  let toolItems = [];

  const engine = new SignalFlowEngine({
    store,
    triggerRuntime,
    runMicroTool: async ({ input }) => ({
      output: { items: toolItems, cursor: `cur-${toolItems.length}` },
      outputText: JSON.stringify(toolItems),
    }),
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => true,
    createMatter: async (p) => {
      created.push(p);
      return { taskId: `matter-${created.length}`, title: p.title };
    },
    wakeMatter: async (p) => {
      woken.push(p);
    },
    writeKnowledge: assert.fail,
    stageAction: assert.fail,
    executeActionImmediately: assert.fail,
  });
  t.after(() => {
    engine.stop();
    triggerRuntime.stop();
    db.close();
  });

  const flow = store.upsertFlow({
    title: "告警实时推送 + 定时兜底",
    orgId: "org-1",
    source: { kind: "webhook", pathSlug: "alerts-live", secretToken: "top-secret-42" },
    triggers: [
      {
        id: "live_hook",
        role: "primary",
        label: "Webhook 实时推送",
        source: { kind: "webhook", pathSlug: "alerts-live", secretToken: "top-secret-42" },
      },
      {
        id: "poll_fallback",
        role: "fallback",
        label: "小工具定时兜底",
        source: { kind: "micro_tool", toolId: "tool:fetch-alerts", pollIntervalSec: 120, seedExisting: false },
      },
    ],
    target: defaultTarget,
  });

  assert.equal(flow.triggers?.length, 2);
  assert.equal(canShareFlow(flow), false, "multi-trigger rules must not silently drop extra triggers in portable export");

  // 1. Real-time webhook delivers alert-101
  const item101 = { id: "alert-101", title: "DB CPU 95%", status: "open" };
  const wrongSecret = await engine.ingestWebhook("alerts-live", item101, "wrong");
  assert.equal(wrongSecret.ok, false);

  const hookRes = await engine.ingestWebhook("alerts-live", item101, "top-secret-42");
  assert.equal(hookRes.ok, true);
  assert.equal(hookRes.dispatched, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].signal.triggerId, "live_hook");
  assert.equal(created[0].signal.triggerRole, "primary");

  // 2. Fallback poll sees BOTH alert-101 (identical fingerprint) and alert-102 (missed by webhook)
  toolItems = [
    item101,
    { id: "alert-102", title: "Redis timeout", status: "open" },
  ];
  const pollRes = await engine.pollFlowNow(flow.id);
  assert.equal(pollRes.ok, true);
  assert.equal(pollRes.fetched, 2);
  assert.equal(pollRes.dispatched, 1, "alert-101 must be deduplicated; only missed alert-102 dispatches");
  assert.equal(pollRes.skipped, 1);
  assert.equal(created.length, 2);
  assert.equal(created[1].signal.entityKey, "alert-102");
  assert.equal(created[1].signal.triggerId, "poll_fallback");
  assert.equal(created[1].signal.triggerRole, "fallback");

  // 3. Real-time update for alert-101 wakes existing linked matter-1 instead of creating duplicate
  const item101Updated = { id: "alert-101", title: "DB CPU 99%", status: "critical" };
  const updateRes = await engine.ingestWebhook("alerts-live", item101Updated, "top-secret-42");
  assert.equal(updateRes.dispatched, 1);
  assert.equal(created.length, 2);
  assert.equal(woken.length, 1);
  assert.equal(woken[0].matterId, "matter-1");

  // 4. Subsequent fallback poll seeing the updated alert-101 skips it cleanly
  toolItems = [item101Updated, { id: "alert-102", title: "Redis timeout", status: "open" }];
  const pollRes2 = await engine.pollFlowNow(flow.id);
  assert.equal(pollRes2.dispatched, 0);
  assert.equal(pollRes2.updatedLinked, 0);
  assert.equal(pollRes2.skipped, 2);

  // 5. Independent per-trigger runtime state persisted in signal_trigger_states
  const refreshed = store.getFlow(flow.id);
  assert.equal(refreshed.triggerStates?.live_hook?.triggerCount, 2);
  assert.equal(refreshed.triggerStates?.poll_fallback?.triggerCount, 1);
  assert.equal(refreshed.triggerStates?.poll_fallback?.cursor, "cur-2");
});

test("SharedTriggerRuntime fans out single connector event to both AsyncWakeupManager and SignalFlowEngine, and shares one fs.watch handle per directory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-shared-p3-"));
  const db = new DatabaseSync(":memory:");
  const wakeupStore = new AsyncWakeupStore(db);
  wakeupStore.initialize();
  const signalStore = new SignalFlowStore(db);
  signalStore.initialize();
  const triggerRuntime = new SharedTriggerRuntime();

  const wakeups = [];
  const signalMatters = [];

  const wakeupManager = new AsyncWakeupManager({
    store: wakeupStore,
    triggerRuntime,
    onWakeup: (ev) => wakeups.push(ev),
  });
  const signalEngine = new SignalFlowEngine({
    store: signalStore,
    triggerRuntime,
    runMicroTool: async () => ({ output: [], outputText: "[]" }),
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => false,
    createMatter: async (p) => {
      signalMatters.push(p);
      return { taskId: `sig-task-${signalMatters.length}`, title: p.title };
    },
    wakeMatter: async () => {},
    writeKnowledge: assert.fail,
    stageAction: assert.fail,
    executeActionImmediately: assert.fail,
  });

  t.after(() => {
    wakeupManager.stop();
    signalEngine.stop();
    triggerRuntime.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Create one file_event wakeup + one folder+connector_event multi-trigger SignalFlow on the SAME directory
  wakeupManager.create({
    label: "等待报告落地",
    wakePrompt: "检查报告",
    channelId: "ch-1",
    agentId: "agent-1",
    triggers: [
      { kind: "connector_event", role: "progress", config: { platform: "feishu", textPattern: "deploy" } },
      { kind: "file_event", role: "primary", config: { targetPath: dir, fileEventMode: "new_file", extensions: [".txt"] } },
    ],
  });

  const flow = signalStore.upsertFlow({
    title: "群消息 + 目录双触发",
    source: { kind: "connector_event", platform: "feishu", externalChatId: "oc_ops" },
    triggers: [
      { id: "chat_primary", role: "primary", source: { kind: "connector_event", platform: "feishu", externalChatId: "oc_ops" } },
      { id: "folder_fallback", role: "fallback", source: { kind: "folder", folderPath: dir, extensions: [".txt"], seedExisting: false } },
    ],
    target: defaultTarget,
  });

  wakeupManager.start();
  signalEngine.sync();

  // Both subsystems watching the same dir must share exactly ONE OS fs.watch handle
  assert.equal(triggerRuntime.watchedDirectoryCount, 1);

  // Single-point connector event injection reaches BOTH AsyncWakeupManager and SignalFlowEngine
  await triggerRuntime.publishConnectorEvent({
    externalEventId: "evt-shared-1",
    platform: "feishu",
    endpointId: "ep-feishu",
    externalChatId: "oc_ops",
    externalMessageId: "om_1",
    senderName: "Alice",
    text: "deploy finished",
    timestamp: Date.now(),
  });
  assert.equal(wakeups.length, 1);
  assert.equal(signalMatters.length, 1);
  assert.equal(signalMatters[0].signal.triggerId, "chat_primary");

  // File change triggers folder fallback via shared fs.watch pool without waiting for 45s poll timer
  writeFileSync(join(dir, "report.txt"), "new report", "utf8");
  const deadline = Date.now() + 2_500;
  while (signalMatters.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal(signalMatters.length, 2, "debounced shared fs.watch should trigger folder fallback promptly");
  assert.equal(signalMatters[1].signal.sourceKind, "folder");
  assert.equal(signalMatters[1].signal.triggerId, "folder_fallback");
  assert.equal(signalStore.getFlow(flow.id)?.triggerCount, 2);
});

test("adding fallback trigger preserves existing entity ledger, isolates per-trigger errors, and supports multi-source dryRun dedup", async (t) => {
  const db = new DatabaseSync(":memory:");
  const store = new SignalFlowStore(db);
  store.initialize();
  const created = [];
  let webShouldFail = false;

  const engine = new SignalFlowEngine({
    store,
    runMicroTool: async () => ({
      output: [
        { id: "shared-1", title: "共享告警", status: "open" },
        { id: "tool-only-2", title: "仅小工具发现", status: "open" },
      ],
      outputText: "ok",
    }),
    fetcher: async (url) => {
      if (webShouldFail) {
        return new Response("down", { status: 503, statusText: "Service Unavailable" });
      }
      return new Response(`<html><body>Page ${String(url)}</body></html>`, { status: 200 });
    },
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => true,
    createMatter: async (p) => {
      created.push(p);
      return { taskId: `t-${created.length}`, title: p.title };
    },
    wakeMatter: async () => {},
    writeKnowledge: assert.fail,
    stageAction: assert.fail,
    executeActionImmediately: assert.fail,
  });
  t.after(() => {
    engine.stop();
    db.close();
  });

  // Start as single-trigger webhook rule and dispatch one entity
  const single = store.upsertFlow({
    title: "渐进升级为多触发",
    orgId: "org-a",
    source: { kind: "webhook", pathSlug: "gradual-hook" },
    target: defaultTarget,
  });
  assert.equal((await engine.ingestWebhook("gradual-hook", { id: "shared-1", title: "共享告警", status: "open" })).dispatched, 1);
  assert.equal(store.listEntityStates({ flowId: single.id }).length, 1);

  // Add fallback micro_tool + web_url triggers; existing entity state must NOT be archived/wiped!
  const upgraded = store.upsertFlow({
    ...single,
    triggers: [
      { id: "primary", role: "primary", source: single.source },
      { id: "tool_fb", role: "fallback", source: { kind: "micro_tool", toolId: "tool:fb", seedExisting: false } },
      { id: "web_fb", role: "fallback", source: { kind: "web_url", url: "https://status.example.test", seedExisting: false } },
    ],
  });
  assert.equal(store.listEntityStates({ flowId: upgraded.id }).length, 1, "adding fallback trigger must preserve entity ledger");

  // Dry run skips push webhook, polls pullable triggers, and skips shared-1 (already in ledger!)
  const dry = await engine.dryRunFlow(upgraded, 10);
  assert.equal(dry.ok, true);
  assert.equal(dry.totalFetched, 3);
  assert.equal(dry.wouldDispatchCount, 2);
  assert.equal(dry.skippedCount, 1);

  // If web_fb fails, tool_fb still dispatches tool-only-2 and error counter increments ONLY on web_fb
  webShouldFail = true;
  const pollRes = await engine.pollFlowNow(upgraded.id);
  assert.equal(pollRes.ok, false);
  assert.equal(pollRes.dispatched, 1);
  assert.equal(created.length, 2);
  assert.equal(created[1].signal.entityKey, "tool-only-2");

  const after = store.getFlow(upgraded.id);
  assert.equal(after.triggerStates?.tool_fb?.consecutiveErrors, 0);
  assert.equal(after.triggerStates?.web_fb?.consecutiveErrors, 1);
  assert.match(after.triggerStates?.web_fb?.lastError ?? "", /503/);
});

test("LocalCliServer /api/webhooks/signal/:slug enforces auth (secret or bearer) and dispatches via SharedTriggerRuntime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cli-webhook-"));
  const store = new AgentStore(dir);
  const triggerRuntime = new SharedTriggerRuntime();
  const created = [];
  const engine = new SignalFlowEngine({
    store: store.signalFlows,
    triggerRuntime,
    runMicroTool: async () => ({ output: [], outputText: "" }),
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => false,
    createMatter: async (p) => {
      created.push(p);
      return { taskId: `hook-task-${created.length}`, title: p.title };
    },
    wakeMatter: async () => {},
    writeKnowledge: assert.fail,
    stageAction: assert.fail,
    executeActionImmediately: assert.fail,
  });

  const server = new LocalCliServer({
    dataDir: dir,
    handleRpc: async () => ({}),
    onSignalWebhook: async (slug, payload, meta) => {
      const matched = store.signalFlows.findWebhookTrigger(slug);
      if (!matched || matched.trigger.source.kind !== "webhook") {
        return { ok: false, status: 404, error: "not found" };
      }
      if (!meta.authenticatedByBearer && !matched.trigger.source.secretToken) {
        return { ok: false, status: 401, error: "secret required" };
      }
      const res = await triggerRuntime.dispatchWebhook("signal_flow", {
        slugOrToken: slug,
        payload,
        secretToken: meta.secretToken,
        source: meta.source,
      });
      return { ...res, status: res?.ok ? 200 : 401 };
    },
  });

  t.after(async () => {
    await server.stop();
    engine.stop();
    triggerRuntime.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const manifest = await server.start();
  const baseUrl = `http://${manifest.host}:${manifest.port}`;

  // Create a multi-trigger rule where webhook is the fallback trigger with a secretToken
  store.signalFlows.upsertFlow({
    title: "混合多触发 Webhook 验收",
    source: { kind: "web_url", url: "https://example.test/changelog" },
    triggers: [
      { id: "primary", role: "primary", source: { kind: "web_url", url: "https://example.test/changelog" } },
      { id: "hook_fb", role: "fallback", source: { kind: "webhook", pathSlug: "release-hook", secretToken: "sec-live-999" } },
    ],
    target: defaultTarget,
  });

  // 1. Unauthenticated request rejected with 401
  const rUnauth = await fetch(`${baseUrl}/api/webhooks/signal/release-hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "rel-1", title: "v1.2.3" }),
  });
  assert.equal(rUnauth.status, 401);

  // 2. Wrong X-Keyline-Secret rejected with 401
  const rWrong = await fetch(`${baseUrl}/api/webhooks/signal/release-hook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-keyline-secret": "wrong" },
    body: JSON.stringify({ id: "rel-1", title: "v1.2.3" }),
  });
  assert.equal(rWrong.status, 401);

  // 3. Valid X-Keyline-Secret dispatches cleanly through SharedTriggerRuntime -> SignalFlowEngine
  const rOk = await fetch(`${baseUrl}/api/webhooks/signal/release-hook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-keyline-secret": "sec-live-999" },
    body: JSON.stringify({ id: "rel-1", title: "v1.2.3" }),
  });
  assert.equal(rOk.status, 200);
  const body = await rOk.json();
  assert.equal(body.ok, true);
  assert.equal(body.dispatched, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].signal.triggerId, "hook_fb");
  assert.equal(created[0].signal.triggerRole, "fallback");

  // 4. MCP signal_flow_upsert accepts triggers[]
  const { handleConnectorsMcpTool } = await import("./mcp/handlers-connectors.ts");
  const mcpSaved = await handleConnectorsMcpTool(
    { store: { signalFlows: store.signalFlows }, callbacks: {} },
    { agent: { orgId: "org-mcp" }, externalTrustScope: "owner" },
    "signal_flow_upsert",
    {
      title: "MCP 多触发规则",
      triggers: [
        { role: "primary", source: { kind: "connector_event", platform: "feishu", externalChatId: "oc_1" } },
        { role: "fallback", source: { kind: "webhook", pathSlug: "mcp-fb" } },
      ],
      target: defaultTarget,
    },
  );
  assert.equal(mcpSaved.triggers?.length, 2);
  assert.equal(mcpSaved.source.kind, "connector_event");
});

test("replacing primary trigger clears stale cursor & reseeds primary; collapsing custom-ID multi-trigger canonicalizes state; delivery flow blocks mismatched single triggers[]", async (t) => {
  const db = new DatabaseSync(":memory:");
  const store = new SignalFlowStore(db);
  store.initialize();
  const seenCursors = [];
  const created = [];

  const engine = new SignalFlowEngine({
    store,
    runMicroTool: async ({ toolId, input }) => {
      seenCursors.push({ toolId, cursor: input.cursor });
      if (toolId === "tool:A") {
        return { output: { items: [{ id: "a-1", title: "from A" }], cursor: "cur-A" }, outputText: "A" };
      }
      return { output: { items: [{ id: "c-1", title: "old from C" }], cursor: "cur-C" }, outputText: "C" };
    },
    fetcher: async () => new Response("<html><body>stable</body></html>", { status: 200 }),
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => false,
    createMatter: async (p) => {
      created.push(p);
      return { taskId: `m-${created.length}`, title: p.title };
    },
    wakeMatter: async () => {},
    writeKnowledge: assert.fail,
    stageAction: assert.fail,
    executeActionImmediately: assert.fail,
  });
  t.after(() => {
    engine.stop();
    db.close();
  });

  // 1. Create [primary: tool:A, fallback: web_url] and poll to establish cursor "cur-A"
  const flow = store.upsertFlow({
    title: "主源替换游标与基线测试",
    source: { kind: "micro_tool", toolId: "tool:A", seedExisting: false },
    triggers: [
      { id: "custom_primary", role: "primary", source: { kind: "micro_tool", toolId: "tool:A", seedExisting: false } },
      { id: "web_fb", role: "fallback", source: { kind: "web_url", url: "https://example.test/ok", seedExisting: true } },
    ],
    target: defaultTarget,
  });
  await engine.pollFlowNow(flow.id);
  assert.equal(store.getFlow(flow.id).cursor, "cur-A");
  assert.equal(store.getTriggerState(flow.id, "custom_primary").cursor, "cur-A");

  // 2. Replace primary trigger with tool:C while keeping web_fb (so scopeChanged is false!)
  const replaced = store.upsertFlow({
    ...store.getFlow(flow.id),
    source: { kind: "micro_tool", toolId: "tool:C", seedExisting: false },
    triggers: [
      { id: "custom_primary", role: "primary", source: { kind: "micro_tool", toolId: "tool:C", seedExisting: false } },
      { id: "web_fb", role: "fallback", source: { kind: "web_url", url: "https://example.test/ok", seedExisting: true } },
    ],
  });
  assert.equal(replaced.cursor, undefined, "replaced primary must clear rule-level cursor");
  assert.equal(store.getTriggerState(flow.id, "custom_primary")?.cursor, undefined, "replaced primary must clear trigger-level cursor");
  assert.equal(store.hasPendingBaseline(flow.id, "custom_primary"), true, "replaced primary must require baseline reseed");

  // Next poll must NOT pass stale "cur-A" to tool:C and must seed old items from tool:C instead of dispatching
  const countBefore = created.length;
  const pollAfterReplace = await engine.pollFlowNow(flow.id);
  assert.equal(pollAfterReplace.seeded, true);
  assert.equal(created.length, countBefore, "reseeded replaced primary must not dispatch old items");
  assert.deepEqual(seenCursors.at(-1), { toolId: "tool:C", cursor: null });

  // 3. Collapsing custom-ID multi-trigger down to 1 trigger canonicalizes signal_trigger_states to "primary"
  const collapsed = store.upsertFlow({
    ...store.getFlow(flow.id),
    source: { kind: "micro_tool", toolId: "tool:C", seedExisting: false },
    triggers: [{ id: "custom_primary", role: "primary", source: { kind: "micro_tool", toolId: "tool:C", seedExisting: false } }],
  });
  assert.equal(collapsed.triggers, undefined);
  assert.equal(store.getTriggerState(flow.id, "custom_primary"), undefined, "old custom primary row removed on collapse");
  assert.equal(store.getTriggerState(flow.id, "primary")?.cursor, "cur-C", "state preserved under canonical primary ID");

  // 4. saveDeliveryFlow rejects single-element triggers[] whose source diverges from flow.source
  assert.throws(() => store.saveDeliveryFlow({
    title: "企图绕过交付绑定",
    source: { kind: "github_repo", endpointId: "ep:gh", repo: "org/repo", events: ["issues_opened"], seedExisting: true },
    triggers: [{ id: "primary", role: "primary", source: { kind: "webhook", pathSlug: "spoof" } }],
    target: defaultTarget,
  }), /单一仓库触发源/);
});

