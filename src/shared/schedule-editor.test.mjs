import test from "node:test";
import assert from "node:assert/strict";
import { initialToolDraft, scheduleEditorState, scheduleEditText, scheduleDestinations, toolScheduleOptions } from "./schedule-editor.ts";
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
test("A setup issue points to the first unfilled control and never counts an invalid form twice", () => {
  const args = { text: prompt, toolId: tool.id, tool, draft: initialToolDraft(tool), variables: { 资料: "{{toolOutput}}" }, imported: ["input"] };
  const invalid = scheduleEditorState(args);
  assert.deepEqual(invalid.issues.map(i => i.target), ["sched-input-0", "sched-value-0"]);
  const draft = initialToolDraft(tool, '{"file":"archive","limit":1.2}');
  assert.equal(scheduleEditorState({ ...args, draft }).issues[0].target, "sched-input-1");
  const valid = scheduleEditorState({ ...args, draft: initialToolDraft(tool, '{"file":"archive"}'),
    variables: { 门店: "杭州", 资料: "{{toolOutput}}" }, imported: [] });
  assert.deepEqual(valid.issues, []);
  assert.equal(valid.requiresTool, true);
  const missing = scheduleEditorState({ ...args, tool: undefined, toolId: "" });
  assert.equal(missing.issues[0].target, "sched-tool");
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

test("A tool can prefill its own paused pack rule without overwriting a different local configuration", () => {
  const rule = { id: "one", enabled: false, toolId: "tool:stock", orgId: "west", setupRequired: ["input"], packRuleId: "pack" };
  const options = rules => toolScheduleOptions(rules, "west", rule.toolId, { snapshot: "西湖" });
  const other = [{ orgId: "east" }, { orgId: undefined }, { toolId: "other" }, { packRuleId: undefined },
    { setupRequired: ["agent"] }, { enabled: true }, { toolInputJson: "invalid" }, { toolInputJson: '{"snapshot":"东湖"}' },
    { toolInputJson: '{"snapshot":"西湖","text":"abc"}' }].map(change => ({ ...rule, ...change }));
  assert.deepEqual(options(other).choices, []);
  assert.deepEqual(options([...other, rule]).choices, [rule]);
  const second = { ...rule, id: "two" };
  assert.deepEqual(options([rule, second]).choices, [rule, second]);
  const saved = { ...second, toolInputJson: '{ "snapshot": "西湖" }', setupRequired: [] };
  assert.deepEqual(options([rule, saved]).choices, [saved]);
  const active = { ...saved, enabled: true };
  assert.deepEqual(options([rule, active]), { active, choices: [] });
});

test("a tool with mutually exclusive inputs only submits the selected source, retaining drafts on switch", () => {
  const tool = { id: "store", enabled: true, inputSchema: {
    type: "object", properties: { snapshot: { type: "string" }, source: { type: "string" } },
    oneOf: [{ required: ["source"] }, { required: ["snapshot"] }],
  } };
  const draft = initialToolDraft(tool, '{"snapshot":"昨天"}');
  const model = () => scheduleEditorState({ text: "", toolId: tool.id, tool, draft, variables: {} });
  assert.equal(model().fields[0].name, "snapshot");
  draft.inputField = "source";
  assert.equal(model().issues[0].target, "sched-input-0");
  draft.values.source = "每日订货";
  assert.deepEqual(JSON.parse(model().input), { source: "每日订货" });
  draft.inputField = "snapshot";
  assert.deepEqual(JSON.parse(model().input), { snapshot: "昨天" });
});
