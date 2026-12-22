import test from "node:test";
import assert from "node:assert/strict";
import { rememberToolHandoff, toolPartnerDraftRoute, toolReturnRoute, validToolReturn, incomingDraftAttachments } from "./tool-return.ts";
import { addAgentDraftInput, emptyAgentDraft } from "../panels/agent-draft.ts";
import { composerDraftCache, matterDraftKey, partnerDraftKey } from "../panels/draft-cache.ts";
import { priorScheduleBindings } from "./schedule-editor.ts";

test("The host routes results to the original draft only, never sends or falls through to another workspace", async () => {
  const workspace = { activeOrgId: "shop", channels: [{id:"channel:general"}], matters:[{task:{id:"task:08"}}] };
  const target = toolReturnRoute("task:task:08","shop");
  assert.equal(target.taskId,"task:08");
  assert.equal(target.section,"tasks");
  assert.equal(target.sendImmediately,undefined);
  assert.equal(validToolReturn(target,workspace),true);
  assert.equal(validToolReturn({...target,sendImmediately:true},workspace),false);
  assert.equal(validToolReturn(target,{...workspace,matters:[]}),false);
  const partner = toolReturnRoute("channel:channel:general","shop");
  assert.equal(validToolReturn(partner, workspace),true);
  assert.equal(validToolReturn(partner, {...workspace,activeOrgId:"other"}),false);
  for (const scope of ["","task:", "channel:a\n","keyline://task/new","project:a"]) assert.equal(toolReturnRoute(scope),undefined);
  const key = matterDraftKey(target.taskId);
  const other = partnerDraftKey(partner.channelId);
  const initial = {...emptyAgentDraft(),text:"已有要求",skills:[{id:"abc",name:"check"}]};
  composerDraftCache.set(key,initial);
  composerDraftCache.set(other,{...emptyAgentDraft(),text:"old"});
  let updates = 0;
  const stop = composerDraftCache.subscribe(key, () => updates++);
  const file = incomingDraftAttachments([{id:"1",name:"北京.csv",type:"text/csv",base64:Buffer.from("库存,价格").toString("base64")}]);
  composerDraftCache.update(key, prev => addAgentDraftInput(prev,"结果",file),{immediate:true});
  stop();
  const draft = composerDraftCache.get(key);
  assert.equal(updates,1);
  assert.equal(draft.text,"已有要求\n\n结果");
  assert.deepEqual(draft.skills,initial.skills);
  assert.notEqual(draft.requestId,initial.requestId);
  assert.equal(await draft.attachments[0].file.text(),"库存,价格");
  assert.equal(composerDraftCache.get(other).text,"old");
});

test("Only compatible same-workspace settings can be reused from a prior schedule", () => {
  const prior = { id:"a", createdAt:1, packRuleId:"match", orgId:"org", toolId:"tool-a", projectId:"project",
    toolInputJson:"local", variableValues:{ 门店:"北京",旧字段:"old" }, enabled:true };
  const rule = {...prior,id:"b",createdAt:2,enabled:false,text:"经营 {{门店}}"};
  const candidates = priorScheduleBindings(rule, [prior,rule,{...prior,orgId:"other"},{...prior,packRuleId:"new"}]);
  assert.equal(candidates.length,1);
  assert.deepEqual(candidates[0].variables,{门店:"北京"});
  assert.equal(candidates[0].input,"local");
  assert.equal(priorScheduleBindings({...rule,toolId:"other"},[prior])[0].input,undefined);
});

test("the startup slot and live event cannot insert the same result twice after navigating", () => {
  const recent = [];
  assert.equal(rememberToolHandoff(recent,"abc"),true);
  assert.equal(rememberToolHandoff(recent,"next"),true);
  assert.equal(rememberToolHandoff(recent,"abc"),false);
  for (let i = 0; i < 80; i++) rememberToolHandoff(recent,String(i));
  assert.equal(recent.length,32);
});

test("tool-authored handoffs continue the exact task or open a reviewed task draft", () => {
  const target = toolPartnerDraftRoute("task:existing", "shop");
  assert.deepEqual(target, { section: "tasks", taskId: "existing", toolReturn: true, returnOrgId: "shop" });
  assert.deepEqual(toolPartnerDraftRoute("channel:private", "shop"), { toolNewTask: {}, returnOrgId: "shop" });
  assert.deepEqual(toolPartnerDraftRoute(), { toolNewTask: {} });
});

test("only a main tool workbench can return a result to its selected partner draft", () => {
  const scope = "channel:direct:analytics";
  const target = toolPartnerDraftRoute(scope, "shop", "tool");
  assert.deepEqual(target, { section: "chat", channelId: "direct:analytics", toolReturn: true, returnOrgId: "shop" });
  assert.equal(validToolReturn(target, { activeOrgId: "shop", channels: [{ id: "direct:analytics" }] }), true);
  assert.equal(validToolReturn(target, { activeOrgId: "shop", channels: [{ id: "other" }] }), false);
  const newTask = { toolNewTask: {}, returnOrgId: "shop" };
  for (const placement of [undefined, "task", "tool"]) {
    if (placement !== "tool") assert.deepEqual(toolPartnerDraftRoute(scope, "shop", placement), newTask);
    assert.deepEqual(toolPartnerDraftRoute("task:existing", "shop", placement), toolReturnRoute("task:existing", "shop"));
    for (const missing of [undefined, "channel:", "channel:a\n"]) {
      assert.deepEqual(toolPartnerDraftRoute(missing, "shop", placement), newTask);
    }
  }
});
