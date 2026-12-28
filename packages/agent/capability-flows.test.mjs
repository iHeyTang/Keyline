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

function fixture(t, invoke = true, provider = {}) {
  const db = new DatabaseSync(":memory:");
  const store = new SignalFlowStore(db);
  store.initialize();
  const calls = [];
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-flow-"));
  const action = {
    account: "workspace", resource: "page", expose: ["automation"], resourceKey: "pageId",
    inputSchema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"] },
  };
  const runtime = new CapabilityRuntime({ dataDir, resolveProject: () => undefined,
    bindings: () => [{
      plugin: {
        slug: target.slug, version: "2", webApps: [], resources: provider.resources ?? [],
        identities: [{ account: "workspace", endpointId: target.endpointId, connected: true }],
        actions: [{ ...action, id: "page.read", risk: "read" }, { ...action, id: "page.update", risk: "write" }],
      },
      principal: () => "user-one",
      run: async (action, endpointId, input) => { calls.push({ action: action.id, endpointId, input }); return provider.read?.() ?? { data: "ok" }; },
    }],
  });
  const engine = new SignalFlowEngine({ store,
    invokePluginAction: invoke ? async ({ target: binding, input, requestId, sourceEndpointId, sourcePlatform }) => {
      assert.equal(sourceEndpointId, target.endpointId);
      assert.equal(sourcePlatform, event.platform);
      return runtime.invoke(binding, input, requestId, { agentId: binding.agentId, channelId: binding.channelId }, "automation");
    } : undefined,
    executeActionImmediately: assert.fail, stageAction: assert.fail,
    publishPluginSummary: id => runtime.publishAutomationSummary(id),
    linkedPluginMatter: id => runtime.linkedMatter(id),
    syncPluginMatter: (id,taskId) => runtime.syncMatter(id,taskId,() => true),
    countActiveFlowMatters: () => 0, isMatterActiveOrWaiting: () => false,
    createMatter: assert.fail, wakeMatter: assert.fail, ...provider.deps,
  });
  t.after(() => { engine.stop(); runtime.close(); db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const save = (value, check = () => {}) => handleCapabilityFlow(store, "plugin_capability_flow_upsert", value, check, "org-a");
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

test("only declared UUID resources equate trusted links, dashed IDs and simple IDs, including revocation", async t => {
  const id = "f".repeat(32), dashed = "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF";
  const url = "https://docs.example.org/path/Title-" + dashed + "?view=1";
  const {runtime,calls} = fixture(t, true, {resources:[{id:"page",idFormat:"uuid",hosts:["example.org"]}]});
  const read = pageId => runtime.invoke(target, {pageId}, "read", target, "automation");
  runtime.grant({...target,resourceId:url},true);
  assert.equal(runtime.list(target).grants[0].resourceId,id);
  assert.equal((await read(dashed)).status,"success");
  assert.equal((await read(id)).status,"success");
  assert.equal((await read(url)).status,"success");
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].input,{pageId:id});
  for (const value of ["https://invalidexample.org/"+id,"https://docs.example.org:88/"+id,
    "https://user@docs.example.org/"+id,"https://docs.example.org/?id="+id,"z"+id]) {
    assert.throws(()=>runtime.grant({...target,resourceId:value},true));
    await assert.rejects(read(value));
  }
  await assert.rejects(runtime.invoke(target, {pageId:"a".repeat(32)}, "other", target, "automation"),/获准/);
  runtime.grant({...target,resourceId:dashed},false);
  await assert.rejects(read(id),/获准/);
  const plain = fixture(t);
  plain.runtime.grant({...target,resourceId:url},true);
  await assert.rejects(plain.runtime.invoke(target,{pageId:id},"plain",target,"automation"),/获准/);
});

test("change summaries and linked read-only matters are opt-in, ordered and deduplicated by verified readback",async t=>{
  const created=[], woken=[];
  let fingerprint="a".repeat(64), active=true;
  const provider = {
    read:()=>({title:"Plan",data:{text:"unrelated document"},change:{summary:"Budget 25 @other",fingerprint}}),
    deps:{
      createMatter:async p=>{created.push(p);return {taskId:"matter:"+created.length,title:p.title};},
      wakeMatter:async p=>{woken.push(p);},
      isMatterActiveOrWaiting:()=>active,
    },
  };
  const {runtime,engine,store,save}=fixture(t,true,provider);
  const sourceId="article.changed";
  const emit=externalEventId=>engine.ingestConnectorEvent({...event,externalEventId,sourceId});
  runtime.grant(target,true);
  assert.throws(()=>save({...args,delivery:"matter"}),/事件源/);
  assert.throws(()=>save({...args,sourceId,delivery:"send"}),/处理方式/);
  const rule={...args,sourceId};
  const {id}=save(rule);
  assert.equal(await emit("legacy"),1);
  const summaries=()=>runtime.list(target).receipts.filter(r=>r.showChange);
  assert.equal(summaries().length,0);
  assert.equal(save({...rule,delivery:"summary"}).id,id);
  assert.equal(await emit("show"),1);
  assert.equal(summaries()[0].result.change.summary,"Budget 25 @other");
  assert.equal(await emit("formatting"),0);
  assert.equal(summaries().length,1);
  assert.equal(created.length,0);
  assert.equal(save({...rule,delivery:"matter"}).id,id);
  assert.deepEqual(await Promise.all([emit("start"),emit("repeat"),emit("repeat")]),[1,0,0]);
  assert.equal(created.length,1);
  assert.equal(created[0].safetyMode,"readonly");
  assert.equal(created[0].ownerAgentId,target.agentId);
  assert.equal(created[0].pluginOrigin.channelId,target.channelId);
  assert.match(created[0].text,/Budget 25/);
  assert.doesNotMatch(created[0].text,/@other|unrelated document|payload.endpointId/);
  assert.equal(woken.length,0);
  fingerprint="b".repeat(64);
  assert.equal(await emit("updated"),1);
  assert.equal(woken[0].matterId,"matter:1");
  assert.equal(store.listFlowRuns(id).filter(r=>r.outcome==="updated_linked").length,1);
  active=false;
  fingerprint="c".repeat(64);
  assert.equal(await emit("again"),1);
  assert.equal(created.length,2);
  runtime.grant(target,false);
  assert.equal(summaries().length,0);
  assert.equal(await emit("revoked"),0);
  assert.equal(woken.length,1);
  assert.equal(created.length,2);
});

test("a disabled subscription or malformed readback cannot spawn tasks",async t=>{
  const sourceId="article.changed";
  const rule={...args,sourceId,delivery:"matter"};
  let disabled=false;
  const {engine,runtime,save}=fixture(t,true,{
    read:()=>{
      if (disabled) save({...rule,enabled:false});
      return {data:null,change:{fingerprint:disabled?"b".repeat(64):"x",summary:"Example"}};
    },
  });
  runtime.grant(target,true);
  save(rule);
  assert.equal(await engine.ingestConnectorEvent({...event,sourceId}),0);
  disabled=true;
  assert.equal(await engine.ingestConnectorEvent({...event,sourceId,externalEventId:"second"}),0);
});

test("subscription ownership comes from the host channel, preserves old IDs and keeps generic globals visible", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new SignalFlowStore(db);
  store.initialize();
  const rpc = (orgId, enabled, authorize = () => {}) => handleCapabilityFlow(store, "plugin_capability_flow_upsert",
    { ...args, enabled, orgId: "spoofed" }, authorize, orgId);
  const { id } = rpc("a", true);
  assert.equal(store.getFlow(id).orgId, "a");
  assert.equal(store.listFlows({orgId:"a"}).length, 1);
  assert.equal(store.listFlows({orgId:"b"}).length, 0);
  assert.throws(() => store.assertPluginFlowScope(id, "b"), /组织/);
  assert.throws(() => rpc("b", false), /组织/);
  store.setFlowEnabled(id, false);
  assert.throws(() => rpc("a", true, () => {throw Error("grant revoked");}), /revoked/);
  assert.equal(store.getFlow(id).enabled, false);
  assert.equal(rpc("a", true).id, id);
  db.exec("UPDATE signal_flow_rules SET org_id = NULL");
  store.upsertFlow({title:"Unscoped", source:{kind:"webhook"}, target:{kind:"create_matter"}});
  assert.equal(store.listFlows({orgId:"b"}).length, 1);
  assert.equal(store.listFlows({orgId:"a"}).length, 1);
});

test("MCP operations cannot list or change another organization's subscription by supplying its ID", async t => {
  const { handleConnectorsMcpTool } = await import("./mcp/handlers-connectors.ts");
  const { store, save } = fixture(t);
  const { id } = save(args);
  store.upsertEntityState({ flowId: id, sourceId: "source", entityKey: "entry", fingerprint: "initial" });
  const run = (orgId, method, input = {}) => handleConnectorsMcpTool(
    { store: { signalFlows: store }, callbacks: {} }, { agent: {orgId} }, method, { ...input, orgId: "org-a" });
  for (const org of ["org-b", undefined]) {
    assert.equal((await run(org, "signal_flow_list")).length, 0);
    assert.equal((await run(org, "signal_flow_entities")).length, 0);
    for (const action of ["delete", "disable", "enable", "poll_now"]) {
      await assert.rejects(run(org, "signal_flow_manage", {id, action}), /组织/);
    }
    for (const action of ["ignore", "reset"]) {
      await assert.rejects(run(org, "signal_flow_entities", {action, sourceId: "source", entityKey: "entry"}), /组织/);
    }
  }
  assert.equal((await run("org-a", "signal_flow_list")).length, 1);
  assert.equal((await run("org-a", "signal_flow_entities")).length, 1);
  assert.equal((await run("org-a", "signal_flow_manage", {id, action: "disable"})).enabled, false);
});

test("opted-in events update the same manual link without creating a task or waking a writable agent",async t=>{
  let v=1;
  const {runtime,engine,store,save}=fixture(t,true,{
    read:()=>({remoteId:"page",title:"Plan",data:{version:v},change:{summary:"v"+v,fingerprint:String(v).repeat(64)}}),
    deps:{isMatterActiveOrWaiting:()=>true},
  });
  runtime.grant(target,true);
  const scope={agentId:target.agentId,channelId:target.channelId,taskId:"matter:manual"};
  const receipt=await runtime.invoke(target,{pageId:"page"},"manual",scope,"automation");
  await runtime.reference(receipt.id,scope,undefined,"link");
  const {id}=save({...args,sourceId:"article.changed",delivery:"matter"});
  const emit=externalEventId=>engine.ingestConnectorEvent({...event,externalEventId,sourceId:"article.changed",resourceId:"page"});
  v=2;
  assert.deepEqual(await Promise.all([emit("two"),emit("two-again")]),[1,0]);
  const [pinned]=runtime.list(scope).receipts;
  assert.equal(pinned.id,receipt.id);
  assert.equal(pinned.reference.version,"2");
  assert.equal(pinned.result.change.summary,"v2");
  assert.equal(store.listFlowRuns(id).find(r=>r.outcome==="updated_linked").targetId,scope.taskId);
  runtime.unlink(pinned.id,scope);
  assert.equal(runtime.list(scope).receipts[0].reference,undefined);
});

test("independent event sources for a single resource create one read-only task and only wake it on changes",async t=>{
  let version=1;
  const tasks=[],wake=[];
  const {runtime,engine,save}=fixture(t,true,{
    read:()=>({remoteId:"page",title:"Document",data:{version},change:{summary:"v"+version,fingerprint:String(version).repeat(64)}}),
    deps:{
      createMatter:async args=>{tasks.push(args);return {taskId:"matter:"+tasks.length,title:args.title};},
      isMatterActiveOrWaiting:id=>id==="matter:1",
      wakeMatter:async args=>wake.push(args.matterId),
    },
  });
  runtime.grant(target,true);
  const sources=["article.changed","article.created"];
  for(const sourceId of sources)save({...args,sourceId,delivery:"matter"});
  const emit=()=>Promise.all(sources.map(sourceId=>engine.ingestConnectorEvent({...event,sourceId,
    externalEventId:sourceId+version,resourceId:"page",externalChatId:sourceId})));
  assert.deepEqual(await emit(),[1,1]);
  assert.equal(tasks.length,1);
  assert.deepEqual(wake,[]);
  version++;
  assert.deepEqual(await emit(),[1,1]);
  assert.equal(tasks.length,1);
  assert.deepEqual(wake,["matter:1"]);
  const rows=runtime.list({...target,taskId:"matter:1"}).receipts;
  assert.equal(rows.length,1);
  assert.equal(rows[0].reference.version,"2");
});

test("plugin action flows strictly forbid multi-trigger bindings both on save and at runtime dispatch", async t => {
  const { store, runtime, calls, engine, save } = fixture(t);
  const { id } = save(args);
  const flow = store.getFlow(id);
  runtime.grant({ ...target, resourceId: "page" }, true);

  // Reject multi-trigger, empty triggers, mismatched source, or fallback role in validatePluginFlow / upsertPluginActionFlow
  assert.throws(() => store.upsertPluginActionFlow({
    ...flow,
    triggers: [
      { id: "primary", role: "primary", source: flow.source },
      { id: "fallback", role: "fallback", source: { kind: "webhook", pathSlug: "bypass" } },
    ],
  }), /单一受信任业务事件源|多触发源/);
  assert.throws(() => store.upsertPluginActionFlow({
    ...flow,
    triggers: [],
  }), /单一受信任业务事件源|多触发源/);
  assert.throws(() => store.upsertPluginActionFlow({
    ...flow,
    triggers: [{ id: "primary", role: "fallback", source: flow.source }],
  }), /单一受信任业务事件源|多触发源/);
  assert.throws(() => store.upsertPluginActionFlow({
    ...flow,
    triggers: [{ id: "primary", role: "primary", source: { kind: "webhook", pathSlug: "spoof" } }],
  }), /单一受信任业务事件源|多触发源/);

  // Even if triggers_json were tampered directly in SQLite, runtime dispatch fails closed
  store.db.prepare("UPDATE signal_flow_rules SET triggers_json = ? WHERE id = ?").run(
    JSON.stringify([
      { id: "primary", role: "primary", source: flow.source },
      { id: "injected", role: "fallback", source: { kind: "webhook", pathSlug: "evil" } },
    ]),
    id,
  );
  assert.equal(await engine.ingestConnectorEvent(event), 0);
  assert.equal(calls.length, 0);
  assert.equal((await engine.ingestWebhook("evil", { id: "page" })).ok, false);
  assert.equal(calls.length, 0);
});
