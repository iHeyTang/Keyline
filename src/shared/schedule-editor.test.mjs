import test from "node:test";
import assert from "node:assert/strict";
import { initialToolDraft, scheduleEditorState, scheduleEditText, scheduleDestinations } from "./schedule-editor.ts";
import { renderSchedulePrompt } from "../../packages/agent/schedule-config.ts";

const tool = {
  id: "catalog", title: "检查目录", enabled: true,
  inputSchema: { type: "object", properties: {
    file: { type: "string", title: "目录路径" }, limit: { type: "integer" },
    tags: { type: "array" }, active: { type: "boolean" }, date: { type: "string" },
  }, required: ["file"] },
};
const prompt = "核对 {{门店}} 和 {{资料}}，截止 {{date}}";
test("Schedule push targets resolve unambiguous old endpoints only and exclude disabled or read-only bindings", () => {
  const ep = { id: "team" };
  const binding = { endpointId: ep.id, id: "default", agentId: "alice", enabled: true };
  const destinations = (...extra) => scheduleDestinations([ep], [{ binding }, ...extra.map(patch => ({ binding: { ...binding, ...patch } }))]);
  assert.equal(destinations()[0].legacyId, ep.id);
  const multiple = destinations({ id: "second", agentId: "bob" }, { id: "off", enabled: false }, { id: "read", outboundPolicy: "read_only" });
  assert.deepEqual(multiple.map(d => d.id), ["default", "second"]);
  assert.ok(!multiple.some(d => d.legacyId === ep.id));
  assert.equal(scheduleDestinations([ep], [])[0].id, ep.id);
  assert.deepEqual(scheduleDestinations([], [{ binding }]), []);
});
test("Schema form validates a local binding without running a tool, and preserves typed inputs", () => {
  const draft = initialToolDraft(tool, '{"file":"my path","tags":["a","b"],"active":true,"limit":5,"extra":42}');
  assert.ok(draft.hasExtra);
  assert.deepEqual(JSON.parse(draft.raw), { extra: 42 });
  const args = { text: prompt, toolId: "catalog", tool, draft, variables: { 门店: "东区门店", 资料: "{{toolOutput}}", 不再使用: "旧" } };
  const state = scheduleEditorState(args);
  assert.deepEqual(state.issues, []);
  assert.deepEqual(state.keys, ["门店", "资料"]);
  assert.deepEqual(state.variableValues, { 门店: "东区门店", 资料: "{{toolOutput}}" });
  assert.deepEqual(JSON.parse(state.input), { file: "my path", tags: ["a","b"], active: true, limit: 5, extra: 42 });
  assert.equal(state.fields.some(f => f.name === "date"), false);
  assert.deepEqual(state, scheduleEditorState(args));
  assert.ok(scheduleEditorState({ ...args, draft: initialToolDraft(tool) }).issues.length);
  assert.ok(scheduleEditorState({ ...args, variables: {} }).issues.length);
  assert.ok(scheduleEditorState({ ...args, toolId: "", tool: undefined }).issues.length);
  assert.ok(scheduleEditorState({ ...args, tool: { ...tool, enabled: false } }).issues.length);
});
test("Toggling a tool, replacing malformed JSON and filling an imported source", () => {
  const args = { text: "", variables: {}, toolId: "custom", tool: { ...tool, inputSchema: {} }, imported: ["input"] };
  const state = raw => scheduleEditorState({ ...args, draft: { raw, values: {} } });
  for (const raw of ["", "[]", "{}", "wrong", '{"key":"'+ "大".repeat(16000) +'"}']) assert.ok(state(raw).issues.length);
  assert.deepEqual(state('{"shop":"乙"}').issues, []);
  assert.deepEqual(scheduleEditorState({ text: "分析", variables: {}, toolId: "", draft: initialToolDraft() }).issues, []);
});
test("A saved schedule keeps its original prompt after the shortcut is edited", () => {
  assert.equal(scheduleEditText({ useSavedPrompt: true, playbookId: "p", text: "原文" }, "已改"), "原文");
  assert.equal(scheduleEditText({ playbookId: "p", text: "附加" }, "原文"), "原文\n\n附加");
  assert.equal(scheduleEditText({ playbookId: "p", text: "原文" }, "原文"), "原文");
  const out = renderSchedulePrompt(prompt, { 门店: "乙店{{date}}", 资料: "{{toolOutput}}" }, { date: "今天", toolOutput: "{{门店}} 400" });
  assert.equal(out.text, "核对 乙店{{date}} 和 {{门店}} 400，截止 今天");
  assert.ok(out.usedKeys.has("tooloutput"));
});
