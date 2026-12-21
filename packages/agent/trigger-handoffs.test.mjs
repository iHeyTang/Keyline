import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { triggerDecisions } from "./trigger-evidence.ts";
import { handoffCandidate } from "./trigger-handoffs.ts";

function fixture(t, options={}) {
  let now=Date.now(), serial=0;
  t.mock.method(Date,"now",()=>++now);
  const dir=mkdtempSync(join(tmpdir(),"kl-handoff-"));
  const folderPath=join(dir,"contracts");
  mkdirSync(folderPath);
  const store=new AgentStore(join(dir,"workspace")), ws=store.workspace;
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  t.after(async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const orgId=ws.upsertOrganization({name:"门店",activate:true}).id;
  const projectId=ws.upsertProject({orgId,name:"采购"}).id;
  const owner=ws.upsertAgent({orgId,name:"采购助理"});
  const selected=ws.upsertAgent({orgId,name:"合同伙伴",...options});
  const channel=ws.ensureAgentDirectChannel(owner,Date.now());
  const rpc=(method,args={})=>engine.handle(method,{orgId,...args});
  const rule=rpc("watcher_create",{title:"合同整理",projectId,folderPath,promptTemplate:"提取合同编号与风险提示。",
    extensions:["pdf"],targetAgentId:owner.id,channelId:channel.id});
  const ref={kind:"watcher",id:rule.id};
  function finish(task,answer="已整理本次付款节点和风险清单。",agentId=task.assigneeAgentId) {
    const run=store.begin({requestId:randomUUID(),channelId:channel.id,agentId},task.text,task.id);
    store.saveAssistant(run.id,run.assistantId,answer);
    store.finish(run.id,"completed");
    store.updateMatterMeta(task.rootTaskId,{matterPhase:"completed",disposition:"needs_action",lastDeliveredAt:Date.now()});
    return store.background.task(task.id);
  }
  function file(name="供应商"+(++serial)+".pdf") {
    writeFileSync(join(folderPath,name),"文件正文 "+serial+".".repeat(++serial));
    assert.equal(rpc("watcher_scan_now",{watcherId:rule.id}).triggered,1);
    const latest=store.background.task(triggerDecisions(store,"local",rule)[0].taskId);
    return finish(latest);
  }
  const transfer=(task,extra={})=>{
    const {followupTaskId}=rpc("trigger_revision",{action:"handoff",orgId,taskId:task.id,runId:task.runId,
      lastDeliveredAt:task.lastDeliveredAt,targetAgentId:selected.id,confirmed:true,...extra});
    return store.background.task(followupTaskId);
  };
  const offer=(taskId,source=ref)=>rpc("proactive_help",{action:"trigger_insight",...source,taskId});
  const apply=item=>rpc("trigger_revision",{...ref,action:"apply",...item.plan.intent,
    insightTicket:item.ticket,revision:item.plan.revision,confirmed:true});
  const candidate=(source=rule)=>handoffCandidate(store,source,triggerDecisions(store,"local",source),Date.now(),
    false,"local",0,store.db);
  return {orgId,projectId,rule,ref,store,ws,engine,rpc,owner,selected,transfer,finish,file,offer,apply,candidate};
}

test("three distinct explicit takeovers keep original attribution and only change future defaults after confirmation",t=>{
  const {rule,ref,store,rpc,owner,selected,transfer,finish,file,offer,apply,candidate}=fixture(t);
  const roots=[];
  for(let i=0;i<3;i++){
    const task=file();
    const next=transfer(task);
    roots.unshift(task.id);
    assert.equal(next.rootTaskId,task.id);
    assert.equal(next.executionSafetyMode,"readonly");
    assert.equal(next.assigneeAgentId,selected.id);
    assert.deepEqual(next.attachmentIds,task.attachmentIds);
    assert.ok(next.text.includes(task.text));
    assert.equal(offer(task.id),null);
    assert.throws(()=>transfer(task),/任务状态/);
    finish(next);
    assert.throws(()=>transfer(store.background.task(task.id)),/已接手过/);
    if(i<2) assert.equal(offer(),null);
  }
  assert.equal(store.background.watcher(rule.id).targetAgentId,owner.id);
  assert.equal(offer(roots[1]),null);
  assert.equal(candidate()?.type,"handoff");
  const item=offer(roots[0]);
  assert.equal(item.type,"handoff");
  assert.deepEqual(item.plan.intent.patch,{targetAgentId:selected.id});
  assert.deepEqual(item.evidence.map(row=>row.taskId),roots);
  assert.throws(()=>rpc("trigger_revision",{...ref,action:"apply",scope:"rule",confirmed:true,
    insightTicket:item.ticket,revision:item.plan.revision,patch:{targetAgentId:owner.id}}),/其他伙伴/);
  assert.throws(()=>rpc("trigger_revision",{...ref,action:"apply",scope:"rule",confirmed:true,
    insightTicket:item.ticket,revision:item.plan.revision,patch:{targetAgentId:selected.id,recursive:true}}),/已变化/);
  const saved=apply(item);
  assert.equal(saved.fields.targetAgentId,selected.id);
  for(const id of roots) assert.equal(store.background.task(id).ownerAgentId,owner.id);
  assert.equal(file().ownerAgentId,selected.id);
  const restored=rpc("trigger_revision",{action:"restore",...ref,scope:"rule",revision:saved.revision,
    versionId:saved.history[0].id,confirmed:true});
  assert.equal(restored.fields.targetAgentId,owner.id);
  assert.equal(offer(),null);
});

test("ordinary mentions, explicit follow-up assignees and review are not takeovers",async t=>{
  const {store,rpc,selected,transfer,finish,file,offer,candidate}=fixture(t);
  for (const instruction of ["@合同伙伴 帮我查看付款节点","帮我补充一下风险","/review @合同伙伴 核对付款节点"]) {
    const task=file();
    await rpc("matter_instruct",{taskId:task.id,instruction,assigneeAgentId:selected.id});
    const follow=store.background.listFollowupsForMatter(task.id).at(-1);
    if (follow) finish(follow);
  }
  assert.equal(candidate(),undefined);
  assert.equal(offer(),null);
  for(let i=0;i<2;i++) finish(transfer(file()));
  assert.equal(offer(),null);
});

test("mixed recipients, temporary exceptions, failures, wrong signatures and repeated paths never make three deliveries",t=>{
  const {orgId,ws,owner,transfer,finish,file,candidate}=fixture(t);
  const other=ws.upsertAgent({orgId,name:"第三位伙伴"});
  for (const extra of [{temporary:true},{targetAgentId:other.id},{failure:true},{misattributed:true}]) {
    finish(transfer(file()));
    finish(transfer(file()));
    finish(transfer(file(),extra),extra.failure?"抱歉，无法完成此项工作。":undefined,extra.misattributed?owner.id:undefined);
    assert.equal(candidate(),undefined);
  }
  for(let i=0;i<3;i++) finish(transfer(file("同一份合同.pdf")));
  assert.equal(candidate(),undefined);
});

test("mixed routes and incompatible permissions never suggest changing an entire rule",t=>{
  const {store,orgId,ws,transfer,finish,file,candidate}=fixture(t);
  const other=ws.upsertAgent({orgId,name:"外部顾问",executionSafetyMode:"auto_approve"});
  for(let i=0;i<3;i++) {
    const task=file();
    finish(transfer(task,{targetAgentId:other.id}));
    finish(transfer(store.background.task(task.id)));
  }
  assert.equal(candidate(),undefined);
  for(let i=0;i<3;i++) finish(transfer(file(),{targetAgentId:other.id}));
  assert.equal(candidate(),undefined);
});

test("off mode, stale deliveries and foreign targets cannot create actionable suggestions",t=>{
  const {ws,orgId,rpc,selected,owner,transfer,finish,file,offer,candidate}=fixture(t);
  const otherOrg=ws.upsertOrganization({name:"另一个组织"}).id;
  const foreign=ws.upsertAgent({orgId:otherOrg,name:"其他伙伴"});
  ws.setActiveOrganizationId(orgId);
  const task=file();
  for(const extra of [{confirmed:false},{targetAgentId:owner.id},{targetAgentId:foreign.id},{runId:"stale"},{orgId:otherOrg}])
    assert.throws(()=>transfer(task,extra));
  const {scope}=rpc("proactive_settings");
  rpc("proactive_settings",{scope,mode:"off"});
  finish(transfer(task));
  rpc("proactive_settings",{scope,mode:"smart"});
  for(let i=0;i<2;i++) finish(transfer(file()));
  assert.equal(candidate(),undefined);
  assert.equal(offer(),null);
  ws.setAgentArchived(selected.id,true);
  assert.throws(()=>transfer(file()));
});

test("changing permissions or the last user instruction invalidates an outstanding proposal",async t=>{
  const {ws,orgId,rpc,selected,transfer,finish,file,offer,apply}=fixture(t);
  let latest;
  for(let i=0;i<3;i++) finish(transfer(latest=file()));
  const first=offer();
  assert.ok(first);
  await rpc("matter_instruct",{taskId:latest.id,instruction:"本次还是按原来的处理。"});
  assert.throws(()=>apply(first),/已变化/);
  for(let i=0;i<3;i++) finish(transfer(file()));
  const next=offer();
  assert.ok(next);
  ws.upsertAgent({orgId,id:selected.id,name:selected.name,executionSafetyMode:"full_auto"});
  assert.equal(offer(),null);
  assert.throws(()=>apply(next),/已变化/);
});

test("stable ordinary read-only events support takeovers but ignoring one record invalidates them",async t=>{
  const {owner,projectId,rpc,engine,transfer,finish,store,candidate,offer}=fixture(t);
  const flow=rpc("signal_flow_upsert",{flow:{title:"合同登记",projectId,source:{kind:"webhook",pathSlug:"contracts"},
    target:{kind:"create_matter",projectId,ownerAgentId:owner.id,promptTemplate:"提取合同编号与风险提示。",autonomyLevel:"L1_readonly"},
    governor:{dedupMode:"on_change_new"},effectPolicy:{defaultWriteMode:"stage_for_review"}}});
  for (const id of ["A","B","C"]) {
    assert.equal((await engine.signalFlows.ingestWebhook(flow.id,{id,title:"合同 "+id})).dispatched,1);
    const entity=store.signalFlows.getEntityState(flow.id,id);
    const task=finish(store.background.task(entity.linkedTargetId));
    finish(transfer(task));
  }
  assert.equal(candidate(flow)?.type,"handoff");
  assert.equal(offer(undefined,{kind:"signal_flow",id:flow.id})?.type,"handoff");
  rpc("signal_flow_entity_set_status",{sourceId:flow.id,entityKey:"A",status:"ignored"});
  assert.equal(candidate(flow),undefined);
});
