import assert from "node:assert/strict";
import test from "node:test";
import { addInstructions, changedLines, resolveShortcutReuse } from "./proactive-revision.ts";

test("only selected, distinct instructions are added above the material", () => {
  const before = "整理会议纪要。\n- 列出负责人。\n{{input}}";
  const after = addInstructions(before, ["", "列出负责人", "标注期限。", "标注期限"]);
  assert.equal(after, "整理会议纪要。\n- 列出负责人。\n标注期限。\n{{input}}");
  assert.deepEqual(changedLines(before, after), { added:"标注期限。", removed:"", unchanged:3 });
  assert.deepEqual(changedLines(after, before), { added:"", removed:"标注期限。", unchanged:3 });
  assert.equal(addInstructions(before, []), before);
  assert.equal(addInstructions("", ["写作时不用感叹号"]), "写作时不用感叹号");
  assert.deepEqual(changedLines("上\n旧\n下","上\n新\n下"), {added:"新",removed:"旧",unchanged:2});
});

test("reuse borrows the task's partner and project, preserves explicit routing and never falls back to another chat", () => {
  const source = { orgId:"org", agentId:"owner", projectId:"north" };
  const agents = ["owner","other"].map(id => ({ id, orgId:"org", name:id }));
  const state = { activeOrgId:"org", agents, projects:[{id:"north",name:"北山",orgId:"org",defaultAgentId:"other"}] };
  const original = Object.freeze({ id:"x", kind:"agent_prompt" });
  const scoped = resolveShortcutReuse(original, source, state);
  assert.equal(scoped.playbook.agentId,"owner");
  assert.equal(scoped.playbook.projectId,"north");
  assert.equal(scoped.destination.project,"北山");
  assert.equal(original.projectId,undefined);
  assert.equal(resolveShortcutReuse({...original,agentId:"other"},source,state).playbook.agentId,"other");
  assert.equal(resolveShortcutReuse({...original,projectId:"south"},source,state),undefined);
  assert.equal(resolveShortcutReuse(original,source,{...state,agents:agents.slice(1)}),undefined);
  assert.equal(resolveShortcutReuse(original,source,{...state,projects:[]}),undefined);
  assert.equal(resolveShortcutReuse(original,source,{...state,activeOrgId:"other"}),undefined);
});
