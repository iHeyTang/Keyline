import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { day } from "./proactive-policy.ts";

const instruction = "加上负责人和截止日期";
const original = "提取采购单编号和金额。";

// Real watcher, task, mailbox, account preference and rule-revision paths.
// Only the clock and model replies are deterministic.
function scenario(t, promptTemplate=original) {
  let now=Date.now(), serial=0;
  t.mock.method(Date,"now",()=>++now);
  const advance=ms=>{now+=ms;};
  const dir=mkdtempSync(join(tmpdir(),"kl-trigger-insights-"));
  const folderPath=join(dir,"inbox");
  mkdirSync(folderPath);
  const store=new AgentStore(join(dir,"data"));
  const ws=store.workspace;
  const effects=[];
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  engine.executeRegisteredTool=()=>{effects.push("tool");throw new Error("unexpected tool execution");};
  engine.deliveries.finished=()=>{effects.push("notify");};
  t.after(async()=>{
    await engine.close();store.close();rmSync(dir,{recursive:true,force:true});
    assert.deepEqual(effects,[]);
  });
  const orgId=ws.upsertOrganization({name:"门店经营",activate:true}).id;
  const projectId=ws.upsertProject({orgId,name:"采购"}).id;
  const agent=ws.upsertAgent({orgId,name:"门店分析师"});
  const channel=ws.ensureAgentDirectChannel(agent,Date.now());
  const rpc=(method,args={})=>engine.handle(method,{orgId,...args});
  const rule=rpc("watcher_create",{title:"采购单整理",projectId,folderPath,promptTemplate,
    extensions:["pdf"],targetAgentId:agent.id,channelId:channel.id});
  const ref={kind:"watcher",id:rule.id};
  const tasks=()=>store.listAutomationMatters({orgId,projectId}).map(m=>m.task);
  const scan=()=>rpc("watcher_scan_now",{watcherId:rule.id}).triggered;
  const reply=(task,root,answer)=>{
    const run=store.begin({requestId:randomUUID(),channelId:channel.id,agentId:agent.id},task.text,task.id);
    store.saveAssistant(run.id,run.assistantId,answer);
    store.finish(run.id,"completed");
    store.updateMatterMeta(root,{matterPhase:"completed",disposition:"needs_action",lastDeliveredAt:Date.now()});
  };
  const follow=async(taskId,text)=>{
    await rpc("matter_instruct",{taskId,instruction:text});
    const row=store.db.prepare("SELECT id FROM background_tasks WHERE root_task_id=? AND task_kind='followup' ORDER BY rowid DESC LIMIT 1").get(taskId);
    reply(store.background.task(row.id),taskId,"已补上负责人和截止日期。");
  };
  const run=async(text=instruction)=>{
    const filename="湖滨店-"+(++serial)+".pdf";
    writeFileSync(join(folderPath,filename),"示例");
    assert.equal(scan(),1);
    const task=tasks().find(task=>task.title.endsWith(filename));
    reply(task,task.id,"已整理采购单。");
    if(text) await follow(task.id,text);
    return task.id;
  };
  const settings=()=>rpc("proactive_settings");
  const preferences=patch=>rpc("proactive_settings",{scope:settings().scope,...patch});
  const ledger=()=>ws.getWorkspaceSettingJson(settings().scope)?.recent??[];
  const offer=(taskId,extra)=>rpc("proactive_help",{action:"trigger_insight",...ref,taskId,...extra});
  const react=({ticket},action)=>rpc("proactive_help",{ticket,action});
  const revision=(action,extra)=>rpc("trigger_revision",{action,...ref,...extra});
  const read=()=>revision("get");
  const args=({ticket,plan})=>({insightTicket:ticket,revision:plan.revision,...plan.intent});
  const apply=(item,extra)=>revision("apply",{...args(item),confirmed:true,...extra});
  const pending=taskId=>ws.createApproval({channelId:channel.id,agentId:agent.id,
    actionKind:"schedule_write",title:"待确认",taskId,rootTaskId:taskId});
  const schedule=()=>{
    const current=store.createSchedule({requestId:randomUUID(),orgId,projectId,title:"其他工作",text:"日常检查",
      startsAt:Date.now()+day,timeZone:"Asia/Shanghai",cadence:"daily",targetAgentId:agent.id,channelId:channel.id});
    return store.proactive.scheduleOffer("local",current,"example",{onlyNotifyOnChange:true},"重复提醒",
      randomUUID(),false,[],Date.now());
  };
  return {store,ws,orgId,projectId,advance,run,follow,tasks,scan,settings,preferences,ledger,offer,react,
    revision,read,args,apply,pending,schedule};
}

test("task and automation center share evidence and one impression; a confirmed edit can be restored without replay",async t=>{
  const {run,offer,react,ledger,read,args,apply,revision,scan,tasks,preferences}=scenario(t);
  const a=await run("再把负责人和截止日期补上");
  assert.equal(offer(a),null);
  const b=await run();
  const before=read();
  const item=offer(b);
  assert.equal(item.type,"correction");
  assert.equal(item.mode,"smart");
  assert.deepEqual(item.evidence.map(row=>row.taskId),[b,a]);
  assert.equal(offer(a),null);
  assert.deepEqual(offer().plan,item.plan);
  assert.deepEqual(ledger(),[]);
  assert.ok(react(item,"shown"));
  assert.equal(offer(b),null);
  const center=offer();
  assert.deepEqual(center.evidence,item.evidence);
  assert.ok(react(center,"shown"));
  assert.equal(ledger().length,1);
  assert.equal(react(item,"saved"),null);
  assert.ok(react(item,"tried"));
  const preview=revision("preview",args(item));
  assert.equal(preview.fields.promptTemplate,original+"\n列出负责人和截止日期。");
  assert.throws(()=>apply(item,{confirmed:false}),/确认/);
  assert.deepEqual(read(),before);
  assert.equal(ledger()[0].appliedAt,undefined);
  const changed=apply(item);
  assert.equal(changed.fields.promptTemplate,preview.fields.promptTemplate);
  assert.equal(ledger()[0].action,"saved");
  assert.equal(ledger()[0].appliedRevision,changed.revision);
  assert.doesNotMatch(JSON.stringify(ledger()),/湖滨店|采购单|负责人|截止日期/);
  assert.equal(offer(),null);
  const restored=revision("restore",{scope:"rule",revision:changed.revision,confirmed:true,versionId:changed.history[0].id});
  assert.deepEqual(restored.fields,before.fields);
  assert.ok(ledger()[0].restoredAt >= ledger()[0].appliedAt);
  assert.equal(scan(),0);
  assert.equal(tasks().length,2);
  // Resetting preferences must not erase the rule's own restoration boundary.
  preferences({reset:true});
  assert.equal(offer(),null);
  assert.equal(offer(b),null);
  await run();
  await run();
  assert.equal(offer(),null);
});

test("discard stale evidence even without a rule edit, pending review or a second window can invalidate an open draft",async t=>{
  const {run,follow,offer,react,apply,args,revision,read,pending,ws}=scenario(t);
  const a=await run();
  const b=await run();
  const current=read();
  const first=offer(b);
  await follow(b,"不要加负责人和截止日期了");
  assert.equal(offer(),null);
  assert.throws(()=>apply(first),/已变化/);
  assert.deepEqual(read(),current);
  await run();
  const c=await run();
  const second=offer(c);
  const approval=pending(c);
  assert.equal(offer(),null);
  assert.throws(()=>revision("preview",args(second)),/已变化/);
  assert.throws(()=>apply(second),/已变化/);
  ws.resolveApproval(approval.id,"approved","");
  const again=offer();
  assert.equal(again.evidence.some(row=>row.taskId===a),false);
  assert.ok(react(again,"later"));
  assert.throws(()=>apply(second),/已变化/);
  assert.equal(read().fields.promptTemplate,original);
});

test("off mode cancels open tickets and new evidence starts after opting back in",async t=>{
  const {run,offer,preferences,react,apply,revision}=scenario(t);
  await run();
  const b=await run();
  const previous=offer(b);
  preferences({mode:"off"});
  assert.equal(offer(),null);
  assert.equal(react(previous,"shown"),null);
  assert.throws(()=>apply(previous),/已变化/);
  // Explicit requests still belong to the user even when unsolicited help is off.
  assert.deepEqual(revision("direct",{taskId:b,text:"以后加上负责人"}).intent.patch,
    {promptTemplate:original+"\n加上负责人。"});
  await run();
  await run();
  preferences({mode:"prepare"});
  assert.equal(offer(),null);
  await run();
  assert.equal(offer(),null);
  const last=await run();
  const fresh=offer(last,{locale:"en-US"});
  assert.equal(fresh.mode,"prepare");
  assert.match(fresh.reason,/owners and deadlines/);
  assert.equal(apply(fresh).fields.promptTemplate,original+"\n列出负责人和截止日期。");
});

test("later waits fourteen days, never mutes new evidence too, reset restores only eligible current suggestions",async t=>{
  const {run,offer,react,settings,preferences,advance}=scenario(t);
  await run();
  await run();
  assert.ok(react(offer(),"shown"));
  advance(3*day);
  assert.ok(react(offer(),"later"));
  assert.equal(settings().muted,1);
  advance(13*day);
  assert.equal(settings().muted,1);
  await run();
  assert.equal(offer(),null);
  advance(2*day);
  const latest=await run();
  assert.ok(react(offer(latest),"never"));
  assert.equal(offer(),null);
  advance(16*day);
  const next=await run();
  assert.equal(offer(next),null);
  assert.equal(preferences({reset:true}).muted,0);
  assert.ok(offer(next));
});

test("trigger advice and schedules share the same 30-minute interval and two-per-day budget",async t=>{
  const {run,offer,react,advance,schedule,ledger}=scenario(t);
  await run();
  const latest=await run();
  assert.ok(react(schedule(),"shown"));
  assert.equal(offer(latest),null);
  advance(29*60_000);
  assert.equal(offer(latest),null);
  advance(2*60_000);
  assert.ok(react(offer(latest),"shown"));
  advance(31*60_000);
  assert.equal(schedule(),null);
  assert.equal(ledger().length,2);
  advance(day);
  assert.ok(schedule());
  assert.equal(offer(latest),null);
  assert.ok(offer());
  advance(7*day);
  assert.equal(offer(),null);
});

test("private prompts cannot surface an actionable draft",async t=>{
  const hidden=scenario(t,"密码：示例测试内容。整理采购单。");
  await hidden.run();
  await hidden.run();
  assert.equal(hidden.offer(),null);
});

test("switching workspaces, accounts or archiving a project invalidates the live draft",async t=>{
  const {ws,store,orgId,projectId,run,offer,apply}=scenario(t);
  await run();
  const b=await run();
  const item=offer(b);
  assert.equal(store.proactive.request({orgId,ticket:item.ticket,action:"shown"},"other"),null);
  ws.upsertOrganization({name:"另一空间",activate:true});
  assert.equal(offer(),null);
  assert.throws(()=>apply(item));
  ws.setActiveOrganizationId(orgId);
  ws.setProjectArchived(projectId,true);
  assert.equal(offer(),null);
  assert.throws(()=>apply(item));
});
