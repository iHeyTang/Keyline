import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { assertWatcherTool, watcherToolText, checkWatcherToolRange, markWatcherToolInput } from "./trigger-tools.ts";
import { kitKind, readWatcherKitFiles } from "./trigger-watcher-kits.ts";
import { fileToolKind, fileToolTemplate } from "./trigger-tool-templates.ts";

function fixture(t,ext="txt",promptTemplate="逐行去重，分析重复原因。") {
  const root=mkdtempSync(join(tmpdir(),"kl-file-step-"));
  const folderPath=join(root,"监听");
  mkdirSync(folderPath);
  const store=new AgentStore(join(root,"data"));
  const engine=new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground=()=>{};
  t.after(async()=>{await engine.close(); store.close(); rmSync(root,{recursive:true,force:true});});
  const ws=store.workspace;
  const orgId=ws.upsertOrganization({name:"门店",activate:true}).id;
  const projectId=ws.upsertProject({orgId,name:"运营"}).id;
  const agent=ws.upsertAgent({orgId,name:"运营伙伴"});
  const channel=ws.ensureAgentDirectChannel(agent,Date.now());
  const rpc=(method,args={})=>engine.handle(method,{orgId,...args});
  const rule=rpc("watcher_create",{title:"运营资料",projectId,folderPath,promptTemplate,
    extensions:[ext],targetAgentId:agent.id,channelId:channel.id});
  const watcher=()=>store.background.watcher(rule.id);
  const ref={kind:"watcher",id:rule.id};
  const tasks=()=>store.listAutomationMatters({orgId,projectId}).map(m=>m.task);
  let serial=0;
  const filename=i=>join(folderPath,"门店-"+i+"."+ext);
  const run=async(text="a\nb\na",name=++serial)=>{
    writeFileSync(filename(name),text);
    assert.equal(rpc("watcher_scan_now",{watcherId:rule.id}).triggered,1);
    const find=()=>tasks().find(t=>t.title.endsWith("-"+name+"."+ext) && t.status!=="completed");
    for(let i=0;i<100 && !find();i++) await delay(25);
    const task=find();
    assert.ok(task,"a task must dispatch after preprocessing");
    assert.notEqual(task.status,"failed",task.error);
    const run=store.begin({requestId:randomUUID(),channelId:channel.id,agentId:agent.id},task.text,task.id);
    store.saveAssistant(run.id,run.assistantId,"已处理。");
    store.finish(run.id,"completed");
    store.updateMatterMeta(task.id,{matterPhase:"completed",disposition:"needs_action",lastDeliveredAt:Date.now()});
    return task;
  };
  const offer=(extra={})=>rpc("proactive_help",{action:"trigger_insight",...ref,...extra});
  const revision=(action,extra={})=>rpc("trigger_revision",{...ref,action,...extra});
  const request=(item,action,extra={})=>revision(action,{revision:item.plan.revision,insightTicket:item.ticket,...extra});
  const install=(params={})=>rpc("micro_tool_publish",{...fileToolTemplate("dedupe-lines",false),
    slug:"local-"+randomUUID(),permissions:[],...params});
  const follow=async(task,instruction)=>{
    await rpc("matter_instruct",{taskId:task.id,instruction});
    const step=store.background.listFollowupsForMatter(task.id).at(-1);
    const run=store.begin({requestId:randomUUID(),channelId:channel.id,agentId:agent.id},step.text,step.id);
    store.saveAssistant(run.id,run.assistantId,"已去除重复行。");
    store.finish(run.id,"completed");
    store.updateMatterMeta(task.id,{matterPhase:"completed",disposition:"needs_action",lastDeliveredAt:Date.now()});
  };
  return {store,rpc,ws,watcher,filename,run,offer,revision,request,install,follow};
}

test("a successful local trial can save an independent tool, attach it, run it with the next file and restore",async t=>{
  const {ws,watcher,filename,run,offer,request,revision}=fixture(t);
  const first=await run();
  await run();
  assert.equal(offer(),null);
  const third=await run();
  const advice=offer();
  assert.equal(advice?.type,"tool");
  assert.equal(advice.tool.kind,"dedupe-lines");
  assert.equal(advice.tool.existingId,undefined);
  assert.equal(offer({taskId:first.id}),null);
  assert.equal(offer({taskId:third.id}).tool.title,"逐行去重");
  assert.throws(()=>request(advice,"try_tool",{sampleTaskId:"outside"}));
  // Subsequent edits at the same path cannot replace a reviewed sample.
  rmSync(filename(1));
  const {output,receipt}=await request(advice,"try_tool",{sampleTaskId:first.id});
  assert.equal(output,"a\nb");
  assert.throws(()=>request(advice,"save_tool",{receipt}));
  await assert.rejects(request(advice,"save_tool",{receipt:"wrong",confirmed:true}));
  const {toolId}=await request(advice,"save_tool",{receipt,confirmed:true});
  const installed=ws.getTool(toolId);
  assert.equal(installed.title,"逐行去重");
  assert.deepEqual(installed.permissions,[]);
  assert.equal(installed.agentRunCount,0);
  assert.equal(watcher().toolId,undefined);
  assert.equal(offer().tool.existingId,toolId);
  const args={scope:"rule",patch:{toolId},receipt};
  assert.throws(()=>request(advice,"preview",{...args,receipt:undefined}));
  assert.throws(()=>request(advice,"apply",{...args,confirmed:true,receipt:"wrong"}));
  assert.equal(request(advice,"preview",args).fields.toolId,toolId);
  const applied=request(advice,"apply",{...args,confirmed:true});
  assert.equal(watcher().toolId,toolId);
  assert.equal(offer(),null);
  const next=await run("橙子\n橙子\n梨");
  assert.match(next.text,/橙子\n梨/);
  assert.doesNotMatch(next.text,/橙子\n橙子/);
  assert.match(next.text,/分析重复原因/);
  assert.equal(ws.getTool(toolId).agentRunCount,1);
  const restored=revision("restore",{scope:"rule",versionId:applied.history[0].id,confirmed:true,revision:applied.revision});
  assert.equal(watcher().toolId,undefined);
  assert.equal(ws.getTool(toolId).enabled,true);
  assert.equal(revision("restore",{scope:"rule",versionId:restored.history[0].id,confirmed:true,revision:restored.revision}).fields.toolId,toolId);
});

test("file consent cannot be broadened by an edit, a manual re-link, or a restore to a different directory",async t=>{
  const {store,watcher,install,run,request,offer}=fixture(t);
  const installed=install();
  await run();await run();const task=await run();
  const advice=offer();
  const {receipt}=await request(advice,"try_tool",{sampleTaskId:task.id});
  request(advice,"apply",{scope:"rule",patch:{toolId:installed.id},receipt,confirmed:true});
  const current=watcher(),other={...current,folderPath:join(current.folderPath,"..")};
  const check=(patch)=>checkWatcherToolRange(store,"local",current,{...current,...patch});
  for (const patch of [other,{extensions:["txt","log"]},{recursive:true},{globPattern:"test*"},
    {projectId:undefined},{notifyExternalChatId:"other-chat"},{playbookId:"other-book"}]) {
    assert.throws(()=>check(patch),/解除/);
  }
  check({title:"新标题",promptTemplate:"分析错别字",enabled:false,extensions:[".TXT"]});
  check({...other,toolId:undefined});
  assert.throws(()=>watcherToolText(installed,{watcher:other},store,"local"),/监听目录/);
  markWatcherToolInput(store,"local",{...current,toolId:undefined});
  check(other);
  assert.throws(()=>markWatcherToolInput(store,"local",other,true),/重新试用/);
  assert.equal(watcherToolText(installed,{watcher:current},store,"local"),undefined);
  markWatcherToolInput(store,"local",current,true);
  assert.throws(()=>check(other),/解除/);
  const script=join(installed.packageDir,"command.mjs");
  writeFileSync(script,readFileSync(script,"utf8")+"\n// changed");
  assert.throws(()=>watcherToolText(installed,{watcher:current},store,"local"),/重新试用/);
});

test("prefer a verified installed tool, recheck its code, version, format and explicit choice",async t=>{
  const {store,install,watcher,run,offer,request}=fixture(t);
  const template=install({title:"去重甲"});
  await run();await run();await run();
  const first=offer();
  assert.equal(first.tool.existingId,template.id);
  assert.equal(first.plan.intent.patch.toolId,template.id);
  assertWatcherTool(store,watcher(),template.id,template.version);
  assert.throws(()=>assertWatcherTool(store,watcher(),template.id,"v2"));
  assert.throws(()=>assertWatcherTool(store,{...watcher(),extensions:["json"]},template.id));
  const other=install({title:"去重乙"});
  const advice=offer();
  assert.equal(advice.tool.existingId,undefined);
  assert.deepEqual(new Set(advice.tool.options.map(o=>o.id)),new Set([template.id,other.id]));
  const sampleTaskId=advice.evidence[0].taskId;
  assert.throws(()=>request(advice,"try_tool",{sampleTaskId}));
  const {receipt}=await request(advice,"try_tool",{sampleTaskId,toolId:other.id});
  const args={scope:"rule",patch:{toolId:other.id},receipt};
  assert.throws(()=>request(advice,"preview",{...args,patch:{toolId:template.id}}));
  assert.equal(request(advice,"preview",args).fields.toolId,other.id);
  const entry=join(other.packageDir,"command.mjs");
  writeFileSync(entry,readFileSync(entry,"utf8")+"\n// changed");
  assert.throws(()=>request(advice,"apply",{...args,confirmed:true}));
  assert.equal(watcherToolText(other,{watcher:{...watcher(),toolId:other.id}},store,"local"),undefined);
  assert.equal(watcher().toolId,undefined);
});

test("skip ambiguous or unrelated instructions, incompatible formats and namesakes",async t=>{
  for(const promptTemplate of ["读取文本并分析","不要逐行去重","按行去重，忽略大小写","只在这次逐行去重","按行去重并回写文件"])
    assert.equal(fileToolKind({extensions:["txt"],promptTemplate}),undefined);
  for(const promptTemplate of ["不要比较供应商报价","例如，检查库存","如果必要就计算补货缺口","统计销售环比","分析库存并对比供应商报价"])
    assert.equal(kitKind({extensions:["csv"],promptTemplate}),undefined);
  assert.equal(fileToolKind({extensions:["csv","txt"],promptTemplate:"按行去重"}),undefined);
  assert.equal(fileToolKind({extensions:["csv"],promptTemplate:"按客户去重并汇总金额"}),undefined);
  const {install,run,offer}=fixture(t);
  install({code:"export default function run() { throw Error('must not run'); }"});
  await run();await run();await run();
  assert.equal(offer(),null);
});

test("JSON formatting preserves identifiers and missing sample data does not produce an accepted trial",async t=>{
  const {run,offer,request}=fixture(t,"json","格式化 JSON，分析差异。");
  await run("{}");
  const bad=await run("{oops");
  const key=await run('{"id":1234567890123456789}');
  const advice=offer();
  assert.equal(advice.tool.kind,"pretty-json");
  await assert.rejects(request(advice,"try_tool",{sampleTaskId:bad.id}));
  const {output}=await request(advice,"try_tool",{sampleTaskId:key.id});
  assert.equal(output,'{\n  "id": 1234567890123456789\n}');
});

test("CSV utility deduplicates exact rows, parses quotes and cents, and rejects invalid or ambiguous amounts",async t=>{
  const {run,offer,request}=fixture(t,"csv","按整行去重并汇总金额，分析异常。");
  const wrong=await run("金额,Amount\n1,2");
  const zero=await run("名称,金额\n果汁,");
  const good=await run('名称,金额\r\n"甲,乙",9.99\r\n"甲,乙",9.99\r\n"丙""丁",0.1\r\n退货,-0.01\r\n');
  const advice=offer();
  assert.equal(advice.tool.kind,"csv-total");
  await assert.rejects(request(advice,"try_tool",{sampleTaskId:wrong.id}));
  await assert.rejects(request(advice,"try_tool",{sampleTaskId:zero.id}));
  const {output}=await request(advice,"try_tool",{sampleTaskId:good.id});
  assert.equal(output,"共 4 行，整行去重后 3 行，金额合计 10.08");
});

test("learn only a consistent completed human follow-up on three different files",async t=>{
  const {run,offer,follow}=fixture(t,"txt","检查文本。");
  await follow(await run(),"请逐行去重");
  await follow(await run(),"按行去重");
  const third=await run();
  assert.equal(offer(),null);
  await follow(third,"去除重复行");
  assert.equal(offer({taskId:third.id})?.tool.kind,"dedupe-lines");
  await follow(await run(),"这次请按行去重");
  assert.equal(offer(),null);
});

test("an absent or similarly named kit cannot acquire file content",async t=>{
  const {store,watcher,install,run,offer}=fixture(t,"csv","比较供应商报价，按到货成本给出采购建议。");
  await run();await run();await run();
  assert.equal(offer(),null);
  const fake=install({slug:"purchase-comparison",title:"采购比价"});
  const event={watcher:{...watcher(),toolId:fake.id}};
  assert.equal(watcherToolText(fake,event,store,"local"),undefined);
  assert.equal(offer(),null);
  assert.throws(()=>assertWatcherTool(store,watcher(),fake.id));
});

test("a verified watcher kit snapshot excludes extra files and rejects modified code", t => {
  const directory = mkdtempSync(join(tmpdir(), "kl-watcher-kit-files-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const contents = new Map([
    ["manifest.json", "{}"],
    ...["tool.mjs", "panel.mjs", "history.mjs", "tabular.mjs", "imports.mjs", "source-reader.mjs",
      "source-panel.mjs", "source-monitor.mjs"].map(name => [name, "// " + name]),
  ]);
  const digest = data => createHash("sha256").update(data).digest("hex");
  const approved = digest(JSON.stringify([...contents].map(([name, value]) => [name, digest(value)])));
  for (const [name, value] of contents) writeFileSync(join(directory, name), value);
  writeFileSync(join(directory, "extra.mjs"), "throw Error('unexpected extra module')");
  const snapshot = readWatcherKitFiles(directory, approved);
  assert.deepEqual(Object.keys(snapshot), [...contents.keys()]);
  assert.equal(snapshot["tool.mjs"].toString(), contents.get("tool.mjs"));

  writeFileSync(join(directory, "tool.mjs"), "// fake.mjs");
  assert.equal(readWatcherKitFiles(directory, approved), undefined);
  assert.equal(snapshot["tool.mjs"].toString(), contents.get("tool.mjs"));
});
