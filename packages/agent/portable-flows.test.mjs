import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { importMicroToolPackage } from "./micro-tool-runner.ts";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { buildPackDraftPreflight, exportKpackArchive, installKpackArchive } from "./template-pack.ts";
import { canShareFlow, validatePortableFlows } from "./portable-flows.ts";
import { bind, setup, target } from "./portable-flows-fixture.mjs";

test("Folder, URL and tool rules are inert until rebound. Preview never executes a polling script.", async t=>{
  const {a,b,root}=setup(t);
  const rules=[
    {kind:"folder",folderPath:"/Users/alice/private",extensions:["csv"]},
    {kind:"web_url",url:"https://private.test/path?secret=123",extractMode:"links"},
    {kind:"micro_tool",toolId:"not-installed",toolInput:{secret:"secret-value"}},
  ].map(source=>a.signalFlows.upsertFlow({title:source.kind,target,source}));
  const pack=exportKpackArchive(a,{title:"来源",scheduleIds:rules.map(f=>f.id)});
  assert.doesNotMatch(JSON.stringify(pack.manifest.contents.events),/alice|private|not-installed|secret/);
  const ignored=await installKpackArchive(b,pack.archiveBase64,{selectedAutomationKeys:[]});
  assert.equal(ignored.created.automations.length,0);
  const result=await installKpackArchive(b,pack.archiveBase64);
  const [folder,web,tool]=result.created.automations.map(r=>b.signalFlows.getFlow(r.id));
  assert.equal(folder.source.folderPath,"");
  assert.equal(web.source.url,"");
  assert.equal(tool.source.toolId,"");
  let runs=0;
  const engine=new SignalFlowEngine({store:b.signalFlows,runMicroTool:async()=>{runs++;return {output:[]};},
    fetcher:async()=>new Response('<a href="https://example.com">example</a>')});
  const polling=bind(tool,{...tool.source,toolId:"local"});
  assert.throws(()=>b.signalFlows.upsertFlow(polling),/参数/);
  assert.equal((await engine.dryRunFlow(polling)).ok,false);
  assert.equal(runs,0);
  assert.equal((await engine.dryRunFlow(bind(web,{...web.source,url:"https://example.com"}))).totalFetched,1);
  writeFileSync(join(root,"one.csv"),"a,b");
  const local=bind(folder,{...folder.source,folderPath:root});
  for (const [folderPath, expected] of [["",/本机来源/],["relative",/绝对路径/],[join(root,"one.csv"),/文件夹/],[join(root,"missing"),/不存在/]]) {
    const result = await engine.dryRunFlow(bind(folder, {...folder.source, folderPath}));
    assert.equal(result.ok, false);
    assert.match(result.error, expected);
    assert.doesNotMatch(result.error, /小工具/);
  }
  const preview=await engine.dryRunFlow(local);
  assert.equal(preview.totalFetched,1);
  assert.equal(preview.wouldDispatchCount,0);
  assert.equal(b.signalFlows.getFlow(folder.id).seeded,false);

  b.signalFlows.upsertFlow(local);
  b.signalFlows.recordPollState(folder.id,{polledAt:Date.now(),seeded:true});
  assert.equal((await engine.dryRunFlow(local)).wouldDispatchCount,1);
  const replacement = join(root,"replacement");
  mkdirSync(replacement);
  writeFileSync(join(replacement,"two.csv"),"c,d");
  const rebound = await engine.dryRunFlow(bind(folder,{...folder.source,folderPath:replacement}));
  assert.equal(rebound.matchedCount,1);
  assert.equal(rebound.wouldDispatchCount,0);
  assert.equal(b.signalFlows.getFlow(folder.id).source.folderPath,root);
});

test("Authorized subscriptions, plugin actions, unknown targets and ambiguous local keys are rejected", t=>{
  const {a}=setup(t);
  for (const source of [{kind:"connector_event",externalChatId:"private"},{kind:"webhook",secretToken:"secret"},{kind:"github_repo",repo:"x/y",endpointId:"ep"}]) {
    const f=a.signalFlows.upsertFlow({title:"private",source,target});
    assert.equal(canShareFlow(f),false);
    assert.throws(()=>exportKpackArchive(a,{title:"private",scheduleIds:[f.id]}),/不支持分享/);
  }
  const event={localKey:"event-1",title:"test",sourceKind:"folder",targetKind:"create_matter",governor:{}};
  assert.throws(()=>validatePortableFlows([{...event,targetKind:"execute_action"}],[]));
  assert.throws(()=>validatePortableFlows([event,event],[]));
  assert.throws(()=>validatePortableFlows([event],[{localKey:event.localKey}]));
});

test("A pack binds both polling and destination tools by the selected package slug, never by a same-named installation", async t => {
  const {a,b,root}=setup(t);
  const dir=join(root,"tool");
  mkdirSync(dir);
  writeFileSync(join(dir,"manifest.json"),JSON.stringify({
    schemaVersion:2,slug:"csv-reader",title:"CSV Reader",version:"1.0.0",description:"Read rows",
    entry:"command.mjs",ui:"a2ui",permissions:[],inputSchema:{type:"object"},outputSchema:{type:"object"},
  }));
  writeFileSync(join(dir,"command.mjs"),"export default async function run() { return {output:{items:[]}}; }");
  const tool=a.workspace.upsertTool(importMicroToolPackage(dir,join(a.dataDir,"micro-tools"),"agent_authored"));
  const rule=a.signalFlows.upsertFlow({
    title:"导入报表",source:{kind:"micro_tool",toolId:tool.id,toolInput:{path:"/Users/alice/input.csv"}},
    target:{kind:"run_micro_tool",toolId:tool.id},
  });
  const selection={scheduleIds:[rule.id]};
  assert.deepEqual(buildPackDraftPreflight(a,selection).linkedSuggestions.toolIds,[tool.id]);
  const pack=exportKpackArchive(a,{...selection,title:"数据源",includeLinkedDependencies:true});
  const packed=pack.manifest.contents.events[0];
  assert.equal(packed.sourceToolSlug,tool.slug);
  assert.equal(packed.targetToolSlug,tool.slug);
  assert.doesNotMatch(JSON.stringify(packed),/input.csv|alice/);
  const installed=await installKpackArchive(b,pack.archiveBase64);
  const flow=b.signalFlows.getFlow(installed.created.automations[0].id);
  assert.equal(flow.source.toolId,installed.created.tools[0].id);
  assert.equal(flow.target.toolId,installed.created.tools[0].id);
  assert.equal(flow.source.toolInput,undefined);
  const omitted=await installKpackArchive(b,pack.archiveBase64,{selectedToolSlugs:[]});
  const other=b.signalFlows.getFlow(omitted.created.automations[0].id);
  assert.equal(other.source.toolId,"");
  assert.equal(other.target.toolId,"");
});
