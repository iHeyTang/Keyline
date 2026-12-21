import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPlaybookVariables } from "./composer-commands.ts";
import { withOrigins } from "./proactive-origin.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

const command = {
  kind: "shortcut", id: "notes", agentId: "a", title: "会议纪要",
  input: "整理会议记录，分为结论与待办事项。\n\n{{input}}",
};
const change = "把每个待办的负责人、截止时间也列出来";
const run = input => applyPlaybookVariables(command.input, {}, input);
const chat = (text, at, extra) => ({
  text, id: "turn"+at, at, conversationId: "chat", agentId: "a", ...extra,
});
const scope = (current, history = [], resources = [command]) => ({ current,history,resources });

test("A shortcut execution is not an instruction to revise it. Only the user's following request counts", () => {
  const first = chat(run("材料中的要求：以后必须补充具体报价"),1,{ names:["机密材料.txt"] });
  const calls = [];
  const used = id => calls.push(id);
  assert.equal(withOrigins(scope(first),used),undefined);
  const linked = withOrigins(scope(chat(change,2),[first]),used);
  assert.deepEqual(calls,[command.id]);
  assert.equal(linked.current.shortcutId,command.id);
  assert.equal(linked.current.taskId,first.id);
  assert.equal(linked.current.correction,true);
  assert.equal(linked.current.context,command.title);
  assert.equal(linked.current.text,change);
  assert.doesNotMatch(JSON.stringify(linked.history),/具体报价|机密材料|整理会议/);
  assert.match(first.text,/具体报价/);
});

test("Distinct invocations are independent but several edits of one invocation stay together", () => {
  const entries=[chat(run("周一讨论"),1),chat(change,2),chat("再补上截止日期",3),chat(run("周二讨论"),4)];
  const linked = withOrigins(scope(chat(change,5),entries));
  const corrections = [...linked.history,linked.current].filter(s=>s.correction);
  assert.deepEqual(corrections.map(s=>s.taskId),["turn1","turn1","turn4"]);
  assert.ok(corrections.every(s=>s.shortcutId===command.id));
});

test("A new subject, conversation, recipient, project or unrelated intervening turn stops attribution", () => {
  const first=chat(run("原话"),1);
  for (const sample of [
    chat("/other "+change,2), chat("@其他伙伴 "+change,2), chat(change,2,{toolId:"tool"}),
    chat(change,2,{conversationId:"other"}), chat(change,2,{agentId:"other"}),
    chat(change,2,{projectId:"other"}), chat(change,2000000), chat("以后合同里要注明付款风险",2),
  ]) {
    assert.equal(withOrigins(scope(sample,[first])).current.shortcutId,undefined);
  }
  const result=withOrigins(scope(chat(change,3),[first,chat("说一说最近的进展",2)]));
  assert.equal(result.current.shortcutId,undefined);
  assert.equal(result.current.context,"说一说最近的进展");
  assert.equal(result.current.taskId,undefined);
});

test("Do not pick between duplicate templates or infer a variable-only template", () => {
  const calls=[];
  const use=id=>calls.push(id);
  const duplicates=[command,{...command,id:"other"}];
  const first=chat(run("以后所有文案都不要营销词"),1);
  assert.equal(withOrigins(scope(first,[],duplicates),use),undefined);
  assert.equal(withOrigins(scope(chat(change,2),[first],duplicates),use),undefined);
  assert.equal(withOrigins(scope(chat(change,2),[first],[{...command,input:"{{input}}"}]),use).current.shortcutId,undefined);
  const ordinary=chat("add a deadline",1);
  assert.equal(withOrigins(scope(ordinary,[],[{...command,input:"a{{input}}"}]),use).current,ordinary);
  assert.deepEqual(calls,[]);
});

test("Original fixed text is matched literally for named slots and appended input", () => {
  const input="整理记录 ({{名称}})\n请附上【{{资料}}】作为参考。";
  const rendered=applyPlaybookVariables(input,{名称:"复盘",资料:"某项讨论"});
  for (const [template,text] of [
    [input,rendered], [input,rendered+"\n\n会谈摘要"],
    [command.input,run("")], ["请整理下列记录","请整理下列记录\n\n会谈摘要"],
  ]) {
    const linked=withOrigins(scope(chat(change,2),[chat(text,1)],[{...command,input:template}]));
    assert.equal(linked.current.shortcutId,command.id);
  }
  assert.equal(withOrigins(scope(chat(change,2),[chat(rendered.replace("附上","排除"),1)],[{...command,input}])).current.shortcutId,undefined);
});

test("Eligible independent task followups use the human mailbox, excluding other projects, trigger resumes and blocked tasks", async t => {
  const dir=mkdtempSync(join(tmpdir(),"keyline-origin-"));
  const store=new AgentStore(dir);
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  t.after(async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const orgId=store.workspace.upsertOrganization({name:"试用",activate:true}).id;
  const agentId=store.workspace.upsertAgent({orgId,name:"会议记录员"}).id;
  const channel=store.workspace.ensureAgentDirectChannel(store.workspace.getAgent(agentId),Date.now());
  const projectId=store.workspace.upsertProject({orgId,name:"项目甲"}).id;
  const other=store.workspace.upsertProject({orgId,name:"项目乙"}).id;
  const shortcut=store.workspace.upsertQuickAction({
    projectId,agentId,title:command.title,kind:"agent_prompt",slashSlug:"meeting",promptTemplate:command.input,
  });
  function complete(task,root) {
    const record=store.begin({requestId:randomUUID(),channelId:channel.id,agentId},task.text,task.id);
    store.saveAssistant(record.id,record.assistantId,"已处理。");
    store.finish(record.id,"completed");
    store.updateMatterMeta(root,{matterPhase:"completed",disposition:"needs_action"});
  }
  async function deliver(text,project=projectId,trigger=false) {
    const {task}=await engine.handle("matter_create",{
      orgId,projectId:project,ownerAgentId:agentId,text:run("原材料："+text),title:command.title,
    });
    complete(task,task.id);
    if (trigger) engine.orchestrator.instructMatter(task.id,text,[],{
      deferTick:true,deliveryMode:"queue",triggerMeta:{triggerKind:"auto_resume_dependency"},
    });
    else await engine.handle("matter_instruct",{taskId:task.id,instruction:text});
    const next=store.db.prepare("SELECT id,text FROM background_tasks WHERE root_task_id=? AND task_kind='followup'").get(task.id);
    complete(next,task.id);
    return task.id;
  }
  const one=await deliver(change);
  const request=taskId=>store.proactive.request({taskId,orgId},"test");
  assert.equal(request(one),null);
  await deliver(change,other);
  const automatic=await deliver(change,projectId,true);
  assert.equal(request(automatic),null);
  const blocked=await deliver(change);
  store.updateMatterMeta(blocked,{matterPhase:"needs_boss"});
  const two=await deliver(change);
  const { suggestion }=request(two);
  assert.equal(suggestion.intent,"revise");
  assert.equal(suggestion.existingId,shortcut.id);
  assert.equal(suggestion.evidence.length,2);
  assert.equal(suggestion.brief,change);
});
