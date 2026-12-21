import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { triggerDecisions } from "./trigger-evidence.ts";
import { batchCandidate } from "./trigger-batches.ts";

async function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "kl-batch-advice-"));
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const store = new AgentStore(root);
  const agent = new AgentEngine(store, async () => ({}), () => {});
  agent.tickBackground = () => {};
  t.after(async () => {
    await agent.close();
    store.close();
    rmSync(root, {recursive:true,force:true});
  });

  const orgId = store.workspace.upsertOrganization({name:"社区运营",activate:true}).id;
  const projectId = store.workspace.upsertProject({orgId,name:"用户研究"}).id;
  const ownerAgentId = store.workspace.upsertAgent({orgId,name:"反馈助手"}).id;
  const rpc = (method, args) => agent.handle(method,{orgId,...args});
  const {id} = rpc("signal_flow_upsert",{flow:{
    title:"反馈整理",projectId,source:{kind:"webhook",pathSlug:"reviews"},
    target:{kind:"create_matter",projectId,ownerAgentId,promptTemplate:"按类别汇总用户反馈，保留原编号。",
      autonomyLevel:"L1_readonly",...options.target},
    governor:{dedupMode:"on_change_new",maxConcurrentActive:5,...options.governor},
    effectPolicy:{defaultWriteMode:"stage_for_review",...options.effectPolicy},
  }});
  const current = () => store.signalFlows.getFlow(id);
  const rows = () => triggerDecisions(store,"local",current());
  const offer = (taskId,locale) => rpc("proactive_help",{action:"trigger_insight",kind:"signal_flow",id,taskId,locale});
  const emit = async (num,title) => {
    const sent = await agent.signalFlows.ingestWebhook(id,{id:"f"+num,title:title ?? "反馈 "+num,text:"意见 "+num});
    assert.equal(sent.dispatched,1);
    const taskId = rows()[0].taskId;
    store.background.updateMatterMeta(taskId,{status:"completed",matterPhase:"completed",
      disposition:"closed",bossSummary:"已整理反馈",finishedAt:clock},clock);
    return taskId;
  };
  const wave = async (start,count = 5, interval = 10_000) => {
    clock+= 3600_000;
    for (let i=0; i<count; i++) {
      clock+= interval;
      await emit(start+i);
    }
    return rows()[0].taskId;
  };
  return {agent,id,rpc,offer,current,rows,store,wave,emit,
    detect:(input=rows())=>batchCandidate(store,current(),input,clock,false)};
}

test("two independent bursts suggest grouping only after all work finishes, then create one linked task",async t=>{
  const {agent,id,offer,current,rows,store,wave,emit,rpc} = await setup(t);
  const first = await wave(0);
  assert.equal(offer(first),null);
  await wave(5,4);
  assert.equal(offer(),null);
  const last = await emit(9);
  assert.equal(offer(first),null);
  const suggestion = offer(last);
  assert.equal(suggestion.type,"batch");
  assert.deepEqual(suggestion.plan.intent,{scope:"rule",patch:{batchWindowSec:300}});
  assert.deepEqual(suggestion.evidence.map(row=>row.taskId),rows().map(row=>row.taskId));
  assert.match(suggestion.reason,/5 分钟/);
  assert.equal(current().governor.batchWindowSec,0);
  const before = current();
  const apply = {kind:"signal_flow",id,revision:suggestion.plan.revision,...suggestion.plan.intent,
    action:"apply",insightTicket:suggestion.ticket,confirmed:true};
  const saved = rpc("trigger_revision",apply);
  assert.equal(saved.fields.batchWindowSec,300);
  assert.deepEqual(current().target,before.target);
  assert.equal(offer(),null);
  const queued = await agent.signalFlows.ingestWebhook(id,{items:[{id:"abc",text:"增强筛选"},{id:"xyz",text:"导入格式"}]});
  assert.equal(queued.queued,2);
  assert.equal(queued.dispatched,0);
  await agent.signalFlows.flushBatchForFlow(id);
  const a = store.signalFlows.getEntityState(id,"abc");
  const b = store.signalFlows.getEntityState(id,"xyz");
  assert.equal(a.linkedTargetId,b.linkedTargetId);
  const taskText=store.background.task(a.linkedTargetId).text;
  assert.match(taskText,/增强筛选/);
  assert.match(taskText,/导入格式/);
  assert.equal(rows()[0].count,2);
});

test("slower independent waves choose ten minutes, but edited links invalidate the open draft",async t=>{
  const {offer,wave,store,id,rpc} = await setup(t);
  await wave(0,5,85_000);
  await wave(5);
  const draft = offer(undefined,"en-US");
  assert.equal(draft.plan.intent.patch.batchWindowSec,600);
  assert.match(draft.reason,/10 minutes/);
  store.signalFlows.setEntityStatus(id,"f1","ignored");
  assert.equal(offer(),null);
  assert.throws(()=>rpc("trigger_revision",{kind:"signal_flow",id,action:"apply",confirmed:true,
    revision:draft.plan.revision,insightTicket:draft.ticket,...draft.plan.intent}),/已变化/);
});

test("one large burst, one import, or repeated/untrusted object evidence is insufficient",async t=>{
  const {wave,detect,rows} = await setup(t);
  await wave(0,10);
  assert.equal(detect(),undefined);
  await wave(10);
  const baseline = rows();
  assert.equal(detect(baseline).type,"batch");
  const [first,...rest]=baseline;
  for (const change of [{stableEntity:false},{object:rest[0].object},{priorTaskId:"old"},
    {config:"older"},{source:"moved"},{count:3}]) {
    assert.equal(detect([{...first,...change},...rest]),undefined);
  }
  await wave(15,6,0);
  assert.equal(detect(),undefined);
});

test("an incomplete task or a stale completion cannot justify batching other work",async t=>{
  const {wave,detect,rows,store}=await setup(t);
  await wave(10);
  await wave(15);
  const older=rows()[7];
  assert.ok(detect());
  store.background.updateMatterMeta(older.taskId,{status:"failed",error:"提取失败"},Date.now());
  assert.equal(detect(),undefined);
});

test("per-record instructions, sensitive timing and template routing veto batch suggestions",async t=>{
  for (const target of [
    {promptTemplate:"请逐条整理反馈，回复所有客户"},
    {promptTemplate:"归类反馈，保留 {{payload.code}}"},
    {promptTemplate:"分类并立即发送给主管"},
    {promptTemplate:"分类反馈",autonomyLevel:"L2_isolated_work"},
    {promptTemplate:"查明原因"},
  ]) {
    const {wave,detect}=await setup(t,{target});
    await wave(0);
    await wave(10);
    assert.equal(detect(),undefined);
  }
});
