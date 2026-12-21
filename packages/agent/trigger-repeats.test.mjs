import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { opaque } from "./proactive-policy.ts";
import { triggerDecisions } from "./trigger-evidence.ts";
import { repeatCandidate } from "./trigger-repeats.ts";

function fixture(t, dedupMode = "always", extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "kl-trigger-repeats-"));
  const store = new AgentStore(root);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(root, {recursive:true, force:true});
  });
  const ws = store.workspace;
  const orgId = ws.upsertOrganization({name:"门店", activate:true}).id;
  const projectId = ws.upsertProject({orgId, name:"经营"}).id;
  const ownerAgentId = ws.upsertAgent({orgId, name:"经营分析师"}).id;
  const rpc = (method, args) => engine.handle(method, {orgId,...args});
  const flow = rpc("signal_flow_upsert",{flow:{
    title:"订单跟进", projectId, source:{kind:"webhook", pathSlug:"orders"},
    target:{kind:"wake_or_create_matter",ownerAgentId,projectId,promptTemplate:"汇总订单",autonomyLevel:"L1_readonly"},
    governor:{dedupMode, maxConcurrentActive:5}, effectPolicy:{defaultWriteMode:"stage_for_review"}, ...extra,
  }});
  const current = () => store.signalFlows.getFlow(flow.id);
  const receipts = () => triggerDecisions(store, "local", current());
  const suggest = (rows=receipts(), rule=current()) => repeatCandidate(store,rule,rows,Date.now(),false);
  const finish = (id, disposition="closed", updates={}) => store.background.updateMatterMeta(id,{
    status:"completed", matterPhase:"completed", finishedAt:Date.now(), disposition, bossSummary:"已完成",...updates,
  }, Date.now());
  const emit = async (payload, disposition="closed") => {
    const {dispatched} = await engine.signalFlows.ingestWebhook(flow.id, payload);
    assert.equal(dispatched,1);
    const [d] = receipts();
    assert.equal(d.outcome,"dispatched");
    if (disposition) finish(d.taskId,disposition);
    return d.taskId;
  };
  return {orgId, ownerAgentId, engine, store, flow, current, rpc, emit, receipts, suggest, finish};
}

test("three independent tasks from unchanged data suggest only a change gate; applying the patch still accepts changes",async t=>{
  const {flow,rpc,emit,receipts,suggest,engine} = fixture(t);
  const payload = {id:"A012", title:"订单 A012",金额:12500};
  const a = await emit(payload);
  const b = await emit(payload);
  assert.equal(suggest(),undefined);
  const c = await emit(payload);
  const candidate = suggest();
  assert.equal(candidate?.type,"unchanged");
  assert.deepEqual(candidate.taskIds,[c,b,a]);
  assert.deepEqual(candidate.patch,{dedupMode:"on_change_new"});
  const args = {kind:"signal_flow",id:flow.id,scope:"rule"};
  const {revision} = rpc("trigger_revision",{...args,action:"get"});
  rpc("trigger_revision",{...args,revision,action:"apply",confirmed:true,patch:candidate.patch});
  assert.equal((await engine.signalFlows.ingestWebhook(flow.id,payload)).skipped,1);
  assert.equal((await engine.signalFlows.ingestWebhook(flow.id,{...payload,金额:15000})).dispatched,1);
  assert.equal(receipts().filter(d=>d.outcome==="dispatched").length,4);
  assert.equal(suggest(),undefined);
});

test("links reflect eligibility at dispatch, even after older tasks were closed",async t=>{
  const {store,flow,emit,finish,receipts,suggest} = fixture(t,"on_change_new");
  const a = await emit({id:"A012",金额:100},"needs_action");
  const b = await emit({id:"A012",金额:200},"needs_action");
  finish(a);
  assert.equal(suggest(),undefined);
  const c = await emit({id:"A012",金额:300},null);
  finish(b);
  assert.equal(suggest(),undefined);
  finish(c);
  assert.equal(suggest()?.type,"continue");
  assert.deepEqual(suggest().patch,{dedupMode:"on_change_update_linked"});
  assert.deepEqual(suggest().taskIds,[c,b,a]);
  const [newest,second,first] = receipts();
  assert.equal(newest.priorOpen,true);
  assert.equal(second.priorOpen,true);
  assert.equal(suggest([newest, {...second,priorOpen:undefined}, first]),undefined);
  assert.equal(suggest([newest, {...second,stableEntity:undefined}, first]),undefined);
  assert.equal(suggest([newest, newest, first]),undefined);
  assert.equal(suggest([newest, {...second,taskId:first.taskId}, first]),undefined);
  store.signalFlows.setEntityStatus(flow.id,"A012","ignored");
  assert.equal(suggest(),undefined);
});

test("already closed tasks, failed work and broken links never justify continuing",async t=>{
  const {emit,finish,suggest,receipts} = fixture(t,"on_change_new");
  const a = await emit({id:"A012",金额:100});
  const b = await emit({id:"A012",金额:200},"needs_action");
  finish(a,"needs_action");
  const c = await emit({id:"A012",金额:300},"needs_action");
  assert.equal(suggest(),undefined);
  await emit({id:"A012",金额:400});
  assert.deepEqual(suggest()?.taskIds.slice(1),[c,b]);
  const [newest,second,first] = receipts();
  assert.equal(suggest([{...newest,priorTaskId:a}, second, first]),undefined);
  finish(c,"closed",{status:"failed"});
  assert.equal(suggest(),undefined);
});

test("missing or ambiguous identifiers, coincident titles, true changes and repeated polls are not duplicates",async t=>{
  const {emit,suggest} = fixture(t);
  for (const id of [undefined,["abc"],{id:42},"unknown"]) {
    for (let i=0; i<3; i++) await emit({id,title:"同一客户"});
    assert.equal(suggest(),undefined);
  }
  for (const id of ["a","b","c"]) await emit({id,title:"同一客户"});
  for (const amount of [1,2,3]) await emit({id:"A012",金额:amount});
  assert.equal(suggest(),undefined);
  const changed = fixture(t,"on_change_new");
  await changed.emit({id:"A012"});
  for (let i=0;i<6;i++) assert.equal((await changed.engine.signalFlows.ingestWebhook(changed.flow.id,{id:"A012"})).skipped,1);
  assert.equal(changed.suggest(),undefined);
});

test("sensitive, explicitly separate or write-oriented rules are never automatic candidates",async t=>{
  for (const title of ["逐条登记","每次变化都要独立处理","退款审批","支付告警","验证码","Separate receipt per event"]) {
    const {emit,suggest} = fixture(t,"always",{title});
    for (let i=0;i<3;i++) await emit({id:"A012"});
    assert.equal(suggest(),undefined,title);
  }
  const {store,flow,emit,suggest} = fixture(t);
  for (let i=0;i<3;i++) await emit({id:"A012"});
  assert.ok(suggest());
  store.signalFlows.saveDeliveryEntry("rule",flow.id,{id:"grant"});
  assert.equal(suggest(),undefined);
});

test("receipts do not retain actual identifiers, fields or raw values and disable optional learning with proactive help off",async t=>{
  const {rpc,orgId,emit,receipts,suggest} = fixture(t);
  const payload={id:"secret-id",fields:{状态:"已成交",status:"CLOSED",客户状态:"正常",名称:"陈美"}};
  await emit(payload);
  const [receipt] = receipts();
  assert.deepEqual(receipt.statusDigests,[opaque("状态","已成交"),opaque("status","closed")]);
  assert.doesNotMatch(JSON.stringify(receipt),/已成交|状态|正常|CLOSED|secret-id|陈美/);
  const prefs = rpc("proactive_settings",{});
  rpc("proactive_settings",{orgId,scope:prefs.scope,mode:"off"});
  for(let i=0;i<3;i++) await emit(payload);
  const latest = receipts()[0];
  assert.equal(latest.statusDigests,undefined);
  assert.equal(latest.priorTaskId,undefined);
  assert.equal(suggest(),undefined);
});

test("a human follow-up requiring separate review or an approved write cancels the suggestion",async t=>{
  const {store,emit,suggest} = fixture(t);
  const id = await emit({id:"order"});
  await emit({id:"order"});
  await emit({id:"order"});
  assert.ok(suggest());
  const task = store.background.task(id);
  store.workspace.sendMail({taskId:id,rootTaskId:id,channelId:task.channelId,
    kind:"boss_instruction",subject:"处理方式",body:"这批订单要分开处理",metadata:{followupTaskId:"followup"}});
  assert.equal(suggest(),undefined);
  const m = fixture(t);
  const other = await m.emit({id:"order"});
  await m.emit({id:"order"});
  await m.emit({id:"order"});
  assert.ok(m.suggest());
  m.store.stagedActions.create({matterId:other,orgId:m.orgId,actionType:"feishu_bitable_update",title:"写入状态",params:{}});
  assert.equal(m.suggest(),undefined);
});

test("adopting the continuation suggestion only appends updates to an open task",async t=>{
  const {rpc,flow,engine,emit,suggest,finish,receipts} = fixture(t,"on_change_new");
  const calls = [];
  engine.handleMatterInstruct = async (taskId,text,attachments,mode)=>calls.push({taskId,mode});
  for (const amount of [100,200,300]) await emit({id:"A012",amount},"needs_action");
  const candidate = suggest();
  assert.equal(candidate.type,"continue");
  const [latest] = candidate.taskIds;
  const ref = {kind:"signal_flow",id:flow.id,scope:"rule"};
  const {revision} = rpc("trigger_revision",{...ref,action:"get"});
  rpc("trigger_revision",{...ref,revision,action:"apply",confirmed:true,patch:candidate.patch});
  assert.deepEqual(calls,[]);
  await engine.signalFlows.ingestWebhook(flow.id,{id:"A012",amount:400});
  assert.deepEqual(calls,[{taskId:latest,mode:"queue"}]);
  assert.equal(receipts()[0].outcome,"updated_linked");
  finish(latest);
  const next = await emit({id:"A012",amount:500});
  assert.notEqual(next,latest);
  assert.equal(calls.length,1);
});

test("failure to capture historical task status cannot interrupt real dispatches",async t=>{
  const {engine,emit,suggest} = fixture(t,"on_change_new");
  engine.signalFlows.deps.isMatterActiveOrWaiting = ()=>{throw new Error("transient");};
  for (const amount of [100,200,300]) await emit({id:"A012",amount},"needs_action");
  assert.equal(suggest(),undefined);
});
