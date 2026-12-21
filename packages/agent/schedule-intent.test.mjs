import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { isScheduleSource, scheduleDirect, scheduleSuggestion } from "./schedule-intent.ts";

const change="以后这个改成工作日上午八点半，周末不用发了";
const correction="只列出异常数据";
function useCase(t,settings={}) {
  const dir=mkdtempSync(join(tmpdir(),"keyline-schedule-intent-"));
  const store=new AgentStore(dir), {db,workspace:ws}=store;
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  t.after(async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const orgId=ws.upsertOrganization({name:"示例",activate:true}).id;
  const agent=ws.upsertAgent({orgId,name:"业务伙伴"});
  const finance=ws.upsertAgent({orgId,name:"财务伙伴"});
  const channel=ws.ensureAgentDirectChannel(agent,Date.now());
  const create=(extras={})=>store.createSchedule({
    requestId:randomUUID(),orgId,title:"门店经营分析",text:"分析门店销售情况",
    startsAt:Date.parse("2030-01-01T09:00:00+08:00"),timeZone:"Asia/Shanghai",cadence:"daily",
    targetAgentId:agent.id,channelId:channel.id,...settings,...extras,
  });
  const schedule=create();
  const reply=(text,task,root,answer="已处理。",status="completed",options={})=>{
    const run=store.begin({requestId:randomUUID(),channelId:channel.id,agentId:agent.id,...options},text,task?.id);
    store.saveAssistant(run.id,run.assistantId,answer);
    store.finish(run.id,status);
    if(root)store.updateMatterMeta(root,{matterPhase:"completed",disposition:"needs_action"});
    return run;
  };
  const run=(rule=schedule)=>{
    const task=store.runScheduleNow(rule.id);
    reply(task.text,task,task.id);
    return task.id;
  };
  const follow=async(taskId,instruction,{answer,status,trigger=false,options}={})=>{
    if (trigger) engine.orchestrator.instructMatter(taskId,instruction,[],{
      deferTick:true,deliveryMode:"queue",triggerMeta:{triggerKind:"auto_resume_schedule"},
    });
    else await engine.handle("matter_instruct",{taskId,instruction});
    const task=db.prepare("SELECT id,text FROM background_tasks WHERE root_task_id=? AND task_kind='followup' ORDER BY rowid DESC LIMIT 1").get(taskId);
    reply(task.text,task,taskId,answer,status,options);
    return task.id;
  };
  const chat=(text,options={})=>({runId:reply(text,undefined,undefined,"已完成。","completed",options).id});
  const offer=(source,now=Date.now())=>scheduleSuggestion(store,orgId,typeof source==="string"?{taskId:source}:source,now,db);
  const direct=(id,text)=>scheduleDirect(store,orgId,id,text)?.patch;
  return {store, db, ws, engine, orgId, finance, create, schedule, run, follow, chat, offer, direct};
}

test("plain management commands address the schedule that actually ran, respecting its time zone",t=>{
  const {finance,schedule,run,direct,store}=useCase(t);
  const root=run();
  for (const [text,patch] of [
    [change,{cadence:"weekdays",time:"08:30"}],
    ["周末不用发了",{cadence:"weekdays"}],
    ["以后周一至周五早八点发",{cadence:"weekdays",time:"08:00"}],
    ["没变化就别提醒我",{onlyNotifyOnChange:true}],
    ["以后每周一上午九点半执行",{cadence:"weekly",weekday:1,time:"09:30"}],
    ["每天提前半小时",{shiftMinutes:-30}],
    ["每天提前30分钟",{shiftMinutes:-30}],
    ["每天提前半个小时发",{shiftMinutes:-30}],
    ["改到工作日早上 8 点 30 分",{cadence:"weekdays",time:"08:30"}],
    ["change to weekdays at 8:30",{cadence:"weekdays",time:"08:30"}],
    ["以后每周五汇总一次",{cadence:"weekly",weekday:5}],
    ["改成每周一下午三点半执行",{cadence:"weekly",weekday:1,time:"15:30"}],
    ["改成每周一17:30执行",{cadence:"weekly",weekday:1,time:"17:30"}],
    ["调整为每小时检查一次",{cadence:"hourly"}],
    ["以后这个报告改成交给财务伙伴处理",{targetAgentId:finance.id}],
    ["以后只列异常数据",{text:schedule.text+"\n只列出异常数据。"}],
    ["以后附上负责人和截止时间",{text:schedule.text+"\n附上负责人和截止时间。"}],
    ["以后没变化就不用提醒我",{onlyNotifyOnChange:true}],
    ["先暂停这个任务",{enabled:false}],
    ["暂停「门店经营分析」",{enabled:false}],
    ["pause this schedule",{enabled:false}],
    ["以后每天10:00，有变化再通知我",{time:"10:00",onlyNotifyOnChange:true}],
  ]) assert.deepEqual(direct(root,text),patch,text);
  assert.deepEqual(store.background.schedule(schedule.id),schedule);
});

test("notification, external routing and local analysis are independent changes",t=>{
  const {run,direct}=useCase(t,{toolId:"check",notifyConnectorBindingId:"binding",notifyExternalChatId:"chat"});
  const root=run();
  assert.deepEqual(direct(root,"以后只发给我"),{disableExternal:true});
  assert.deepEqual(direct(root,"以后有变化才提醒我"),{onlyNotifyOnChange:true});
  assert.deepEqual(direct(root,"以后没有变化就不要让 AI 分析"),{toolGateMode:"on_change"});
  assert.deepEqual(direct(root,"以后没变化就不调用伙伴"),{toolGateMode:"on_change"});
  assert.equal(direct(root,"以后只在异常时提醒我"),undefined);
});

test("unsupported, mixed, temporary and ambiguous requests fall back to a normal message",t=>{
  const {run,direct,ws,orgId}=useCase(t);
  const root=run();
  ws.upsertAgent({orgId,name:"财务伙伴"});
  for (const text of [
    "只列异常数据","改成只列异常数据","本次改成工作日","以后不要改成每天九点","以后临时改成八点","以后周一和周三发",
    "以后改为周末", "以后改成八点或九点","改成每周五8点、19点","以后每天 25:10","改为每天 15:10 pm","改为每天 09:00",
    "改成每个月1日","改成工作日，同时帮我分析昨天的销量", "帮我处理一下，再改为每小时检查",
    "以后没有变化就不调用伙伴","以后有异常才提醒我","以后只发给老板","暂时暂停该任务",
    "以后交给财务伙伴处理","改成由张三执行","帮我把周报里的「以后每天八点」换掉","改成每天八点行吗？",
    "别暂停这个任务","暂停另一个任务","帮我总结今天的任务","以后提前一天","以后改到下周一","明天八点半",
  ]) assert.equal(direct(root,text),undefined,text);
});

test("a completed followup points to the human mailbox entry; latest turn and actual task control eligibility",async t=>{
  const {store,db,orgId,schedule,run,follow,offer,direct}=useCase(t);
  const taskId=run();
  assert.equal(isScheduleSource(db,orgId,{taskId}),true);
  assert.equal(offer(taskId),undefined);
  const correctionId=await follow(taskId,change);
  const result=offer(taskId);
  assert.deepEqual(result?.patch,{cadence:"weekdays",time:"08:30"});
  assert.equal(result.id,schedule.id);
  assert.equal(result.rootTaskId,taskId);
  assert.equal(result.eventId,correctionId);
  assert.equal(result.explicit,true);
  assert.deepEqual(result.evidence,[correctionId]);
  assert.equal(offer(taskId,Date.now()+2*86400000),undefined);
  assert.equal(offer(correctionId),undefined);
  await follow(taskId,"这个规则是什么时候设定的？");
  assert.equal(offer(taskId),undefined);
  await follow(taskId,change,{trigger:true});
  assert.equal(offer(taskId),undefined);
  await follow(taskId,change,{answer:"操作失败，请再试。"});
  assert.equal(offer(taskId),undefined);
  await follow(taskId,change,{status:"failed"});
  assert.equal(offer(taskId),undefined);
  store.updateMatterMeta(taskId,{matterPhase:"needs_boss"});
  assert.equal(direct(taskId,change),undefined);
});

test("one-off corrections need successful evidence from distinct runs of the same schedule", async t=>{
  const {run,follow,offer,create}=useCase(t);
  const one=run();
  await follow(one,correction);
  await follow(one,correction);
  assert.equal(offer(one),undefined);
  const other=run(create({title:"门店备份",text:"备份门店记录",startPaused:true}));
  await follow(other,correction);
  assert.equal(offer(other),undefined);
  const two=run();
  await follow(two,"仅显示异常项");
  const value=offer(two);
  assert.equal(value?.explicit,false);
  assert.equal(value?.evidence.length,2);
  assert.match(value.patch.text,/只列出异常数据/);
});

test("a configuration change, another workspace or deletion invalidates the edit", async t=>{
  const {ws,store,db,run,follow,offer,direct,schedule}=useCase(t);
  const taskId=run();
  await follow(taskId,change);
  assert.ok(offer(taskId));
  db.prepare("UPDATE task_schedules SET updated_at=? WHERE id=?").run(Date.now()+1000,schedule.id);
  assert.equal(offer(taskId),undefined);
  const previous=schedule.orgId;
  ws.upsertOrganization({name:"其他空间",activate:true});
  assert.equal(direct(taskId,change),undefined);
  ws.upsertOrganization({id:previous,name:"示例",activate:true});
  store.deleteSchedule(schedule.id);
  assert.equal(direct(taskId,change),undefined);
});

test("a local chat needs a unique named schedule in scope and a specific adjustment",t=>{
  const {chat,offer,schedule,db,orgId,create}=useCase(t);
  const source=chat("把定时任务「门店经营分析」改成工作日 8:30");
  assert.equal(isScheduleSource(db,orgId,source),true);
  assert.equal(offer(source)?.id,schedule.id);
  assert.deepEqual(offer(source)?.patch,{cadence:"weekdays",time:"08:30"});
  const phrase="以后门店经营分析改为每周五上午九点";
  assert.deepEqual(offer(chat(phrase))?.patch,{cadence:"weekly",weekday:5});
  assert.equal(offer(chat("以后调整为每周五汇总一次")),undefined);
  assert.equal(offer(chat(phrase,{requestId:"schedule:"+randomUUID()})),undefined);
  assert.equal(offer(chat(phrase,{externalOrigin:{connector:"test"}})),undefined);
  create({startPaused:true});
  assert.equal(offer(chat(phrase)),undefined);
});

test("pending approvals, automatic followups and outside messages are never human correction evidence",async t=>{
  const {ws,db,run,follow,offer,direct,schedule}=useCase(t);
  const root=run();
  await follow(root,change,{options:{externalOrigin:{connector:"external"}}});
  assert.equal(offer(root),undefined);
  await follow(root,change);
  assert.ok(offer(root));
  const pending=ws.createApproval({channelId:schedule.channelId,agentId:schedule.targetAgentId,
    actionKind:"schedule_write",title:"等待确认",taskId:root,rootTaskId:root});
  assert.equal(offer(root),undefined);
  assert.equal(direct(root,change),undefined);
  ws.resolveApproval(pending.id,"approved","");
  assert.ok(offer(root));
  db.prepare("UPDATE agent_mailbox SET metadata_json='broken' WHERE root_task_id=?").run(root);
  assert.equal(offer(root),undefined);
});

test("the engine previews an explicit message without creating a follow-up or running a second task",async t=>{
  const {engine,db,run,orgId,schedule,store,follow}=useCase(t);
  const taskId=run();
  const args={orgId,taskId,action:"direct"};
  assert.equal(await engine.handle("schedule_revision",{...args,text:"本次改到八点半"}),null);
  const preview=await engine.handle("schedule_revision",{...args,text:change});
  assert.equal(preview.id,schedule.id);
  assert.deepEqual(preview.patch,{time:"08:30",cadence:"weekdays"});
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM background_tasks WHERE root_task_id=?").get(taskId).n,1);
  assert.deepEqual(store.background.schedule(schedule.id),schedule);
  await follow(taskId,change);
  const actual=await engine.handle("proactive_help",{orgId,taskId});
  assert.deepEqual(actual.schedule.patch,preview.patch);
  assert.equal(actual.suggestion.existingId,schedule.id);
  assert.equal(actual.suggestion.intent,"revise");
  assert.equal(actual.suggestion.kind,"schedule");
  assert.ok(!JSON.stringify(actual).includes(taskId));
});

test("equivalent field requests can repeat across runs without retaining the material",async t=>{
  const {run,follow,offer}=useCase(t);
  const first=run();
  await follow(first,"再补上负责人和截止时间");
  const second=run();
  await follow(second,"注明负责人和截止日期");
  assert.equal(offer(second)?.evidence.length,2);
  const other=run();
  await follow(other,"加上来源");
  assert.equal(offer(other),undefined);
});

test("a moved task or archived channel cannot provide supporting evidence",async t=>{
  const {ws,orgId,run,follow,offer,direct,db}=useCase(t);
  const first=run();
  await follow(first,correction);
  const project=ws.upsertProject({orgId,name:"乙"});
  db.prepare("UPDATE background_tasks SET project_id=? WHERE root_task_id=?").run(project.id,first);
  assert.equal(direct(first,change),undefined);
  const second=run();
  await follow(second,correction);
  assert.equal(offer(second),undefined);
  db.prepare("UPDATE channels SET archived=1 WHERE id=(SELECT channel_id FROM background_tasks WHERE id=?)").run(second);
  assert.equal(direct(second,change),undefined);
});

test("informal changes require an unambiguous clock, recipient or notification preference",t=>{
  const {schedule,store,orgId,ws,finance,run,direct}=useCase(t,{cadence:"weekdays"});
  const root=run();
  for (const [text,patch] of [
    ["后面让财务伙伴来处理吧",{targetAgentId:finance.id}],
    ["之后交给 @财务伙伴 跟进就好",{targetAgentId:finance.id}],
    ["后面提前十五分钟就好",{shiftMinutes:-15}],
    ["以后推迟二十五分钟发给我就可以了",{shiftMinutes:25}],
    ["提醒时间太早了，改成上午十点吧",{time:"10:00"}],
    ["以后没变化就别再来打扰我了",{onlyNotifyOnChange:true}],
    ["之后工作日早八点发给我就行",{time:"08:00"}],
    ["后面只列异常数据就好",{text:schedule.text+"\n只列出异常数据。"}],
  ]) assert.deepEqual(direct(root,text),patch,text);
  ws.upsertAgent({orgId,name:"财务伙伴来处理"});
  for (const text of [
    "以后让财务伙伴来处理吧","以后让财务伙伴来处理吧，然后发给客户","这次提前十五分钟就好","之后提前三五分钟",
    "后面提前十五分钟就好，再分析一下销量","假设以后提前十五分钟","每天八九点","以后每天早上18点",
    "以后每天 1 2 点","提醒时间太早了，改成上午八点","提醒时间太晚了，改成上午十点",
    "提醒时间太早了，改成上午十点，顺便发给老板","暂停","先暂停一下","以后五分钟合并一次",
  ]) assert.equal(direct(root,text),undefined,text);
  assert.deepEqual(store.background.schedule(schedule.id),schedule);
});
