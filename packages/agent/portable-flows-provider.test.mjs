import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { buildPackDraftPreflight, exportKpackArchive, installKpackArchive, inspectKpackArchive, listInstalledTemplates } from "./template-pack.ts";
import { remapBindingField } from "./portable-flows.ts";
import { bind, setup, target } from "./portable-flows-fixture.mjs";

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
