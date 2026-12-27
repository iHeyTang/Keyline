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

function fixture(t) {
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
  const channel=ws.ensureAgentDirectChannel(owner,Date.now());
  const rpc=(method,args={})=>engine.handle(method,{orgId,...args});
  const rule=rpc("watcher_create",{title:"合同整理",projectId,folderPath,promptTemplate:"提取合同编号与风险提示。",
    extensions:["pdf"],channelId:channel.id});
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
      lastDeliveredAt:task.lastDeliveredAt,targetAgentId:owner.id,confirmed:true,...extra});
    return store.background.task(followupTaskId);
  };
  const offer=(taskId,source=ref)=>rpc("proactive_help",{action:"trigger_insight",...source,taskId});
  const candidate=(source=rule)=>handoffCandidate(store,source,triggerDecisions(store,"local",source),Date.now(),
    false,"local",0,store.db);
  return {orgId,projectId,rule,ref,store,ws,engine,rpc,owner,transfer,finish,file,offer,candidate};
}

test("single-partner workspaces disallow creating a second active partner or self-handoff takeovers",t=>{
  const {orgId,ws,owner,transfer,file,offer,candidate}=fixture(t);
  assert.throws(()=>ws.upsertAgent({orgId,name:"合同伙伴"}),/唯一一位总伙伴/);
  for(let i=0;i<3;i++){
    const task=file();
    assert.throws(()=>transfer(task),/其他可用的伙伴/);
  }
  assert.equal(candidate(),undefined);
  assert.equal(offer(),null);
});

test("ordinary follow-ups and reviews on the single partner never create takeover candidates",async t=>{
  const {store,rpc,owner,file,finish,offer,candidate}=fixture(t);
  for (const instruction of ["帮我查看付款节点","帮我补充一下风险","/review 核对付款节点"]) {
    const task=file();
    await rpc("matter_instruct",{taskId:task.id,instruction,assigneeAgentId:owner.id});
    const follow=store.background.listFollowupsForMatter(task.id).at(-1);
    if (follow) finish(follow);
  }
  assert.equal(candidate(),undefined);
  assert.equal(offer(),null);
});

test("off mode, stale deliveries, unconfirmed requests and foreign targets are rejected",t=>{
  const {ws,orgId,rpc,owner,transfer,file,offer,candidate}=fixture(t);
  const otherOrg=ws.upsertOrganization({name:"另一个组织"}).id;
  const foreign=ws.upsertAgent({orgId:otherOrg,name:"其他伙伴"});
  ws.setActiveOrganizationId(orgId);
  const task=file();
  for(const extra of [{confirmed:false},{targetAgentId:owner.id},{targetAgentId:foreign.id},{runId:"stale"},{orgId:otherOrg}])
    assert.throws(()=>transfer(task,extra));
  const {scope}=rpc("proactive_settings");
  rpc("proactive_settings",{scope,mode:"off"});
  assert.equal(candidate(),undefined);
  assert.equal(offer(),null);
});

test("webhook events on a single partner stay clean and support per-entity ignoring without takeover offers",async t=>{
  const {owner,projectId,rpc,engine,finish,store,candidate,offer}=fixture(t);
  const flow=rpc("signal_flow_upsert",{flow:{title:"合同登记",projectId,source:{kind:"webhook",pathSlug:"contracts"},
    target:{kind:"create_matter",projectId,ownerAgentId:owner.id,promptTemplate:"提取合同编号与风险提示。",autonomyLevel:"L1_readonly"},
    governor:{dedupMode:"on_change_new"},effectPolicy:{defaultWriteMode:"stage_for_review"}}});
  for (const id of ["A","B","C"]) {
    assert.equal((await engine.signalFlows.ingestWebhook(flow.id,{id,title:"合同 "+id})).dispatched,1);
    const entity=store.signalFlows.getEntityState(flow.id,id);
    finish(store.background.task(entity.linkedTargetId));
  }
  assert.equal(candidate(flow),undefined);
  assert.equal(offer(undefined,{kind:"signal_flow",id:flow.id}),null);
  rpc("signal_flow_entity_set_status",{sourceId:flow.id,entityKey:"A",status:"ignored"});
  assert.equal(candidate(flow),undefined);
});
