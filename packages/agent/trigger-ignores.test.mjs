import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { day, opaque } from "./proactive-policy.ts";
import { fileObject, triggerDecisions } from "./trigger-evidence.ts";
import { ignoreCandidate, recordTriggerIgnore } from "./trigger-ignores.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"kl-ignore-"));
  const folderPath = join(dir,"inbox");
  mkdirSync(folderPath);
  const store = new AgentStore(join(dir,"workspace"));
  const engine = new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground = ()=>{};
  t.after(async()=>{
    await engine.close();
    store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const {workspace:ws,background:db} = store;
  const orgId = ws.upsertOrganization({name:"测试",activate:true}).id;
  const projectId = ws.upsertProject({name:"项目",orgId}).id;
  const agent = ws.upsertAgent({orgId,name:"伙伴"});
  const channelId = ws.ensureAgentDirectChannel(agent,Date.now()).id;
  const rpc = (method,args)=>engine.handle(method,{orgId,...args});
  const watcher = (options={})=>rpc("watcher_create",{
    title:"材料",folderPath,extensions:[".png",".psd"],projectId,targetAgentId:agent.id,
    channelId,promptTemplate:"整理材料",...options,
  });
  const flow = (filter={})=>rpc("signal_flow_upsert",{flow:{
    title:"订单",projectId,source:{kind:"webhook",pathSlug:"orders"},
    target:{kind:"create_matter",ownerAgentId:agent.id,promptTemplate:"整理订单",projectId},
    governor:{dedupMode:"on_change_new"},filter,
  }});
  const receipts = rule=>triggerDecisions(store,"local",rule);
  const candidate = (rule,opts={})=>ignoreCandidate(store,rule,opts.records??receipts(rule),
    opts.now??Date.now(),!!opts.en,opts.account??"local",opts.since??0);
  const get = ref=>rpc("trigger_revision",{action:"get",...ref});
  const revise = (ref,patch)=>rpc("trigger_revision",{
    action:"apply",...ref,scope:"rule",revision:get(ref).revision,confirmed:true,...patch,
  });
  function added(rule,object,ignore=true) {
    const taskId = receipts(rule).find(d=>d.object===object && d.taskId)?.taskId;
    assert.ok(taskId);
    db.updateMatterMeta(taskId,{
      status:"completed",matterPhase:"completed",disposition:"needs_action",finishedAt:Date.now(),
    },Date.now());
    const mark = ignored=>{
      revise({taskId},{scope:"object",ignored});
    };
    if (ignore) mark(true);
    return {taskId,mark};
  }
  function scan(rule,name,text="附件") {
    writeFileSync(join(folderPath,name),text);
    return rpc("watcher_scan_now",{watcherId:rule.id}).triggered;
  }
  function file(rule,name,ignore=true) {
    assert.equal(scan(rule,name),1);
    return added(rule,fileObject(name),ignore);
  }
  async function event(rule,id,props,ignore=true) {
    assert.equal((await engine.signalFlows.ingestWebhook(rule.id,{id,...props})).dispatched,1);
    return added(rule,opaque(id),ignore);
  }
  const evidence = ()=>JSON.stringify(store.db.prepare(
    "SELECT * FROM agent_workspace_settings WHERE key LIKE 'local_trigger_ignore_feedback.%' OR key LIKE 'local_trigger_decisions.%'"
  ).all());
  return {store,engine,orgId,rpc,watcher,flow,receipts,candidate,revise,file,scan,event,evidence};
}

test("different manually ignored drafts suggest one filename exclusion, never count automatic skips or duplicate gestures",t=>{
  const {store,watcher,receipts,candidate,file,scan,evidence,revise}=fixture(t);
  const rule = watcher({globPattern:"*海报*,!exclude:*备份*"});
  file(rule,"活动海报.png",false);
  const a = file(rule,"春季海报-草稿.png");
  const b = file(rule,"夏季海报-草稿.png");
  for (let i=0;i<4;i++) {
    assert.equal(scan(rule,"春季海报-草稿.png","改变"+i+"!".repeat(i)),0);
    recordTriggerIgnore(store,"local",rule,a.taskId,fileObject("春季海报-草稿.png"),true);
  }
  assert.equal(candidate(rule),undefined);
  const c = file(rule,"秋季海报-草稿.png");
  const suggestion = candidate(rule);
  assert.equal(suggestion.type,"ignore");
  assert.deepEqual(suggestion.taskIds,[c.taskId,b.taskId,a.taskId]);
  assert.deepEqual(suggestion.patch,{globPattern:"*海报*,!exclude:*备份*,!exclude:*草稿*"});
  assert.match(suggestion.reason,/3.*草稿/);
  assert.doesNotMatch(evidence(),/春季|夏季|秋季|海报|草稿|改变/);
  assert.equal(candidate(rule,{account:"other"}),undefined);
  assert.equal(candidate({...rule,title:"改名"},{records:receipts(rule)}),undefined);
  assert.equal(candidate({...rule,projectId:"other"},{records:receipts(rule)}),undefined);
  assert.equal(candidate({...rule,folderPath:"/another"},{records:receipts(rule)}),undefined);
  assert.equal(candidate(rule,{since:Date.now()+1}),undefined);
  assert.equal(candidate(rule,{now:Date.now()+31*day}),undefined);
  revise({kind:"watcher",id:rule.id},{patch:suggestion.patch});
  assert.equal(scan(rule,"冬季海报-草稿.png"),0);
  assert.equal(scan(rule,"冬季海报-交付.png"),1);
});

test("a kept draft or resumed file vetoes a broad filter, including the extension fallback",t=>{
  const {watcher,candidate,file}=fixture(t);
  const rule = watcher();
  for(let i=0;i<3;i++) file(rule,`A-草稿${i}.png`);
  const item = file(rule,"B-草稿.png",false);
  assert.equal(candidate(rule),undefined);
  item.mark(true);
  assert.equal(candidate(rule).taskIds.length,4);
  item.mark(false);
  assert.equal(candidate(rule),undefined);
});

test("extension exclusion requires multiple configured types and preserves accepted formats",t=>{
  const {watcher,candidate,file}=fixture(t);
  const rule = watcher({extensions:["png","psd","jpg"]});
  file(rule,"成品.png",false);
  for(let i=0;i<3;i++) file(rule,`客户甲-${i}.PSD`);
  assert.deepEqual(candidate(rule,{en:true}).patch,{extensions:[".png",".jpg"]});
  file(rule,"客户乙.psd",false);
  assert.equal(candidate(rule),undefined);
});

test("one watched format, arbitrary client name and literal amount are never inferred as exclusions",t=>{
  const {watcher,candidate,file}=fixture(t);
  const rule = watcher({extensions:["pdf"]});
  for (let i=0;i<3;i++) file(rule,`客户甲-费用800-${i}.pdf`);
  assert.equal(candidate(rule),undefined);
});

test("status exclusion uses verified single-record receipts and preserves unrelated conditions",async t=>{
  const {flow,event,candidate,revise,engine,evidence}=fixture(t);
  const existing={field:"金额",op:"gt",value:5};
  const rule=flow({fieldPredicates:[existing]});
  await event(rule,"positive",{fields:{状态:"待付款",金额:500}},false);
  for (let i=0;i<3;i++) await event(rule,"customer-id-"+i,{fields:{状态:"已取消",金额:8+i}});
  const suggestion=candidate(rule);
  assert.deepEqual(suggestion.patch,{fieldPredicates:[existing,{field:"状态",op:"neq",value:"已取消"}]});
  assert.match(suggestion.reason,/3.*已取消/);
  assert.doesNotMatch(evidence(),/customer-id-|已取消|状态|金额/);
  revise({kind:"signal_flow",id:rule.id},{patch:suggestion.patch});
  const send=状态=>engine.signalFlows.ingestWebhook(rule.id,{id:"new",fields:{状态,金额:700}});
  assert.equal((await send("已取消")).dispatched,0);
  assert.equal((await send("待付款")).dispatched,1);
});

test("restoring or changing an ignored record invalidates the status evidence",async t=>{
  const {flow,event,candidate,engine}=fixture(t);
  const rule=flow();
  const first=await event(rule,"a",{客户状态:"已成交"});
  await event(rule,"b",{客户状态:"已成交"});
  await event(rule,"c",{客户状态:"已成交"});
  assert.ok(candidate(rule));
  first.mark(false);
  assert.equal(candidate(rule),undefined);
  first.mark(true);
  assert.ok(candidate(rule));
  await engine.signalFlows.ingestWebhook(rule.id,{id:"b",客户状态:"跟进中"});
  assert.equal(candidate(rule),undefined);
});

test("no status inference from free text or ambiguous fields, no feedback learned when disabled",async t=>{
  const {store,orgId,flow,event,candidate,evidence}=fixture(t);
  const rule=flow();
  for(let i=0;i<3;i++) await event(rule,"text-"+i,{title:"订单已取消",金额:10+i,备注:"已成交"});
  assert.equal(candidate(rule),undefined);
  for(let i=0;i<3;i++) await event(rule,"both-"+i,{状态:"已完成",客户状态:"已成交"});
  assert.equal(candidate(rule),undefined);
  const {scope}=store.proactive.settings({orgId},"local");
  store.proactive.settings({orgId,scope,mode:"off"},"local");
  const marks=()=>store.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key LIKE 'local_trigger_ignore_feedback.%'").all();
  const before=marks();
  await event(rule,"off",{状态:"已取消"});
  assert.equal(candidate(rule),undefined);
  assert.ok(before.length);
  assert.deepEqual(marks(),before);
  assert.equal(evidence().includes("已取消"),false);
});

test("only local clicks in the source ledger count, and resuming invalidates a pending offer",async t=>{
  const {flow,rpc,event}=fixture(t);
  const rule=flow(), ref={kind:"signal_flow",id:rule.id};
  const change=(key,status)=>rpc("trigger_revision",{action:"entity",sourceId:rule.id,entityKey:key,status});
  const offer=()=>rpc("proactive_help",{action:"trigger_insight",...ref});
  for (const id of ["a","b","c"]) {
    await event(rule,id,{客户状态:"已成交"},false);
    rpc("signal_flow_entity_set_status",{sourceId:rule.id,entityKey:id,status:"ignored"});
  }
  assert.equal(offer(),null);
  for (const id of ["a","b","c"]) {
    change(id,"completed");
    change(id,"ignored");
  }
  const shown=offer();
  assert.equal(shown.type,"ignore");
  assert.equal(shown.evidence.length,3);
  change("a","completed");
  assert.equal(offer(),null);
  assert.throws(()=>rpc("trigger_revision",{...ref,action:"apply",confirmed:true,
    insightTicket:shown.ticket,revision:shown.plan.revision,...shown.plan.intent}),/已变化/);
});

test("never close the remaining effective format or classify an unrelated word as a draft",t=>{
  const {watcher,candidate,file}=fixture(t);
  const rule=watcher({globPattern:"!exclude:*.png"});
  for (let i=0;i<3;i++) file(rule,`合同-${i}.psd`);
  assert.equal(candidate(rule),undefined);
  for (let i=0;i<3;i++) file(rule,`drafting-${i}.psd`);
  assert.equal(candidate(rule),undefined);
});

test("an existing condition on the same field vetoes a contradictory status filter",async t=>{
  const {flow,event,candidate}=fixture(t);
  const rule=flow({fieldPredicates:[{field:"fields.状态",op:"eq",value:"已取消"}]});
  for(let i=0;i<3;i++) await event(rule,"id-"+i,{状态:"已取消"});
  assert.equal(candidate(rule),undefined);
});
