import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { triggerDecisions } from "./trigger-evidence.ts";

function fixture(t,options={}) {
  let serial=0,now=Date.now();
  t.mock.method(Date,"now",()=>++now);
  const dir=mkdtempSync(join(tmpdir(),"kl-gates-"));
  const store=new AgentStore(join(dir,"data")),ws=store.workspace;
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  t.after(async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const orgId=ws.upsertOrganization({name:"分店",activate:true}).id;
  const agent=ws.upsertAgent({orgId,name:"库存伙伴"});
  const channel=ws.ensureAgentDirectChannel(agent,Date.now());
  const tool=ws.upsertTool({slug:"sample-inventory",title:"库存比较",sourceKind:"community_package",
    version:"1.0.0",packageDir:dir,permissions:options.permissions??[]});
  const rpc=(method,args={})=>engine.handle(method,{orgId,...args});
  const rule=rpc("watcher_create",{title:"库存检查",folderPath:dir,promptTemplate:"整理库存变化。",
    toolId:tool.id,extensions:["csv"],targetAgentId:agent.id,channelId:channel.id});
  const watcher=()=>store.background.watcher(rule.id);
  const ref={kind:"watcher",id:rule.id};
  const rev=(action,extra={})=>rpc("trigger_revision",{...ref,action,...extra});
  const offer=(query={})=>rpc("proactive_help",{action:"trigger_insight",...ref,...query});
  const rows=()=>triggerDecisions(store,"local",watcher());
  const settings=(extra={})=>rpc("proactive_settings",{scope:rpc("proactive_settings").scope,...extra});
  const run=async(value="同值",reply="库存正常。",name="本店.csv")=>{
    const file=join(dir,name);
    writeFileSync(file,"库存表"+(++serial));
    engine.executeRegisteredTool=async()=>({output:value});
    const count=store.listAutomationMatters({orgId}).length;
    await engine.handleWatcherNewFile({watcher:watcher(),fileName:name,relativePath:name,filePath:file,signature:"s"+serial,size:20});
    const row=rows()[0];
    if(!row.taskId) {
      assert.equal(store.listAutomationMatters({orgId}).length,count);
      return;
    }
    const task=store.background.task(row.taskId);
    const run=store.begin({requestId:randomUUID(),channelId:channel.id,agentId:agent.id},task.text,task.id);
    store.saveAssistant(run.id,run.assistantId,reply);
    store.finish(run.id,"completed");
    store.updateMatterMeta(task.id,{matterPhase:"completed",disposition:"needs_action",lastDeliveredAt:Date.now()});
    return task.id;
  };
  const apply=o=>rev("apply",{...o.plan.intent,revision:o.plan.revision,insightTicket:o.ticket,confirmed:true});
  return {run,rows,rev,offer,watcher,apply,settings,tool,ws,rpc,ref};
}

test("gate suggestion needs five completed comparable checks, respects changeKey, skips only after a baseline and can restore",async t=>{
  const {run,rows,offer,apply,rev,watcher}=fixture(t);
  const sample=i=>({changeKey:"in-stock",stamp:i,stock:10});
  for(let i=0;i<4;i++) await run(sample(i));
  assert.equal(offer(),null);
  const id=await run(sample(4));
  const item=offer({taskId:id});
  assert.equal(item?.type,"gate");
  assert.equal(item.plan.intent.patch.toolGateMode,"on_change");
  assert.equal(item.evidence.length,5);
  assert.doesNotMatch(JSON.stringify(rows()),/in-stock|库存|同值|本店/);
  const applied=apply(item);
  assert.equal(watcher().toolGateMode,"on_change");
  assert.ok(await run(sample(6)));
  assert.equal(await run(sample(7)),undefined);
  assert.equal(rev("get").checks[0].status,"unchanged");
  assert.ok(await run(sample(8),"库存正常。","另店.csv"));
  assert.ok(await run({changeKey:"low-stock"},"有缺货。"));
  const current=rev("get");
  rev("restore",{revision:current.revision,scope:"rule",confirmed:true,versionId:applied.history[0].id});
  assert.equal(watcher().toolGateMode??"always","always");
  assert.ok(await run(sample(9)));
  assert.equal(offer(),null);
});

test("different conclusions, separate files, tool revisions and missing checks veto the shortcut",async t=>{
  const {run,offer,tool,ws}=fixture(t);
  for(let i=0;i<5;i++) await run("相同",i===2?"发现异常":"库存正常");
  assert.equal(offer(),null);
  for(let i=0;i<5;i++) await run("相同","库存正常","分店"+i+".csv");
  assert.equal(offer(),null);
  for(let i=0;i<5;i++) await run("相同","库存正常","最新.csv");
  assert.equal(offer()?.type,"gate");
  ws.upsertTool({...tool,version:"2.0.0"});
  assert.equal(offer(),null);
});

test("empty checks can skip analysis without suppressing later matches, and silence disables learning",async t=>{
  const {settings,run,rows,offer,apply,rev}=fixture(t);
  settings({mode:"off"});
  for(let i=0;i<5;i++) await run([]);
  assert.equal(offer(),null);
  assert.ok(rows().every(r=>!r.gate && !r.result));
  settings({mode:"smart"});
  for(let i=0;i<5;i++) await run([]);
  const item=offer();
  assert.equal(item.plan.intent.patch.toolGateMode,"on_non_empty");
  apply(item);
  assert.equal(await run([]),undefined);
  assert.equal(rev("get").checks[0].status,"empty");
  assert.ok(await run("有库存"));
  assert.ok(await run("有库存"));
});

test("manual access respects explicit refusal while sharing no unsolicited impressions",async t=>{
  const {offer,run,rpc,settings,rev}=fixture(t);
  for(let i=0;i<5;i++) await run();
  const manual=offer({manual:true});
  assert.equal(manual.type,"gate");
  assert.equal(settings().muted,0);
  assert.ok(rpc("proactive_help",{ticket:manual.ticket,action:"never"}));
  assert.equal(offer(),null);
  assert.equal(offer({manual:true}),null);
  assert.throws(()=>rev("apply",{...manual.plan.intent,revision:manual.plan.revision,
    insightTicket:manual.ticket,confirmed:true}),/变化/);
});
