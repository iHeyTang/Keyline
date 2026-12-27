import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { computeTasksNavBadgeSummary } from "../../src/shared/matter-disposition.ts";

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

test("task navigation folds ordinary timer reports before the workspace limit", t => {
  const { store, engine } = fixture(t);
  const orgId = store.workspace.getActiveOrganizationId();
  const ordinary = store.createBackgroundTask({ orgId, requestId: "ordinary", title: "普通事项", text: "还需查看", matterPhase: "completed" });
  const rule = engine.handle("schedule_create", base);
  const nextOccurrence = () => {
    assert.equal(store.materializeSchedules(store.background.schedule(rule.id).nextAt), true);
    return store.background.scheduleHistory(rule.id, 1)[0];
  };
  const finish = (task, at = task.createdAt + 1) => store.background.updateMatterMeta(task.id, {
    status: "completed", matterPhase: "completed", disposition: "needs_action", lastDeliveredAt: at, finishedAt: at,
  }, at);
  const bundle = () => engine.handle("channel_workspace_bundle", {});
  const ids = () => bundle().matters.map(matter => matter.task.id);

  const first = nextOccurrence();
  finish(first);
  const late = nextOccurrence();
  assert.ok(ids().includes(first.id), "starting a new occurrence leaves the previous report visible");
  const newest = nextOccurrence();
  finish(newest);
  finish(late, newest.createdAt + 60_000);
  assert.ok(ids().includes(newest.id));
  assert.ok(!ids().includes(late.id));
  const ruleBadge = () => computeTasksNavBadgeSummary(bundle().matters.filter(matter => matter.task.scheduleId === rule.id), []);
  assert.equal(ruleBadge().newReplyCount, 1);
  store.markMatterViewed(newest.id, newest.createdAt + 60_001);
  assert.equal(ruleBadge().newReplyCount, 0);
  assert.equal(ruleBadge().total, 1);

  let latest;
  for (let index = 0; index < 82; index++) {
    latest = nextOccurrence();
    finish(latest);
  }
  assert.deepEqual(bundle().matters.filter(matter => matter.task.scheduleId === rule.id).map(matter => matter.task.id), [latest.id]);
  assert.ok(ids().includes(ordinary.id), "schedule history must not consume the workspace limit");
  assert.equal(bundle().inbox.filter(item => item.kind === "matter_completed" && item.matter?.task.scheduleId === rule.id).length, 1);
  assert.equal(store.getMatterXray(first.id).matter.task.id, first.id);
  assert.equal(store.getMatterXray(first.id).matter.disposition, "needs_action");

  store.workspace.sendMail({
    channelId: first.channelId, taskId: first.id, rootTaskId: first.id,
    kind: "boss_instruction", subject: "人工跟进", body: "请解释上一轮结果",
  });
  store.workspace.createApproval({
    channelId: late.channelId, taskId: late.id, rootTaskId: late.id,
    agentId: late.assigneeAgentId, actionKind: "owner_escalation", title: "请核对旧场次",
  });
  store.background.updateMatterMeta(newest.id, { disposition: "waiting" }, latest.createdAt + 1);
  const manual = store.runScheduleNow(rule.id);
  finish(manual);
  const failed = nextOccurrence();
  store.background.updateMatterMeta(failed.id, { status: "failed", matterPhase: "needs_boss", disposition: "needs_action" }, failed.createdAt + 1);
  for (const record of [first, late, newest, latest, manual, failed]) assert.ok(ids().includes(record.id));
  assert.equal(computeTasksNavBadgeSummary(bundle().matters, bundle().inbox).awaitingApprovalCount, 1);
});
test("Saved shortcut bindings resolve once at run time, with no live shortcut text prepended", t => {
  const { store, engine } = fixture(t);
  const provider = store.workspace.upsertProvider({ id: "rt:fake", kind: "cli_process", name: "Mock", preset: "codex",
    command: process.execPath, args: [], available: true, enabled: true, config: { model: "mock" } });
  engine.handle("agent_upsert", { id: "agent:general", slug: "general", name: "检查伙伴", description: "核对", runtimeProviderId: provider.id });
  const prompts = [];
  engine.startExternalRun = input => prompts.push(input.text);
  assert.throws(() => engine.handle("schedule_create", { ...base, variableValues: {} }), /门店/);
  assert.throws(() => engine.handle("schedule_create", { ...base, text: "{{toolOutput}}" }), /小工具/);
  const created = engine.handle("schedule_create", { ...base, playbookId: "old" });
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
