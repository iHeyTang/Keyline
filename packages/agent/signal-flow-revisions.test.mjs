import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { SignalFlowStore, needsSignalBaseline, signalSourceIdentity } from "./signal-flow-store.ts";

const target = { kind: "wake_or_create_matter", ownerAgentId: "agent-a", promptTemplate: "核查资料" };
const poller = { kind: "micro_tool", toolId: "source", seedExisting: false };
const hook = { kind: "webhook", pathSlug: "ops" };

function fixture(t, initial = {}, extra = {}) {
  const db = new DatabaseSync(":memory:");
  const store = new SignalFlowStore(db);
  store.initialize();
  const { id } = store.upsertFlow({ title: "资料核查", orgId: "org", source: poller, target, ...initial });
  const receipts = [], created = [], woken = [];
  const deps = {
    store, countActiveFlowMatters: () => 0, isMatterActiveOrWaiting: () => true,
    createMatter: async p => { created.push(p); return { taskId: "task-" + created.length, title: p.title }; },
    wakeMatter: async p => { woken.push(p); },
    onDecision: d => receipts.push(d),
    ...extra,
  };
  const engine = new SignalFlowEngine(deps);
  t.after(() => { engine.stop(); db.close(); });
  const current = () => store.getFlow(id);
  const revise = change => store.upsertFlow({ ...current(), ...change });
  return { store, engine, id, current, revise, receipts, created, woken, db, deps, poll: () => engine.pollFlowNow(id) };
}

test("expanding an existing folder event seeds the new range once, preserves ignored files and survives restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "kl-events-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "ignore.csv"), "original");
  writeFileSync(join(dir, "older.pdf"), "stored already");
  const source = { kind: "folder", folderPath: dir, extensions: [".csv"], seedExisting: false };
  const { store, id, current, revise, receipts, created, db, deps, poll, engine } = fixture(t, { source });
  assert.equal((await poll()).dispatched, 1);
  const entityKey = "fs:" + join(dir, "ignore.csv");
  store.setEntityStatus(id, entityKey, "ignored");
  const next = { ...current(), source: { ...source, extensions: [".csv", "pdf"] } };
  assert.equal(needsSignalBaseline(current(), next), true);
  assert.equal((await engine.dryRunFlow(next)).wouldDispatchCount, 0);
  assert.equal(receipts.length, 1);
  assert.equal(revise(next).seeded, false);
  assert.equal(store.listFlowRuns(id).length, 1);
  const restartedStore = new SignalFlowStore(db);
  const restartedEngine = new SignalFlowEngine({ ...deps, store: restartedStore });
  t.after(() => restartedEngine.stop());
  assert.equal((await restartedEngine.pollFlowNow(id)).seeded, true);
  assert.equal(current().triggerCount, 1);
  assert.equal(store.getEntityState(id, entityKey).status, "ignored");
  assert.ok(receipts.some(r => r.outcome === "seeded" && r.signal.title === "older.pdf"));
  assert.equal((await restartedEngine.pollFlowNow(id)).dispatched, 0);
  writeFileSync(join(dir, "ignore.csv"), "the new version must stay ignored");
  writeFileSync(join(dir, "new.pdf"), "arrived");
  assert.equal((await restartedEngine.pollFlowNow(id)).dispatched, 1);
  assert.deepEqual(created.map(p => p.title), ["ignore.csv", "new.pdf"]);
});

test("changing an ordinary data source isolates reused business keys, keeps old ignores and never resets history", async t => {
  let revision = 1;
  const { store, id, revise, poll, woken, created } = fixture(t, {}, {
    runMicroTool: async () => ({ output: [{id:"1", revision}, {id:"2", revision}] }),
  });
  assert.equal((await poll()).dispatched, 2);
  store.setEntityStatus(id, "1", "ignored");
  const sourceB = {...poller, toolInput:{store:"B"}};
  revise({source:sourceB});
  assert.equal(store.listEntityStates({flowId:id}).length, 0);
  assert.equal(store.findEntityByLinkedTarget("matter", "task-1"), undefined);
  assert.equal((await poll()).seeded, true);
  revision++;
  assert.equal((await poll()).dispatched, 2);
  assert.equal(woken.length, 0);
  assert.equal(created.length, 4);
  assert.equal(store.listFlowRuns(id).length, 4);
  revise({source:poller});
  assert.equal((await poll()).seeded, true);
  assert.equal(store.getEntityState(id, "1").status, "ignored");
  revision++;
  assert.equal((await poll()).updatedLinked, 1);
  assert.equal(woken[0].matterId, "task-2");
});

test("filter changes on snapshots seed without invoking filter tools, with no loss of existing links", async t => {
  let version = 1, filterCalls = 0;
  const { id, store, poll, current, revise, receipts } = fixture(t, {
    filter:{textPattern:"review"},
  }, { runMicroTool: async ({toolId}) => {
    if (toolId === "filter") { filterCalls++; return {output:true}; }
    return {output:[{id:"a",title:"review",version},{id:"b",title:"draft",version}]};
  }});
  assert.equal((await poll()).dispatched, 1);
  assert.equal(receipts[0].taskId, "task-1");
  assert.equal(receipts[1].outcome, "skipped");
  revise({filter:{filterToolId:"filter"}});
  assert.equal((await poll()).seeded,true);
  assert.equal(filterCalls,0);
  assert.equal((await poll()).dispatched,0);
  version++;
  const res = await poll();
  assert.deepEqual([res.updatedLinked,res.dispatched],[1,1]);
  assert.equal(receipts.find(d=>d.outcome==="updated_linked").taskId,"task-1");
  const data = current();
  const revised = revise({source:{...poller,pollIntervalSec:900},target:{...target,promptTemplate:"仅检查异常"}});
  assert.equal(revised.seeded,true);
  assert.equal(revised.triggerCount,data.triggerCount);
  assert.equal(store.getEntityState(id,"a").linkedTargetId,"task-1");
});

test("an incremental poller retains its checkpoint, and a new event after changing a filter is still accepted",async t=>{
  const cursors=[];
  const { current, poll, revise }=fixture(t, {}, {runMicroTool:async({input})=>{
    cursors.push(input.cursor);
    return {output:{items:[{id:cursors.length,title:"new"}],cursor:"page-"+cursors.length}};
  }});
  assert.equal((await poll()).dispatched,1);
  const next=revise({filter:{textPattern:"new"}});
  assert.equal(next.seeded,true);
  assert.equal(next.cursor,"page-1");
  assert.equal((await poll()).dispatched,1);
  assert.deepEqual(cursors,[null,"page-1"]);
  assert.equal(current().cursor,"page-2");
  assert.equal(signalSourceIdentity(poller),signalSourceIdentity({...poller, pollIntervalSec:800}));
});

test("a stale callback cannot advance a rebound cursor even if a save and restore happen in the same millisecond", async t=>{
  const pending=Promise.withResolvers();
  const { current, poll, store, created, receipts }=fixture(t, {}, {runMicroTool:()=>pending.promise});
  const original=current();
  const polling=poll();
  store.upsertFlow({...original,source:{...poller,toolId:"replacement"}},original.updatedAt);
  store.upsertFlow(original,original.updatedAt);
  pending.resolve({output:{items:[{id:"sensitive"}],cursor:"stale"}});
  assert.equal((await polling).ok,false);
  assert.equal(current().seeded,false);
  assert.equal(current().cursor,undefined);
  assert.equal(current().lastPolledAt,undefined);
  assert.deepEqual([created,receipts],[[],[]]);
});

test("saving a revision during async triage stops stale delivery; passive evidence failures never block the next event",async t=>{
  const pending=Promise.withResolvers();
  const { id, engine, revise, created }=fixture(t,{source:hook,filter:{aiTriageEnabled:true}},
    {aiTriageSignal:()=>pending.promise,onDecision:()=>{throw Error("storage full");}});
  const request=engine.ingestWebhook(id,{id:"a"});
  revise({target:{...target,ownerAgentId:"new"}});
  pending.resolve({pass:true});
  assert.equal((await request).dispatched,0);
  assert.equal(created.length,0);
  assert.equal((await engine.ingestWebhook(id,{id:"b"})).dispatched,1);
  assert.equal(created[0].ownerAgentId,"new");
});

test("pending batch survives pause; ignored items stay out, a re-poll does not duplicate pending items",async t=>{
  const { store,id,engine,revise,receipts,created }=fixture(t,{source:hook,governor:{batchWindowSec:60}});
  assert.equal((await engine.ingestWebhook(id,{items:[{id:"a"},{id:"b"},{id:"c"}]})).queued,3);
  assert.equal((await engine.ingestWebhook(id,{id:"b"})).skipped,1);
  assert.throws(()=>revise({target:{...target,ownerAgentId:"new"}}),/排队/);
  store.setEntityStatus(id,"c","ignored");
  store.setFlowEnabled(id,false);
  await engine.flushBatchForFlow(id);
  assert.equal(created.length,0);
  store.setFlowEnabled(id,true);
  await engine.flushBatchForFlow(id);
  assert.equal(created.length,1);
  assert.equal(created[0].ownerAgentId,"agent-a");
  assert.equal(store.getEntityState(id,"c").status,"ignored");
  assert.equal(receipts.at(-1).taskId,"task-1");
  assert.deepEqual(receipts.at(-1).batch.map(s=>s.entityKey),["a","b"]);
  assert.equal(revise({target:{...target,ownerAgentId:"new"}}).target.ownerAgentId,"new");
});

test("an already-started delivery keeps its original target and pauses are still allowed",async t=>{
  const pending=Promise.withResolvers();
  const {store,id,engine,revise,current}=fixture(t,{source:hook},{createMatter:()=>pending.promise});
  const request=engine.ingestWebhook(id,{id:"a"});
  const alternative={target:{...target,ownerAgentId:"different"}};
  assert.throws(()=>revise(alternative),/派发/);
  store.setFlowEnabled(id,false);
  pending.resolve({taskId:"task-1",title:"文档"});
  assert.equal((await request).dispatched,1);
  assert.equal(current().enabled,false);
  assert.equal(revise(alternative).target.ownerAgentId,"different");
});

test("feed callbacks waiting behind another event cannot enter a new subscription", async t=>{
  const pending=Promise.withResolvers();
  const started=Promise.withResolvers();
  const { engine, revise, created }=fixture(t, {
    source:{kind:"connector_event", platform:"sample", sourceKinds:["feed"]},
    filter:{aiTriageEnabled:true},
  }, {aiTriageSignal:()=>{started.resolve();return pending.promise;}});
  const initial={platform:"sample",sourceKind:"feed",endpointId:"connection",externalChatId:"chat",
    externalMessageId:"message",text:"request",timestamp:Date.now()};
  const first=engine.ingestConnectorEvent({...initial, externalEventId:"ev-1"});
  await started.promise;
  const second=engine.ingestConnectorEvent({...initial, externalEventId:"ev-2"});
  revise({target:{...target,ownerAgentId:"new"}});
  pending.resolve({pass:true});
  assert.deepEqual(await Promise.all([first,second]), [0,0]);
  assert.equal(created.length,0);
  assert.equal(await engine.ingestConnectorEvent({...initial, externalEventId:"ev-3"}),1);
  assert.equal(created[0].ownerAgentId,"new");
});

test("explicitly ignoring an item in a paused batch removes only that item and re-following does not replay it",async t=>{
  const { store,id,engine,revise,created }=fixture(t,{source:hook,governor:{batchWindowSec:60}});
  assert.equal((await engine.ingestWebhook(id,{id:"a"})).queued,1);
  store.setFlowEnabled(id,false);
  store.setEntityStatus(id,"a","ignored");
  revise({target:{...target,ownerAgentId:"new"}});
  store.setEntityStatus(id,"a","completed");
  store.setFlowEnabled(id,true);
  await engine.flushBatchForFlow(id);
  assert.equal((await engine.ingestWebhook(id,{id:"a"})).skipped,1);
  assert.equal(created.length,0);
});

test("a receipt completing after a user ignores the object keeps its link without undoing the ignore",async t=>{
  const pending=Promise.withResolvers();
  const { engine,store,id }=fixture(t,{source:hook}, {wakeMatter:()=>pending.promise});
  assert.equal((await engine.ingestWebhook(id,{id:"a",value:1})).dispatched,1);
  const wake=engine.ingestWebhook(id,{id:"a",value:2});
  store.setEntityStatus(id,"a","ignored");
  pending.resolve();
  assert.equal((await wake).dispatched,1);
  const entry=store.getEntityState(id,"a");
  assert.equal(entry.status,"ignored");
  assert.equal(entry.linkedTargetId,"task-1");
  assert.equal((await engine.ingestWebhook(id,{id:"a",value:3})).skipped,1);
  store.setEntityStatus(id,"a","active");
  assert.equal((await engine.ingestWebhook(id,{id:"a",value:3})).skipped,1);
  assert.equal((await engine.ingestWebhook(id,{id:"a",value:4})).dispatched,1);
});
