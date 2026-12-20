import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "kl-schedule-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, engine };
}

const base = { title: "核对", text: "核对 {{门店}}", startsAt: Date.now() + 3600000, cadence: "daily", timeZone: "Asia/Shanghai",
  useSavedPrompt: true, variableValues: { 门店: "乙店" } };
test("Saved shortcut bindings resolve once at run time, with no live shortcut text prepended", t => {
  const { store, engine } = fixture(t);
  const provider = store.workspace.upsertProvider({ id: "rt:fake", kind: "cli_process", name: "Mock", preset: "codex",
    command: process.execPath, args: [], available: true, enabled: true, config: { model: "mock" } });
  const agent = engine.handle("agent_upsert", { name: "检查伙伴", description: "核对", runtimeProviderId: provider.id });
  const prompts = [];
  engine.startExternalRun = input => prompts.push(input.text);
  assert.throws(() => engine.handle("schedule_create", { ...base, variableValues: {} }), /门店/);
  assert.throws(() => engine.handle("schedule_create", { ...base, text: "{{toolOutput}}" }), /小工具/);
  const created = engine.handle("schedule_create", { ...base, playbookId: "old", targetAgentId: agent.id });
  assert.equal(created.playbookId, "old");
  engine.handle("schedule_run_now", { scheduleId: created.id });
  assert.deepEqual(prompts, ["核对 乙店"]);
});

test("Immediate and timer-created task briefs use resolved variables but no raw tool payload or live shortcut text", t => {
  const { store } = fixture(t);
  const rule = store.createSchedule({ ...base, requestId: "brief", toolId: "sales", toolInputJson: '{"internal":"private-row"}',
    text: "统计 {{门店}} {{date}} {{资料}}", variableValues: { 门店: "西湖店", 资料: "{{toolOutput}}" } });
  const manual = store.runScheduleNow(rule.id);
  assert.match(manual.text, /^统计 西湖店 \d{4}-\d{2}-\d{2} 〔本次小工具结果〕$/);
  assert.ok(store.materializeSchedules(rule.nextAt));
  const history = store.background.scheduleHistory(rule.id);
  assert.equal(history.length, 2);
  for (const item of history) {
    assert.ok(item.text.includes("西湖店"));
    assert.doesNotMatch(item.text, /private-row|\{\{/);
  }
  assert.equal(store.background.schedule(rule.id).text, "统计 {{门店}} {{date}} {{资料}}");
});

test("Failed analysis does not suppress the next unchanged tool output, then a successful analysis does", async t => {
  const { store, engine } = fixture(t);
  const schedule = engine.handle("schedule_create", { ...base, toolId: "sales", toolGateMode: "on_change" });
  store.workspace.getTool = () => ({ title: "销售额" });
  engine.executeRegisteredTool = async () => ({ output: "400" });
  const run = async () => {
    const task = store.runScheduleNow(schedule.id);
    await engine.executeScheduledPipelineTask(task, store.background.schedule(schedule.id), [], task.channelId, { id: "mock" });
    return store.background.task(task.id);
  };
  engine.resolveExternalProviderChain = () => { throw new Error("Missing provider"); };
  assert.equal((await run()).status, "failed");
  assert.equal(store.background.schedule(schedule.id).lastToolOutputHash, undefined);
  engine.resolveExternalProviderChain = () => ({ chain: [{}] });
  const prompts = [];
  let pending;
  engine.startExternalRun = (input, agent, provider, id, options) => {
    prompts.push(input.text);
    pending = options.scheduleOutput;
  };
  const first = await run();
  engine.handleAutomationTaskFinished(first.id, "failed", "模型未返回", pending);
  assert.equal(store.background.schedule(schedule.id).lastToolOutputHash, undefined);
  const second = await run();
  assert.ok(pending.hash);
  assert.match(prompts[1], /乙店[\s\S]*400/);
  engine.handleAutomationTaskFinished(second.id, "completed", "已核对", pending);
  assert.equal(store.background.schedule(schedule.id).lastToolOutputHash, pending.hash);
  assert.equal((await run()).status, "completed");
  assert.equal(prompts.length, 2);
});

test("An incomplete imported rule cannot be enabled or manually run; partial edits retain missing fields", t => {
  const { store, engine } = fixture(t);
  const schedule = store.createSchedule({ ...base, requestId: "pending", setupRequired: ["tool","input"] });
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.nextAt, undefined);
  const edit = patch => engine.handle("schedule_update", { ...base, scheduleId: schedule.id, ...patch });
  assert.deepEqual(edit({ title: "新名字" }).setupRequired, ["tool", "input"]);
  assert.throws(() => edit({ setupRequired: [] }), /小工具/);
  assert.throws(() => store.runScheduleNow(schedule.id), /配置/);
  assert.throws(() => store.setScheduleEnabled(schedule.id, true), /配置/);
  assert.equal(edit({ toolId: "tool", toolInputJson: '{"file":"乙"}', setupRequired: [] }).enabled, false);
  store.setScheduleEnabled(schedule.id, true);
  assert.equal(store.background.schedule(schedule.id).enabled, true);
});

test("Omitted fields keep existing settings; explicit removals clear both persisted bindings and old comparison data", t => {
  const { store, engine } = fixture(t);
  const s = engine.handle("schedule_create", { ...base, playbookId: "play", toolId: "tool", toolInputJson: '{"price":2}',
    toolGateMode: "on_change", notifyConnectorBindingId: "binding", notifyExternalChatId: "chat", onlyNotifyOnChange: true });
  store.background.recordScheduleToolOutputHash(s.id, "toolhash", false, Date.now());
  store.background.recordScheduleResultFingerprint(s.id, "result", false, Date.now());
  const edit = patch => engine.handle("schedule_update", { ...base, scheduleId: s.id, ...patch });
  const same = edit({ title: "测试" });
  assert.equal(same.toolId, "tool");
  assert.equal(same.lastToolOutputHash, "toolhash");
  assert.equal(same.lastResultHash, "result");
  const cleared = edit({ playbookId: "", toolId: "", toolInputJson: "", toolGateMode: "always",
    notifyConnectorBindingId: "", notifyExternalChatId: "", onlyNotifyOnChange: false });
  for (const k of ["playbookId","toolId","toolInputJson","notifyConnectorBindingId","notifyExternalChatId","onlyNotifyOnChange",
    "lastResultHash","lastToolOutputHash"]) assert.equal(cleared[k], undefined, k);
});

test("Schedule handoffs save paused and cannot silently edit a changed or activated rule", t => {
  const { engine, store } = fixture(t);
  const s = engine.handle("schedule_create", { ...base, startPaused: true });
  assert.equal(s.enabled, false);
  const edit = patch => engine.handle("schedule_update", { ...base, scheduleId: s.id, pausedRevision: s.updatedAt, ...patch });
  assert.throws(() => edit({ pausedRevision: s.updatedAt - 1 }), /变化/);
  assert.throws(() => edit({ orgId: "different" }), /变化/);
  const saved = edit({ title: "库存" });
  assert.equal(saved.enabled, false);
  engine.handle("schedule_set_enabled", { scheduleId: s.id, enabled: true });
  assert.throws(() => edit({ pausedRevision: store.background.schedule(s.id).updatedAt }), /变化/);
  assert.equal(store.background.schedule(s.id).title, "库存");
});
