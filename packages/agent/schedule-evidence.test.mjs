import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { analyzeAutomationOptimizationInsights } from "./automation-insights.ts";
import { evaluateTwoStageGate } from "./automation-pipeline.ts";
import {
  beginScheduleEvidence, finishScheduleEvidence, noteScheduleTool,
  scheduleEvidenceMatches, scheduleInsights, simulateSchedule,
} from "./schedule-evidence.ts";

function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-schedule-samples-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  t.after(async () => { await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ws = store.workspace;
  const orgId = ws.upsertOrganization({name:"北山品牌",activate:true}).id;
  const agent = ws.upsertAgent({orgId,name:"门店经营分析师"});
  const channel = ws.ensureAgentDirectChannel(agent, Date.now());
  if (extra.toolId) ws.upsertTool({id:extra.toolId,slug:"store-test", title:"库存检查", sourceKind:"community_package"});
  const startsAt = Date.now() - 9 * 3600000;
  const rule = store.createSchedule({orgId,channelId:channel.id,targetAgentId:agent.id,requestId:randomUUID(),
    title:"门店库存检查",text:"检查库存并汇报",startsAt,cadence:"hourly",timeZone:"Asia/Shanghai",...extra});
  const current = () => store.background.schedule(rule.id);
  const capture = (body,raw,status = "completed") => {
    const at = current().nextAt;
    assert.ok(store.materializeSchedules(at));
    const task = store.background.scheduleHistory(rule.id,1)[0];
    const s = current();
    beginScheduleEvidence(store,"local",task,s);
    const finish = at + 1001;
    store.background.updateMatterMeta(task.id,{status,matterPhase:status,bossSummary:body,finishedAt:finish,disposition:"needs_action"},finish);
    let output;
    if (raw !== undefined) {
      const toolOutputText = JSON.stringify(raw);
      noteScheduleTool(store,task.id,toolOutputText,raw);
      output = {hash:evaluateTwoStageGate({mode:"always",toolOutputText,rawOutput:raw}).hash,updatedAt:s.updatedAt};
      ws.recordToolRun(extra.toolId,"agent");
    }
    engine.handleAutomationTaskFinished(task.id,status,body,output);
    return task.id;
  };
  const simulate = (patch,account="local",deliveries=engine.deliveries) =>
    simulateSchedule(store,account,deliveries,current(),{...current(),...patch});
  const offers = () => scheduleInsights(store,"local",engine.deliveries).filter(s => s.patch);
  return {store,engine,ws,orgId,agent,rule,capture,simulate,current,offers};
}
const notify = { onlyNotifyOnChange:true };
const gate = { toolGateMode:"on_change" };

test("never infer repeated results from titles, high frequency, status or numbers in errors", t => {
  const {rule,offers,capture,simulate} = fixture(t);
  const history = [1,2,3].map(i => ({title:rule.title,status:"failed",error:"错误 "+i}));
  assert.deepEqual(analyzeAutomationOptimizationInsights({schedules:[rule],historyByScheduleId:{[rule.id]:history}}),[]);
  assert.deepEqual(offers(),[]);
  capture("缺货 20 件");
  capture("缺货 22 件");
  assert.equal(simulate(notify).fewerNotifications,undefined);
  capture("缺货 23 件");
  assert.equal(simulate(notify).fewerNotifications,0);
  assert.deepEqual(offers(),[]);
});

test("record only scoped digests, compare the same real schedule, and preview without changing its running state", t => {
  const {engine,orgId,capture,current,offers,simulate,store,rule} = fixture(t);
  const ids = ["库存充足","库存充足","西湖店 缺货两件","西湖店  缺货两件","西湖店 缺货两件"].map(body => capture(body));
  const snapshot = current();
  const args = {orgId,id:rule.id};
  const {revision} = engine.handle("schedule_revision",{...args,action:"get"});
  const {simulation} = engine.handle("schedule_revision",{...args,action:"preview",revision,patch:notify});
  assert.equal(simulation.sampleCount,5);
  assert.equal(simulation.fewerNotifications,3);
  assert.equal(simulation.fewerAnalyses,undefined);
  assert.deepEqual(simulation.rows.filter(r=>r.effect==="less_notify").map(r=>r.taskId),[ids[1],ids[3],ids[4]]);
  assert.deepEqual(offers().map(s=>s.patch),[notify]);
  assert.deepEqual(snapshot,current());
  assert.equal(store.background.scheduleHistory(rule.id).length,5);
  assert.equal(simulate(notify,"other").sampleCount,0);
  const entries=store.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key LIKE 'local_schedule_samples.%'").all();
  assert.equal(entries.length,1);
  assert.doesNotMatch(JSON.stringify([entries,offers(),simulation]), /西湖店|库存充足|检查库存并汇报|%/);
  assert.equal(scheduleEvidenceMatches(store,"local",current(),ids[0]),true);
  store.updateSchedule(rule.id,{...current(),text:"检查上架信息"});
  assert.equal(scheduleEvidenceMatches(store,"local",current(),ids[0]),false);
  assert.equal(simulate(notify).sampleCount,0);
  assert.deepEqual(offers(),[]);
});

test("a divergent answer on unchanged tool input must be called out, and not suggested", t => {
  const {capture,simulate,offers} = fixture(t,{toolId:"tool:store-test",toolGateMode:"always"});
  capture("缺货 1 件",{changeKey:"a",time:1});
  const second = capture("缺货 2 件",{changeKey:"a",time:2});
  capture("缺货 2 件",{changeKey:"a",time:3});
  const trial = simulate(gate);
  assert.equal(trial.fewerAnalyses,2);
  assert.equal(trial.possibleMisses,2);
  assert.equal(trial.rows.find(r=>r.taskId===second)?.effect,"possible_miss");
  assert.deepEqual(offers(),[]);
  assert.equal(simulate({...gate,text:"只汇报变化"}).fewerAnalyses,undefined);
});

test("gate recommendations use actual tool output, never confuse them with repeated reminders", t => {
  const {capture,simulate,offers} = fixture(t,{toolId:"tool:store-test",toolGateMode:"always",onlyNotifyOnChange:true});
  capture("缺货 1 件",{changeKey:"old",time:1});
  capture("缺货 1 件",{changeKey:"old",time:2});
  capture("缺货 1 件",{changeKey:"old",time:3});
  capture("缺货 2 件",{changeKey:"new",time:4});
  const result = simulate(gate);
  assert.equal(result.fewerAnalyses,2);
  assert.equal(result.possibleMisses,0);
  assert.equal(result.fewerNotifications,undefined);
  assert.deepEqual(offers().map(o=>o.patch),[gate]);
  capture("无货",{items:[]});
  assert.equal(simulate(gate).possibleMisses,1);
  assert.deepEqual(offers(),[]);
});

test("failed runs, manual checks, missing receipts and disabled suggestions cannot inflate counts", t => {
  const {capture,store,simulate,current,offers,orgId} = fixture(t);
  capture("库存充足");
  capture("库存充足");
  capture("异常",undefined,"failed");
  capture("库存充足");
  assert.equal(simulate(notify).sampleCount,1);
  assert.deepEqual(offers(),[]);
  const manual = store.runScheduleNow(current().id);
  beginScheduleEvidence(store,"local",manual,current());
  store.background.updateMatterMeta(manual.id,{status:"completed",matterPhase:"completed",finishedAt:Date.now()},Date.now());
  finishScheduleEvidence(store,"local",manual.id,"completed","库存充足");
  assert.equal(simulate(notify).sampleCount,0);
  const value=()=>store.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key LIKE 'local_schedule_samples.%'").get().value_json;
  const before=value();
  store.proactive.settings({...store.proactive.settings({orgId},"local"),mode:"off"},"local");
  capture("库存充足");
  assert.equal(value(),before);
  assert.deepEqual(offers(),[]);
  assert.equal(simulate(notify).fewerNotifications,undefined);
});

test("incomplete external deliveries and past failures are never counted as redundant notifications", t => {
  const {capture,simulate} = fixture(t,{notifyConnectorBindingId:"unconfigured"});
  capture("库存充足");
  capture("库存充足");
  capture("库存充足");
  assert.equal(simulate(notify).sampleCount,0);
});

test("daily to weekdays marks omitted dates in the schedule timezone, without predicting shifted results", t => {
  const {capture,simulate,current}=fixture(t,{cadence:"daily",startsAt:Date.now()-9*86400000,timeZone:"Pacific/Auckland"});
  for(let i=0;i<7;i++) capture("库存充足");
  const replay=simulate({cadence:"weekdays",startsAt:current().startsAt+3600000});
  assert.equal(replay.possibleMisses,2);
  assert.equal(replay.rows.filter(row=>row.effect==="unknown").length,5);
  assert.equal(replay.fewerNotifications,undefined);
  assert.deepEqual(simulate({startsAt:current().startsAt+3600000}).rows,[]);
});

test("the real schedule pipeline captures in-flight rule identity, survives heartbeat writes and never redelivers on preview", async t => {
  const {engine,store,agent,current,simulate,offers,rule,capture}=fixture(t);
  const platform="ext:keyline-schedule-samples";
  const sent=[];
  engine.connectors.startAllEnabled=async()=>{};
  engine.connectors.registerPlugin({
    platform,label:"Fixture",capabilities:{role:"im_chat",outbound:{canSendProactive:true}},
    async send(ctx,target,message) { sent.push(message); return {externalMessageId:"test-"+sent.length,chunksSent:1}; },
  },{platform,name:"Fixture",shortName:"Test",role:"im_chat",isBuiltin:false,supportsGroups:true,supportsRemoteApproval:false});
  const {binding,endpoint}=store.connectors.upsertPartnerConnector({
    agentId:agent.id,platform,enabled:true,label:"我的提醒",scope:{allowDm:true,dmPolicy:"open"},
    config:{ownerOpenIds:["admin"]},externalAppId:"A",modes:["interactive"],outboundPolicy:"auto_in_allowlist",
  });
  store.updateSchedule(rule.id,{...rule,notifyConnectorBindingId:binding.id});
  const settle = async()=>await new Promise(resolve=>setImmediate(resolve));
  for(let i=0;i<4;i++){
    const taskId=capture("库存充足");
    await settle();
    assert.equal(engine.deliveries.get(taskId).status,"accepted");
    store.connectors.setEndpointEnabled(endpoint.id,true);
  }
  const at=current().nextAt;
  const snapshot=current();
  const en=simulateSchedule(store,"local",engine.deliveries,snapshot,{...snapshot,...notify},"en-US");
  assert.equal(en.fewerNotifications,3);
  assert.doesNotMatch(JSON.stringify(en),/[\p{Script=Han}]/u);
  assert.equal(simulate(notify).fewerNotifications,3);
  assert.deepEqual(offers().map(o=>o.patch),[notify]);
  assert.equal(sent.length,4);
  assert.equal(current().nextAt,at);
  store.connectors.setEndpointEnabled(endpoint.id,false);
  capture("库存充足");
  await settle();
  assert.deepEqual(offers(),[]);
  assert.equal(sent.length,4);
});

test("changing accounts or changing the schedule while a run finishes cannot attribute a result to the new rule", t => {
  const {store,current,rule,capture,offers,simulate}=fixture(t);
  capture("库存充足");
  capture("库存充足");
  const at=current().nextAt;
  store.materializeSchedules(at);
  const task=store.background.scheduleHistory(rule.id,1)[0];
  beginScheduleEvidence(store,"local",task,current());
  store.updateSchedule(rule.id,{...current(),text:"汇报西湖店的库存"});
  store.background.updateMatterMeta(task.id,{status:"completed",matterPhase:"completed",finishedAt:at+1},at+1);
  finishScheduleEvidence(store,"local",task.id,"completed","库存充足");
  assert.equal(scheduleEvidenceMatches(store,"local",current(),task.id),false);
  assert.deepEqual(offers(),[]);
  assert.equal(simulate(notify).sampleCount,0);
  const value=()=>store.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key LIKE 'local_schedule_samples.%'").all();
  const before=value();
  const manual=store.runScheduleNow(rule.id);
  beginScheduleEvidence(store,"local",manual,current());
  store.background.updateMatterMeta(manual.id,{status:"completed",matterPhase:"completed",finishedAt:Date.now()},Date.now());
  finishScheduleEvidence(store,"different",manual.id,"completed","库存充足");
  assert.deepEqual(value(),before);
});

test("background scheduler captures automatic tool-only runs and the actual suggestion previews without rerunning the tool", async t => {
  const {store,engine,current,rule,orgId}=fixture(t,{toolId:"tool:store-test",toolGateMode:"always",text:""});
  let calls=0;
  engine.executeRegisteredTool=async()=>{calls++;return {output:"库存充足"};};
  engine.lastAutoSnapshotCheckAt=Date.now();
  const materialize=store.materializeSchedules.bind(store);
  store.materializeSchedules=()=>materialize(current().nextAt);
  for(let i=0;i<3;i++){
    AgentEngine.prototype.tickBackground.call(engine);
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(calls,3);
  const proposal=engine.handle("schedule_revision",{orgId,action:"insights",ids:[rule.id]});
  assert.equal(proposal.suggestion.existingId,rule.id);
  assert.deepEqual(proposal.schedule.patch,notify);
  const preview=engine.handle("schedule_revision",{orgId,action:"preview",id:rule.id,...proposal.schedule});
  assert.equal(preview.simulation.fewerNotifications,2);
  assert.equal(calls,3);
});

test("schedule suggestions respect dismissal and disablement even after reopening the control center", t => {
  const {engine,orgId,capture,rule,current} = fixture(t);
  for (let i=0;i<3;i++) capture("暂无新反馈");
  const ask = () => engine.handle("schedule_revision",{action:"insights",orgId,ids:[rule.id]});
  assert.equal(engine.handle("schedule_revision",{action:"insights",orgId,ids:[]}),null);
  const offer = ask();
  assert.deepEqual(offer.schedule.patch,notify);
  assert.ok(engine.handle("proactive_help",{orgId,action:"later",ticket:offer.ticket}));
  assert.equal(ask(),null);
  engine.handle("proactive_settings",{...engine.handle("proactive_settings",{}),mode:"off",reset:true});
  assert.equal(ask(),null);
  assert.equal(current().onlyNotifyOnChange,undefined);
});

test("an old schedule run uses current settings and the manual editor cannot overwrite a concurrent update", t => {
  const {engine,orgId,capture,current,rule} = fixture(t);
  const taskId=capture("已核对");
  const editingBase=current();
  const request=()=>engine.handle("schedule_revision",{orgId,action:"direct",taskId,text:"以后只列出异常数据"});
  assert.equal(request().changedSinceRun,false);
  const update=text=>engine.handle("schedule_update",{...editingBase,scheduleId:rule.id,editingBase,text});
  update("核对各站点的反馈");
  assert.throws(()=>update("过期内容"),/其他窗口/);
  assert.equal(request().changedSinceRun,true);
  assert.equal(request().patch.text,"核对各站点的反馈\n只列出异常数据。");
  assert.equal(current().text,"核对各站点的反馈");
  assert.equal(engine.handle("schedule_revision",{orgId,id:rule.id,action:"get"}).history.length,1);
});
