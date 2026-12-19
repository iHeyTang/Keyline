import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SignalFlowStore } from "./signal-flow-store.ts";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { handleCapabilityFlow } from "./plugins/capability-flows.ts";
import { CapabilityRuntime } from "./plugins/capability-runtime.ts";

const target = { slug: "sample", agentId: "agent:one", endpointId: "ep:ext:sample:123", actionId: "page.read", channelId: "channel:one" };
const args = { ...target, enabled: true, paramsTemplate: { pageId: "{{payload.externalMessageId}}" } };
const event = { platform: "ext:sample", endpointId: target.endpointId, sourceKind: "feed",
  externalEventId: "first", externalMessageId: "page", externalChatId: "page", timestamp: Date.now(),
  text: "{{payload.endpointId}}", isLocalManagedBot: false };

function fixture(t, invoke = true) {
  const db = new DatabaseSync(":memory:");
  const store = new SignalFlowStore(db);
  store.initialize();
  const calls = [];
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-flow-"));
  const action = {
    account: "workspace", expose: ["automation"], resourceKey: "pageId",
    inputSchema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"] },
  };
  const runtime = new CapabilityRuntime({ dataDir, resolveProject: () => undefined,
    bindings: () => [{
      plugin: {
        slug: target.slug, version: "2", webApps: [], resources: [],
        identities: [{ account: "workspace", endpointId: target.endpointId, connected: true }],
        actions: [{ ...action, id: "page.read", risk: "read" }, { ...action, id: "page.update", risk: "write" }],
      },
      principal: () => "user-one",
      run: async (action, endpointId, input) => { calls.push({ action: action.id, endpointId, input }); return { data: "ok" }; },
    }],
  });
  const engine = new SignalFlowEngine({ store,
    invokePluginAction: invoke ? async ({ target: binding, input, requestId, sourceEndpointId, sourcePlatform }) => {
      assert.equal(sourceEndpointId, target.endpointId);
      assert.equal(sourcePlatform, event.platform);
      return runtime.invoke(binding, input, requestId, { agentId: binding.agentId, channelId: binding.channelId }, "automation");
    } : undefined,
    executeActionImmediately: assert.fail, stageAction: assert.fail,
  });
  t.after(() => { engine.stop(); runtime.close(); db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const save = (value, check = () => {}) => handleCapabilityFlow(store, "plugin_capability_flow_upsert", value, check);
  return { store, runtime, calls, engine, save };
}

test("local-only opt-in pins the connector, partner and action, excluding chat, remote templates and MCP rule mutations", async (t) => {
  const { store, runtime, calls, engine, save } = fixture(t);
  assert.throws(() => save(args, () => { throw Error("not granted"); }), /not granted/);
  assert.throws(() => save({ ...args, agentId: "{{payload.text}}" }), /明确选定/);
  assert.throws(() => save({ ...args, paramsTemplate: { x: "{{payload.__proto__}}" } }), /未获准/);
  const { id } = save(args);
  assert.equal(save(args).id, id);
  const flow = store.getFlow(id);
  assert.throws(() => store.upsertFlow(flow), /本地插件/);
  assert.throws(() => store.upsertPluginActionFlow({ ...flow, target: { ...flow.target, stageForReview: false } }), /审批/);
  assert.throws(() => store.upsertPluginActionFlow({ ...flow, source: { kind: "webhook" } }), /业务事件/);
  assert.throws(() => store.upsertPluginActionFlow({ ...flow, governor: { batchWindowSec: 90 } }), /聚合/);
  runtime.grant({ ...target, resourceId: "page" }, true);
  for (const patch of [{ sourceKind: "group" }, { sourceKind: undefined }, { isLocalManagedBot: true },
    { endpointId: "other" }, { platform: "other" }, { externalMessageId: "other" }]) {
    assert.equal(await engine.ingestConnectorEvent({ ...event, ...patch }), 0);
  }
  assert.equal(calls.length, 0);
  assert.equal(await engine.ingestConnectorEvent(event), 1);
  assert.equal(await engine.ingestConnectorEvent(event), 0);
  assert.deepEqual(calls, [{ action: "page.read", endpointId: target.endpointId, input: { pageId: "page" } }]);
  assert.equal(store.listFlowRuns(id)[0].outcome, "dispatched");
  save({ ...args, enabled: false }, assert.fail);
  assert.throws(() => store.setFlowEnabled(id, true), /本地插件/);
  assert.equal(await engine.ingestConnectorEvent({ ...event, externalEventId: "second", text: "changed" }), 0);
});

test("automation writes use a single pending receipt, no direct execution, and revocation invalidates approval", async (t) => {
  const { store, runtime, calls, engine, save } = fixture(t);
  const write = { ...target, actionId: "page.update" };
  const { id } = save({ ...args, ...write });
  runtime.grant(write, true);
  assert.equal(await engine.ingestConnectorEvent(event), 1);
  assert.equal(await engine.ingestConnectorEvent(event), 0);
  const [pending] = runtime.list(write).receipts;
  assert.equal(pending.status, "pending");
  assert.equal(store.listFlowRuns(id)[0].targetId, pending.id);
  assert.equal(calls.length, 0);
  await runtime.decide(pending.id, true);
  assert.equal(calls.length, 1);
  assert.equal(await engine.ingestConnectorEvent({ ...event, externalEventId: "two", text: "changed" }), 1);
  const next = runtime.list(write).receipts.find(r => r.status === "pending");
  runtime.grant(write, false);
  await assert.rejects(runtime.decide(next.id, true), /获准/);
  assert.equal(calls.length, 1);
});

test("missing host action runtime fails closed with a local explanatory history entry", async (t) => {
  const { store, calls, engine, save } = fixture(t, false);
  const { id } = save(args);
  assert.equal(await engine.ingestConnectorEvent(event), 0);
  assert.equal(store.listFlowRuns(id)[0].outcome, "error");
  assert.deepEqual(calls, []);
});

test("declared source, object and property filters constrain execution and keep legacy rule identity", async t => {
  const {store, calls, runtime, engine, save} = fixture(t);
  const {id} = save(args);
  const filtered = {...args, sourceId:"article.changed",filters:{parent:"source-1",state:"Review",owner:"user-2"}};
  assert.equal(save(filtered).id, id);
  assert.notEqual(save({...args,sourceId:"article.created"}).id,id);
  runtime.grant(target,true);
  const matched = {...event,sourceId:filtered.sourceId,filters:{parent:"source-1",state:"Review",owner:["user-1","user-2"]}};
  for (const patch of [{sourceId:"unrelated"},{filters:{}},{filters:{...matched.filters,state:"Archived"}},
                       {filters:{...matched.filters,parent:"other"}},{filters:{...matched.filters,owner:["user-1"]}}]) {
    assert.equal(await engine.ingestConnectorEvent({...matched,...patch}),0);
  }
  assert.equal(await engine.ingestConnectorEvent(matched),1);
  assert.equal(calls.length,1);
  assert.deepEqual(store.getFlow(id).target.plugin.filters,filtered.filters);
});
