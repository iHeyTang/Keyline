import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { importMicroToolPackage } from "./micro-tool-runner.ts";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { buildPackDraftPreflight, exportKpackArchive, installKpackArchive, inspectKpackArchive, listInstalledTemplates } from "./template-pack.ts";
import { canShareFlow, remapBindingField, validatePortableFlows } from "./portable-flows.ts";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "portable-events-"));
  const a = new AgentStore(join(root,"sender"));
  const b = new AgentStore(join(root,"recipient"));
  t.after(() => { a.close(); b.close(); rmSync(root, {recursive:true, force:true}); });
  return {a,b,root};
}
function bind(rule, source) {
  return { ...rule, source, filter: {...rule.filter, packBinding:{...rule.filter.packBinding,pending:false}} };
}
const target = { kind: "create_matter", promptTemplate: "整理 {{title}}" };

test("Feishu rules move without identifiers and bind only installed dependencies. Read-only preview seeds history, then new events run once.", async t => {
  const {a,b} = setup(t);
  const agent = a.workspace.upsertAgent({name:"分析员",slug:"analyst"});
  const rule = a.signalFlows.upsertFlow({
    title:"新工单", projectId:"sender-project",
    source:{ kind:"feishu_bitable", endpointId:"sender-endpoint", urlOrToken:"sender-table-token", tableId:"sender-table", viewId:"sender-view" },
    filter:{fieldPredicates:[{field:"状态",op:"eq",value:"待办"}]},
    target:{ ...target, ownerAgentId:agent.id, promptTemplate:"处理 sender-table-token /Users/alice/secret.txt https://example.org/secret" },
    effectPolicy:{defaultWriteMode:"auto", autoApproveActions:["feishu_bitable_update"], stagedActionTemplates:[{
      actionType:"feishu_bitable_update",title:"写回",defaultSelected:true,paramsTemplate:{
        urlOrToken:"{{originRef.urlOrToken}}",tableId:"{{originRef.tableId}}",recordId:"{{originRef.recordId}}",
        fields:{"状态":"已完成", "备注":"{{summary}}"},
      },
    }]},
  });
  const selection = {scheduleIds:[rule.id]};
  const preflight = buildPackDraftPreflight(a, selection);
  assert.equal(preflight.counts.automations,1);
  assert.deepEqual(preflight.linkedSuggestions.agentIds,[agent.id]);
  const pack = exportKpackArchive(a, {...selection,title:"工单套装",slug:"ticket-kit",includeLinkedDependencies:true,start:{kind:"automation",key:rule.id}});
  const event = pack.manifest.contents.events[0];
  assert.equal(pack.manifest.start.key,event.localKey);
  assert.deepEqual(event.examples.map(ex => [ex.fields["状态"], ex.matches]), [["待办",true],["",false]]);
  assert.equal(pack.manifest.contents.automations.length,0);
  assert.doesNotMatch(JSON.stringify(event),/alice|secret|sender-|https:|autoApprove|flow:/);
  assert.ok(!JSON.stringify(event).includes(agent.id));
  const installed = await installKpackArchive(b, pack.archiveBase64);
  const id = installed.created.automations[0].id;
  assert.equal(installed.start.key,id);
  assert.equal(listInstalledTemplates(b)[0].start.key,id);
  const draft = b.signalFlows.getFlow(id);
  assert.equal(draft.target.ownerAgentId,installed.created.partners[0].id);
  assert.equal(draft.enabled,false);
  assert.equal(draft.filter.packBinding.pending,true);
  assert.equal(draft.source.urlOrToken,"");
  assert.equal(draft.effectPolicy.defaultWriteMode,"stage_for_review");
  assert.equal(draft.effectPolicy.stagedActionTemplates[0].defaultSelected,false);
  assert.throws(() => b.signalFlows.setFlowEnabled(id,true),/配置/);
  assert.throws(() => b.signalFlows.upsertFlow({...draft,filter:{},enabled:true}),/配置/);
  const data = [{recordId:"rec1",fields:{"跟进状态":"待办","备注":"测试"}}];
  const created = [];
  const engine = new SignalFlowEngine({
    store:b.signalFlows, listFeishuBitableRecords:async()=>({ok:true,endpointId:"local",tableId:"local-table",appToken:"test",records:data}),
    countActiveFlowMatters:()=>0, isMatterActiveOrWaiting:()=>false,
    createMatter:async input=>{created.push(input);return {taskId:"m1",title:input.title};},
  });
  assert.equal((await engine.dryRunFlow(id)).ok,false);
  await assert.rejects(engine.pollFlowNow(id),/配置/);
  const source = {...draft.source,urlOrToken:"https://example.feishu.cn/base/local?table=test"};
  const input=bind(draft,source);
  assert.throws(()=>b.signalFlows.upsertFlow(input),/项目/);
  input.projectId="local-project";
  const preview=await engine.dryRunFlow(input);
  assert.equal(preview.ok,true, preview.error);
  assert.ok(preview.schemaHints.fields.includes("跟进状态"));
  const mapped = remapBindingField("状态","跟进状态",input.filter.fieldPredicates,input.effectPolicy.stagedActionTemplates);
  input.filter.fieldPredicates=mapped.predicates;
  input.effectPolicy.stagedActionTemplates=mapped.templates;
  assert.equal(mapped.templates[0].paramsTemplate.fields["跟进状态"],"已完成");
  assert.throws(()=>remapBindingField("跟进状态","备注",mapped.predicates,mapped.templates),/同一列/);
  const check=await engine.dryRunFlow(input);
  assert.equal(check.matchedCount,1);
  assert.equal(check.wouldDispatchCount,0);
  assert.equal(b.signalFlows.getFlow(id).seeded,false);
  assert.equal(created.length,0);
  assert.equal(b.signalFlows.upsertFlow(input).enabled,false);
  b.signalFlows.setFlowEnabled(id,true);
  assert.equal((await engine.pollFlowNow(id)).seeded,true);
  data.push({recordId:"rec2",fields:{"跟进状态":"待办","备注":"测试2"}});
  assert.equal((await engine.pollFlowNow(id)).dispatched,1);
  assert.equal((await engine.pollFlowNow(id)).dispatched,0);
  assert.equal(created.length,1);
  const inspected = inspectKpackArchive(b,pack.archiveBase64);
  assert.deepEqual(inspected.conflicts.automations,[event.localKey]);
  const copy = await installKpackArchive(b,pack.archiveBase64,{conflictMode:"overwrite",selectedPartnerKeys:[]});
  const other=b.signalFlows.getFlow(copy.created.automations[0].id);
  assert.equal(other.target.ownerAgentId,undefined);
  assert.equal(b.signalFlows.getFlow(id).enabled,true);
  const rebinding = bind(other,{...source, urlOrToken:"local", tableId:"test"});
  rebinding.projectId="local-project";
  rebinding.target.ownerAgentId=draft.target.ownerAgentId;
  b.signalFlows.upsertFlow(rebinding);
  assert.throws(()=>b.signalFlows.setFlowEnabled(other.id,true),/已在此来源/);
  b.signalFlows.setFlowEnabled(id,false);
  assert.equal(b.signalFlows.setFlowEnabled(other.id,true).enabled,true);
});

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
