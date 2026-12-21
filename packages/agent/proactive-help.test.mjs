import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { day, mayOffer, recordReaction, readPreferences } from "./proactive-policy.ts";

const price = "售价199，采购成本120，运费10，平台扣点5%，净利润是多少";
const lower = "那售价变成179呢？";
const duty = "我负责公司的合同管理，每周都有十几份供应商合同要检查。先帮我看看这份合同";
const answer = "完成了检查，条款中有三项风险。";
const inventory = "看看今天有没有库存不足的商品";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-suggest-"));
  const store = new AgentStore(dir);
  const { workspace, db, proactive } = store;
  const orgId = workspace.upsertOrganization({name:"测试空间",activate:true}).id;
  const agent = workspace.upsertAgent({orgId, name:"通用伙伴"});
  const channel = workspace.ensureAgentDirectChannel(agent, Date.now());
  const turn = (text, reply=answer, status="completed", requestId=randomUUID()) => {
    const run = store.begin({requestId, agentId:agent.id, channelId:channel.id, attachments:[]}, text);
    store.saveAssistant(run.id,run.assistantId,reply);
    if (status !== "running") store.finish(run.id,status);
    return {orgId,runId:run.id};
  };
  const task = (question,projectId,at) => {
    const saved = store.workHistory.save({orgId, agentId:agent.id, summary:answer, title:"测试任务", projectId,
      requestId:randomUUID(),question,materials:[]});
    if (at) {
      db.prepare("UPDATE background_tasks SET created_at=?,updated_at=? WHERE id=?").run(at,at,saved.id);
      db.prepare("UPDATE work_history_snapshots SET saved_at=? WHERE task_id=?").run(at,saved.id);
    }
    return {orgId,taskId:saved.id};
  };
  t.after(()=>{ store.close(); rmSync(dir,{recursive:true,force:true}); });
  return {store, dir, orgId, agent, channel, turn, task, db, request:(args,now)=>proactive.request(args,"one",now)};
}

test("Only a completed, local and current turn can offer help via the engine", async t=>{
  const {store, turn, request, orgId}=fixture(t);
  const engine=new AgentEngine(store, async()=>({}),()=>{});
  try {
    assert.equal(request(turn(price)),null);
    const source=turn(lower);
    const result=await engine.handle("proactive_help", source);
    assert.equal(result?.suggestion.kind,"calculator");
    assert.equal(result.suggestion.variables.price,179);
    assert.ok(!JSON.stringify(result).includes(source.runId));
    assert.equal(request({...source,orgId:"another"}),null);
    assert.equal(request(source, Date.now()+2*day),null);
    assert.equal(request(turn(duty,answer,"failed")),null);
    assert.equal(request(turn(duty,"请先授权才能处理")),null);
    assert.equal(request(turn(duty,answer,"completed","schedule:"+randomUUID())),null);
    assert.equal(request(turn(duty,answer+'\n```keyline-card\n{"type":"playbook"}\n```')),null);
    assert.equal(request(turn(duty+"，密码是123456")),null);
    assert.equal(request(turn(duty,answer,"running")),null);
    assert.equal(store.proactive.settings({},"one").orgId,orgId);
  } finally { await engine.close(); }
});

test("Dismissing and muting respect workspace, identity and a database restart", t=>{
  const {store,dir,turn,request,orgId}=fixture(t);
  const source=turn(duty);
  const first=request(source);
  assert.equal(first?.suggestion.kind,"partner");
  const feedback={ticket:first.ticket,orgId,action:"shown"};
  assert.equal(store.proactive.request(feedback,"someone else"),null);
  assert.ok(request(feedback));
  assert.ok(request(feedback));
  assert.equal(request(turn(duty)),null);
  assert.ok(request({...feedback,action:"never"}));
  assert.equal(request(source),null);
  const second=new AgentStore(dir);
  try {
    assert.equal(second.proactive.request(source,"one"),null);
    assert.ok(second.proactive.request(source,"other"));
    const prefs=second.proactive.settings({},"one");
    assert.equal(prefs.muted,1);
    assert.throws(()=>second.proactive.settings({...prefs,scope:"old"},"one"));
    second.proactive.settings({...prefs,reset:true,mode:"off"},"one");
    assert.equal(second.proactive.request(source,"one"),null);
    second.proactive.settings({...prefs,mode:"prepare"},"one");
    assert.equal(second.proactive.request(source,"one").mode,"prepare");
  } finally { second.close(); }
});

test("Saved task evidence respects project boundaries and dates", t=>{
  const {store,orgId,request,task}=fixture(t);
  const project=store.workspace.upsertProject({orgId,name:"一组"}).id;
  const now=Date.now();
  task(inventory,project,now-2*day);
  task(inventory,undefined,now-day);
  assert.equal(request(task(inventory,project,now)),null);
  task(inventory,project,now-day);
  const last=task(inventory,project,now);
  const offer=request(last);
  assert.equal(offer?.suggestion.kind,"schedule");
  assert.equal(offer.projectId,project);
  assert.equal(offer.suggestion.evidence.length,3);
  assert.ok(request({orgId,ticket:offer.ticket,action:"later"}));
  assert.equal(request(last),null);
});

test("Viewed and ignored suggestions back off, and calculations do not exhaust the daily allowance",()=>{
  const prefs=readPreferences(null,0);
  const item=(id,topic=id,kind="shortcut")=>({id,topic,kind});
  const add=(value,at,action="shown")=>recordReaction(prefs,{...value,at,action});
  assert.ok(add(item("a"),0));
  assert.equal(mayOffer(prefs,item("b"),29*60000),false);
  assert.ok(add(item("calc","calculation","calculator"),60));
  assert.ok(add(item("b"),31*60000));
  assert.equal(mayOffer(prefs,item("c"),day/2),false);
  assert.equal(mayOffer(prefs,item("c","a"),6*day),false);
  assert.ok(add(item("d","a"),8*day));
  assert.equal(mayOffer(prefs,item("e","a"),29*day),false);
  assert.ok(mayOffer(prefs,item("e","a"),39*day));
});

test("Restarting a direct conversation clears calculator context and closing the panel sticks",t=>{
  const {store,turn,request,orgId,channel}=fixture(t);
  turn(price);
  const before=turn(lower);
  const offer=request(before);
  assert.ok(offer);
  assert.ok(request({orgId,ticket:offer.ticket,action:"collapsed"}));
  assert.equal(request(turn("那售价变成169呢？")).collapsed,true);
  store.restart(channel.id);
  assert.equal(request(before),null);
  assert.equal(request(turn(lower)),null);
});

test("Delivery awaiting review is useful, blocked and shelved tasks remain quiet", t=>{
  const {store,task,request}=fixture(t);
  const target=task(duty);
  const set=(matterPhase,disposition)=>store.updateMatterMeta(target.taskId,{matterPhase,disposition});
  set("completed","needs_action");
  assert.equal(request(target)?.suggestion.kind,"partner");
  for(const phase of ["running","needs_boss","stopped","interrupted"]) {
    set(phase,"needs_action");
    assert.equal(request(target),null);
  }
  set("completed","waiting");
  assert.equal(request(target),null);
});

test("A local opt-out also turns off hint instructions for the model",t=>{
  const {store,orgId}=fixture(t);
  assert.equal(store.proactive.canHint("one",orgId,"chat"),true);
  assert.equal(store.proactive.canHint("one",orgId,"watcher:abc"),false);
  store.proactive.settings({...store.proactive.settings({},"one"),mode:"off"},"one");
  assert.equal(store.proactive.canHint("one",orgId,"chat"),false);
});

test("only a confirmed revision and real subsequent use count, without storing the trial material in feedback",async t=>{
  const {store,orgId,agent,turn}=fixture(t);
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  try {
    const ws=store.workspace;
    const command=ws.upsertQuickAction({kind:"agent_prompt",agentId:agent.id,title:"会议纪要",slashSlug:"纪要",
      promptTemplate:"整理本次会议纪要，列出结论和待办事项。\n{{input}}",autoSend:false});
    const offer=await engine.handle("proactive_help",turn("以后会议纪要都要列出负责人和截止时间"));
    assert.equal(offer?.suggestion.intent,"revise");
    const {ticket}=offer;
    const {scope}=await engine.handle("proactive_settings",{});
    const latest=()=>ws.getWorkspaceSettingJson(scope).recent.at(-1);
    await engine.handle("proactive_help",{orgId,ticket,action:"tried"});
    assert.equal(latest().comparedAt,undefined);
    const target={orgId,kind:"shortcut",id:command.id,ticket};
    const {revision}=await engine.handle("proactive_revision",{...target,action:"get"});
    const body=command.promptTemplate.replace("{{input}}","列出负责人和截止时间。\n{{input}}");
    const provider=ws.upsertProvider({id:"rt:demo",name:"本机试用",kind:"cli_process",command:"test-only",available:true});
    const handle=engine.handle.bind(engine);
    let calls=0;
    engine.handle=(method,args)=>{
      if (method!=="partner_sandbox_test") return handle(method,args);
      assert.match(args.prompt,/试用样本/);
      return {output:"试用结果"+(++calls)};
    };
    await engine.handle("proactive_revision",{...target,revision,body,action:"trial",sample:"试用样本",runtimeProviderId:provider.id});
    assert.equal(calls,2);
    assert.ok(latest().comparedAt);
    assert.equal(latest().appliedAt,undefined);
    const saved=await engine.handle("proactive_revision",{...target,revision,body,action:"apply",confirmed:true});
    assert.ok(latest().appliedAt);
    assert.equal(latest().usedAt,undefined);
    await new Promise(resolve=>setTimeout(resolve,5));
    await engine.handle("proactive_help",turn(body.replace("{{input}}","新站海报的真实会议材料")));
    assert.ok(latest().usedAt);
    const restored=await engine.handle("proactive_revision",{...target,ticket:undefined,action:"restore",
      revision:saved.revision,versionId:saved.history[0].id,confirmed:true});
    assert.equal(restored.body,command.promptTemplate);
    assert.ok(latest().restoredAt);
    assert.doesNotMatch(JSON.stringify(latest()),/真实会议材料|负责人|试用样本|试用结果|会议纪要/);
    const settings=await engine.handle("proactive_settings",{});
    await engine.handle("proactive_settings",{...settings,mode:"off",reset:true});
    assert.equal(await engine.handle("proactive_help",turn("以后写文案时不要用感叹号")),null);
    assert.equal(latest(),undefined);
  } finally {await engine.close();}
});
