import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { mergeTriggerEdit, triggerProject } from "./trigger-editor.ts";

// Exercise the wire representation, including keys explicitly cleared in the modal.
const wire = value => JSON.parse(JSON.stringify(value));
const original = {
  id:"flow:1",orgId:"org-a",title:"报价单",description:"交付检查",enabled:false,
  source:{kind:"folder",folderPath:"/报价",extensions:[".pdf"],recursive:true,globPattern:"**/确认*"},
  filter:{textPattern:"报价",filterToolId:"filter",aiTriageEnabled:false,aiTriageInstruction:"可选条件"},
  governor:{dedupMode:"on_change_new",maxConcurrentActive:1,maxDispatchPerRun:4,cooldownSec:20,dailyDispatchLimit:10,batchWindowSec:30},
  target:{kind:"wake_or_create_matter",ownerAgentId:"amy",titleTemplate:"任务 {{title}}",promptTemplate:"处理 {{title}}",
    projectId:"target-project",projectRouteRules:[{field:"区域",equals:"西区",projectId:"west"}],
    playbookId:"quote",skillIds:["check"],autonomyLevel:"L1_readonly",safetyMode:"strict",wakeInstructionTemplate:"补充最新报价"},
  effectPolicy:{defaultWriteMode:"stage_for_review",autoNotifyOnStage:false,autoApproveActions:["send_message"]},
};
const visible = {
  title:"供应商报价",projectId:"target-project",
  source:{kind:"folder",folderPath:"/报价"},filter:{textPattern:"报价"},governor:original.governor,
  target:{kind:"wake_or_create_matter",ownerAgentId:"amy",promptTemplate:"处理 {{title}}",projectId:"target-project"},
  effectPolicy:{defaultWriteMode:"stage_for_review"},
};
const controls = {seedExisting:true,pollIntervalSec:180};
const merge = (base,draft=visible,fields={}) => wire(mergeTriggerEdit(base,draft,{...controls,...fields}));

test("renaming a rule preserves its folder scope, hidden routing, write policy and draft settings",()=>{
  const saved = merge(original);
  assert.equal(saved.title,"供应商报价");
  assert.equal(saved.enabled,false);
  assert.equal(saved.description,original.description);
  assert.equal(triggerProject(original),"target-project");
  assert.equal(saved.projectId,undefined);
  for(const key of ["source","target","filter","governor","effectPolicy"]) assert.deepEqual(saved[key],original[key],key);
  const source=readFileSync(new URL("../panels/SignalFlowEditorModal.tsx",import.meta.url),"utf8");
  assert.match(source,/signal_flow_upsert",\s*\{\s*flow: input, orgId,\s*\.\.\.\(isEditingExisting \? \{ editingBase: initialFlow \} : \{\}\)/);
});

test("explicit clears of editable fields take precedence over preservation of hidden controls",()=>{
  const base = {...original,projectId:"old",filter:{...original.filter,fieldPredicates:[{field:"状态",op:"eq",value:"待处理"}]},
    effectPolicy:{...original.effectPolicy,stagedActionTemplates:[{title:"核对"}]}};
  const saved = merge(base,{...visible,projectId:undefined,filter:{},target:{kind:"wake_or_create_matter"}});
  assert.equal(saved.projectId,null);
  assert.equal(saved.filter.textPattern,undefined);
  assert.equal(saved.filter.fieldPredicates,undefined);
  assert.equal(saved.filter.filterToolId,"filter");
  assert.equal(saved.target.ownerAgentId,undefined);
  assert.equal(saved.target.promptTemplate,undefined);
  assert.equal(saved.target.projectId,undefined);
  assert.deepEqual(saved.target.skillIds,["check"]);
  assert.equal(saved.effectPolicy.stagedActionTemplates,undefined);
});

test("hidden web selectors, tool arguments and channel restrictions do not disappear on an unrelated edit",()=>{
  const web = {kind:"web_url",url:"https://example.test",selector:"main",extractMode:"links",seedExisting:false};
  const tool = {kind:"micro_tool",toolId:"inventory",toolInput:{warehouse:1},pollIntervalSec:10};
  const messages = {kind:"connector_event",endpointId:"account",sourceKinds:["owner_dm"],ignoreLocalBots:false};
  for (const [before,after,pollIntervalSec] of [
    [web,{kind:"web_url",url:web.url,extractMode:"text",pollIntervalSec:300},300],
    [tool,{kind:"micro_tool",toolId:"inventory",pollIntervalSec:30,seedExisting:true},10],
    [messages,{kind:"connector_event",endpointId:"account",platform:"external",includeNonMention:true,ignoreLocalBots:true},180],
  ]) {
    const saved = merge({...original,source:before},{...visible,source:after},{pollIntervalSec,seedExisting:before.seedExisting !== false});
    assert.deepEqual(saved.source,before);
  }
});

test("polling edits keep the original provider scope and do not silently pin an account or provider defaults",()=>{
  const table = {kind:"feishu_bitable",urlOrToken:"sample",fieldNames:["供应商"],filter:{status:"active"}};
  const generated = {...table,endpointId:"inferred",maxRecords:20,pollIntervalSec:90,seedExisting:true};
  const saved = merge({...original,source:table},{...visible,source:generated},{
    providerSource:table,providerFields:["urlOrToken","tableId","viewId"],pollIntervalSec:90,
  });
  assert.deepEqual(saved.source,{...table,pollIntervalSec:90});
});

test("hidden execution authority is not transferred to a different source or tool",()=>{
  assert.throws(()=>merge(original,{...visible,source:{kind:"webhook",pathSlug:"new"}}),/专用|source-specific/i);
  const base = {...original,filter:{},source:{kind:"micro_tool",toolId:"a",toolInput:{old:true}},
    target:{kind:"run_micro_tool",toolId:"b",inputTemplate:{old:true}}};
  const same = merge(base,{...visible,source:{kind:"micro_tool",toolId:"a"},target:{kind:"run_micro_tool",toolId:"b"}});
  assert.deepEqual(same.target,base.target);
  const changed = merge(base,{...visible,source:{kind:"micro_tool",toolId:"c"},target:{kind:"run_micro_tool",toolId:"d"}});
  assert.deepEqual(changed.source,{kind:"micro_tool",toolId:"c"});
  assert.deepEqual(changed.target,{kind:"run_micro_tool",toolId:"d"});
  assert.equal(changed.effectPolicy.autoApproveActions,undefined);
});

test("pending portable rules can still bind a new local source and remap their draft actions",()=>{
  const binding = {pending:true,lineage:"kit"};
  const source = {kind:"folder",folderPath:"",recursive:false,extensions:[".pdf"],seedExisting:true};
  const base = {...original,source,filter:{packBinding:binding}};
  const draft = {...visible,filter:{packBinding:{...binding,pending:false}},effectPolicy:{
    defaultWriteMode:"stage_for_review",stagedActionTemplates:[{title:"已映射"}]}};
  const edited = merge(base,draft);
  assert.deepEqual(edited.source,{...source,folderPath:"/报价"});
  assert.equal(edited.filter.packBinding.pending,false);
  assert.deepEqual(edited.effectPolicy.stagedActionTemplates,draft.effectPolicy.stagedActionTemplates);
  assert.equal(edited.enabled,false);
});

test("a legacy knowledge target keeps its overrides until changing its source",()=>{
  const base = {...original,filter:{},target:{kind:"write_knowledge",destination:"memory",agentId:"amy",wikiPath:"old.md",stageForReview:false}};
  const draft = {...visible,projectId:undefined,target:{kind:"write_knowledge",destination:"memory",stageForReview:true}};
  assert.deepEqual(merge(base,draft).target,base.target);
  const moved = {...draft,source:{kind:"web_url",url:"https://example.test"}};
  assert.equal(merge(base,moved).target.stageForReview,true);
  assert.throws(()=>merge(base,{...moved,effectPolicy:{defaultWriteMode:"auto"}}),/草稿|review/i);
});

test("multi-trigger edits preserve primary and secondary hidden settings and guard adding new sources to restricted rules",()=>{
  const baseWithHidden = {
    ...original,
    source:{kind:"connector_event",endpointId:"ep-1",platform:"feishu",externalChatId:"oc_ops",sourceKinds:["group"],ignoreLocalBots:false},
    triggers:[
      {id:"primary",role:"primary",source:{kind:"connector_event",endpointId:"ep-1",platform:"feishu",externalChatId:"oc_ops",sourceKinds:["group"],ignoreLocalBots:false}},
      {id:"fb_web",role:"fallback",source:{kind:"web_url",url:"https://status.example.test",selector:"main",extractMode:"links",pollIntervalSec:300}},
      {id:"fb_tool",role:"fallback",source:{kind:"micro_tool",toolId:"toolA",toolInput:{secret:1},pollIntervalSec:180}},
    ],
  };
  const draftEdit = {
    ...visible,
    source:{kind:"connector_event",endpointId:"ep-1",platform:"feishu",externalChatId:"oc_ops",includeNonMention:true,ignoreLocalBots:true},
    triggers:[
      {id:"primary",role:"primary",source:{kind:"connector_event",endpointId:"ep-1",platform:"feishu",externalChatId:"oc_ops",includeNonMention:true,ignoreLocalBots:true}},
      {id:"fb_web",role:"fallback",source:{kind:"web_url",url:"https://status.example.test",extractMode:"text",pollIntervalSec:600}},
      {id:"fb_tool",role:"fallback",source:{kind:"micro_tool",toolId:"toolA",pollIntervalSec:240}},
    ],
  };
  const saved = merge(baseWithHidden, draftEdit);
  assert.equal(saved.triggers.length, 3);
  assert.deepEqual(saved.source, baseWithHidden.source, "primary hidden sourceKinds & ignoreLocalBots preserved");
  assert.deepEqual(saved.triggers[0].source, baseWithHidden.source);
  assert.equal(saved.triggers[1].source.selector, "main", "secondary hidden selector preserved");
  assert.equal(saved.triggers[1].source.extractMode, "links", "secondary hidden extractMode must not be clobbered by hardcoded text default");
  assert.equal(saved.triggers[1].source.pollIntervalSec, 600, "secondary edited interval applied");
  assert.deepEqual(saved.triggers[2].source.toolInput, {secret:1}, "same micro_tool preserves hidden toolInput");

  // Switching secondary micro_tool to another toolId must NOT leak previous tool's hidden toolInput
  const plainBase = {
    ...baseWithHidden,
    filter:{textPattern:"报价"},
    target:{kind:"wake_or_create_matter",ownerAgentId:"amy",promptTemplate:"处理 {{title}}",projectId:"target-project"},
    effectPolicy:{defaultWriteMode:"stage_for_review"},
  };
  const switchedTool = merge(plainBase, {
    ...draftEdit,
    triggers:[
      draftEdit.triggers[0],
      draftEdit.triggers[1],
      {id:"fb_tool",role:"fallback",source:{kind:"micro_tool",toolId:"toolB",pollIntervalSec:240}},
    ],
  });
  assert.equal(switchedTool.triggers[2].source.toolInput, undefined, "changing secondary toolId must not leak old toolInput");

  // Adding a fallback trigger to a rule WITH hidden source-specific settings must be rejected
  assert.throws(() => merge(original, {
    ...visible,
    triggers:[
      {id:"primary",role:"primary",source:visible.source},
      {id:"fb_hook",role:"fallback",source:{kind:"webhook",pathSlug:"quote-hook"}},
    ],
  }), /专用|source-specific/i);

  // Adding a fallback trigger to a rule with defaultWriteMode="auto" must require enabling draft review first
  const autoBase = {
    ...plainBase,
    source:{kind:"folder",folderPath:"/报价"},
    triggers:undefined,
    effectPolicy:{defaultWriteMode:"auto",autoApproveActions:["send_message"]},
  };
  assert.throws(() => merge(autoBase, {
    ...visible,
    effectPolicy:{defaultWriteMode:"auto"},
    triggers:[
      {id:"primary",role:"primary",source:visible.source},
      {id:"fb_hook",role:"fallback",source:{kind:"webhook",pathSlug:"quote-hook"}},
    ],
  }), /草稿|review/i);

  // Adding a fallback trigger to an ordinary stage_for_review rule works seamlessly and clears autoApproveActions
  const normalBase = {
    ...autoBase,
    effectPolicy:{defaultWriteMode:"stage_for_review",autoApproveActions:["send_message"]},
  };
  const addedFallback = merge(normalBase, {
    ...visible,
    triggers:[
      {id:"primary",role:"primary",source:visible.source},
      {id:"fb_hook",role:"fallback",source:{kind:"webhook",pathSlug:"quote-hook"}},
    ],
  });
  assert.equal(addedFallback.triggers.length, 2);
  assert.equal(addedFallback.effectPolicy.autoApproveActions, undefined, "adding a new trigger clears prior autoApproveActions");

  // Removing all extra triggers cleanly drops triggers back to single-source
  const removedFallback = merge(baseWithHidden, {
    ...visible,
    source:draftEdit.source,
    triggers:undefined,
  });
  assert.equal(removedFallback.triggers, undefined);
});
