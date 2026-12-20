import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

const brief = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";
const sample = JSON.stringify({ name: "闪豆", roleTitle: "日常小助手", description: "简单事务和文本处理。", systemPrompt: "你是闪豆，协助用户独立处理简单小任务。" });
const catalog = { providerId: KEYLINE_RUNTIME_ID, source: "builtin_catalog", models: [
  { id: "sample-default", displayName: "Sample" }, { id: "sample-alternative", displayName: "Alternative" },
], configuredDefault: "sample-default" };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-creation-"));
  const store = new AgentStore(dir);
  const orgId = store.workspace.upsertOrganization({ name: "演示组织" }).id;
  store.workspace.setActiveOrganizationId(orgId);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  const stages = [];
  const publish = engine.partnerCreation.host.publish;
  engine.partnerCreation.host.publish = task => {
    stages.push(task.partnerCreation.phase);
    publish(task);
  };
  const quota = async () => ({ modelCatalog: catalog, windows: [{ status: "ok" }] });
  engine.keylineAI.quota = quota;
  engine.completeQuickExternalTextDetailed = async () => ({ text: sample, providerName: "草稿测试引擎" });
  let closed = false;
  function close() {
    if (!closed) { engine.close(); store.close(); closed = true; }
  }
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }); });
  const start = (params = {}) => engine.handle("partner_creation_start", { orgId, brief, requestId: "partner-test", ...params }).task;
  const action = (task, action, extra = {}) => engine.handle("partner_creation_action", {
    taskId: task.id, revision: task.partnerCreation.revision, action, ...extra,
  }).then(m => m.task);
  async function wait(task, phase) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const current = store.background.task(task.id);
      if (current.partnerCreation?.phase === phase) return current;
      await delay(10);
    }
    const state = store.background.task(task.id).partnerCreation;
    assert.fail("expected " + phase + ", got " + state.phase + " / " + state.issue);
  }
  return { dir, store, orgId, engine, stages, quota, close, start, action, wait };
}

test("host-only matter accepts the screenshot brief in an empty organization; only confirmation writes and replay is idempotent", async t => {
  const { store, orgId, engine, start, wait, action, stages, close, dir } = setup(t);
  assert.equal(store.workspace.listAgents(false, orgId).length, 0);
  const initial = start();
  assert.equal(initial.partnerCreation.phase, "analyzing");
  assert.equal(start().id, initial.id);
  assert.equal(store.nextBackgroundTask(), undefined);
  assert.equal(store.listMatters({ orgId })[0].interactionState, "in_progress");
  const task = await wait(initial, "draft");
  const state = task.partnerCreation;
  assert.deepEqual(stages, ["analyzing", "checking_engine", "generating", "checking_draft", "draft"]);
  assert.equal(state.isFirstPartner, true);
  assert.equal(state.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(state.runtimeSource, "explicit");
  assert.equal(state.generatorName, "草稿测试引擎");
  assert.equal(state.draft.usedAi, true);
  assert.notEqual(state.draft.name, "专属伙伴");
  assert.notEqual(state.draft.description, brief);
  assert.equal(state.draft.workspacePolicy, "isolated_dir");
  assert.equal(store.workspace.listAgents(false, orgId).length, 0);
  assert.equal(store.listMatters({ orgId })[0].interactionState, "needs_review");
  assert.equal(engine.handle("matter_xray", { taskId: task.id }).matter.task.partnerCreation.revision, state.revision);
  for (const method of ["matter_stop_turn", "background_stop", "matter_instruct", "matter_set_disposition", "matter_retry_with_runtime", "background_retry", "subtask_skip"]) {
    assert.throws(() => engine.handle(method, { taskId: task.id, disposition: "closed", instruction: "帮我执行" }));
  }
  assert.throws(() => store.createBackgroundTask({ requestId: "no-child", rootTaskId: task.id, parentTaskId: task.id, title: "never", text: "never" }));
  const edited = await action(task, "update", { draft: { name: "豆丁", description: "整理简单待办" } });
  assert.match(edited.partnerCreation.draft.systemPrompt, /整理简单待办/);
  await assert.rejects(action(task, "confirm"), /已更新/);
  const [a, b] = await Promise.allSettled([action(edited, "confirm"), action(edited, "confirm")]);
  assert.equal(a.status, "fulfilled");
  assert.equal(a.value.partnerCreation.phase, "saved", a.value.partnerCreation.issue);
  assert.ok(b.status === "rejected" || b.value.partnerCreation.phase === "saved");
  const replay = await action(edited, "confirm");
  assert.equal(replay.partnerCreation.savedAgentId, a.value.partnerCreation.savedAgentId);
  assert.equal(store.workspace.listAgents(false, orgId).length, 1);
  const agent = store.workspace.getAgent(replay.partnerCreation.savedAgentId);
  assert.equal(agent.name, "豆丁");
  assert.equal(agent.orgId, orgId);
  assert.equal(agent.isSecretary, true);
  assert.equal(agent.mcpPolicy.partnerAdmin, true);
  assert.equal(agent.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(agent.runtimeOverride?.model, undefined);
  assert.equal(agent.workspacePolicy, "isolated_dir");
  close();
  const reopened = new AgentStore(dir);
  try {
    assert.equal(reopened.getMatterXray(task.id).matter.task.partnerCreation.savedAgentId, agent.id);
    assert.equal(reopened.workspace.getAgent(agent.id).runtimeProviderId, KEYLINE_RUNTIME_ID);
    assert.equal(reopened.nextBackgroundTask(), undefined);
  } finally { reopened.close(); }
});

test("legacy local chat receipts still match sourceRunId without schedule side effects", async t => {
  const { orgId, store, engine, wait, action, close, dir } = setup(t);
  // Recreate the old storage format directly. Current clients never write a local chat turn.
  const start = params => engine.partnerCreation.start({ orgId, requestId: "legacy-chat", ...params }).task;
  const old = store.workspace.upsertAgent({ name: "伙伴一", orgId });
  const channelId = store.workspace.ensureAgentDirectChannel(old).id;
  const data = { channelId, brief: "用 Keyline AI 帮我创建一个伙伴，每天追踪 AI 行业动态与竞品更新，提炼简报" };
  const task = await wait(start(data), "draft");
  assert.equal(start(data).id, task.id);
  const other = store.workspace.upsertOrganization({ name: "另一组织" }).id;
  assert.throws(() => start({ ...data, requestId: "wrong-org", orgId: other }), /不属于/);
  assert.equal(task.partnerCreation.isFirstPartner, false);
  const snapshot = store.snapshot(undefined, channelId);
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.runs[0].id, task.sourceRunId);
  assert.equal(snapshot.runs[0].status, "completed");
  assert.equal(snapshot.messages.find(m => m.role === "user").text, data.brief);
  assert.equal(snapshot.messages.filter(m => m.role === "assistant").length, 1);
  assert.equal(snapshot.tasks[0].partnerCreation.phase, "draft");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM task_schedules").get().n, 0);
  await action(task, "cancel");
  close();
  const reopened = new AgentStore(dir);
  try {
    assert.equal(reopened.snapshot(undefined, channelId).runs[0].id, task.sourceRunId);
    assert.equal(reopened.listMatters({ orgId })[0].task.partnerCreation.phase, "cancelled");
  } finally { reopened.close(); }
});

test("cannot bypass login, quota exhaustion or removal of a selected Keyline model, even if another CLI is ready", async t => {
  const { engine, start, wait, action, quota, store, orgId } = setup(t);
  store.workspace.upsertProvider({ id: "rt:codex", preset: "codex", kind: "cli_process", command: "codex", name: "Codex", available: true });
  engine.keylineAI.quota = async () => ({ windows: [], note: "请登录 Keyline" });
  const blocked = await wait(start({ brief: "用 Keyline AI，模型 sample-alternative，处理日常事务" }), "blocked");
  assert.equal(blocked.partnerCreation.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.match(blocked.partnerCreation.issue, /登录/);
  await assert.rejects(action(blocked, "confirm"));
  engine.keylineAI.quota = quota;
  const ready = await wait(await action(blocked, "retry"), "draft");
  assert.equal(ready.partnerCreation.model, "sample-alternative");
  engine.keylineAI.quota = async () => ({ modelCatalog: { ...catalog, models: [catalog.models[0]] }, windows: [] });
  const stale = await action(ready, "confirm");
  assert.equal(stale.partnerCreation.phase, "blocked");
  assert.equal(stale.partnerCreation.draft.name, ready.partnerCreation.draft.name);
  assert.equal(store.workspace.listAgents(false, orgId).length, 0);
  engine.keylineAI.quota = async () => ({ modelCatalog: catalog, windows: [{status:"limit_reached"}] });
  const limit = await wait(await action(stale, "retry"), "blocked");
  assert.match(limit.partnerCreation.issue, /额度/);
  engine.keylineAI.quota = quota;
  const revised = await wait(await action(limit, "retry"), "draft");
  const saved = await action(revised, "confirm");
  assert.equal(store.workspace.getAgent(saved.partnerCreation.savedAgentId).runtimeOverride.model, "sample-alternative");
});

test("an unavailable requested model remains explicit through a retry; only changing the model leaves the draft untouched", async t => {
  const { engine, start, wait, action } = setup(t);
  const blocked = await wait(start({ brief: "用 Keyline AI，模型 unknown-sample，处理日常事务" }), "blocked");
  const again = await wait(await action(blocked, "retry"), "blocked");
  assert.equal(again.partnerCreation.model, "unknown-sample");
  const ready = await wait(await action(again, "update", { runtimeProviderId: KEYLINE_RUNTIME_ID }), "draft");
  const edited = await action(ready, "update", { draft: { name: "豆丁", description: "整理简单待办" } });
  let calls = 0;
  engine.completeQuickExternalTextDetailed = async () => {
    calls++;
    return { text: sample, providerName: "另一生成引擎" };
  };
  const next = await action(edited, "refine", { instruction: "改用 Keyline AI，模型 sample-alternative" });
  assert.equal(next.partnerCreation.phase, "draft");
  assert.equal(next.partnerCreation.model, "sample-alternative");
  assert.equal(calls, 0);
  assert.deepEqual(next.partnerCreation.draft, edited.partnerCreation.draft);
  assert.equal(next.partnerCreation.startedAt, edited.partnerCreation.startedAt);
  assert.equal(next.partnerCreation.finishedAt, edited.partnerCreation.finishedAt);
  const refined = await wait(await action(next, "refine", { instruction: "以后回复只给三句话" }), "draft");
  assert.equal(calls, 1);
  assert.equal(refined.partnerCreation.draft.name, "豆丁");
  assert.match(refined.partnerCreation.draft.systemPrompt, /豆丁/);
  assert.doesNotMatch(refined.partnerCreation.draft.systemPrompt, /闪豆/);
  assert.equal(refined.partnerCreation.model, "sample-alternative");
  assert.equal(refined.partnerCreation.generatorName, "另一生成引擎");
});

test("the task thread retains each accepted refinement exactly once across retries, confirmation and reopening", async t => {
  const { engine, start, wait, action, close, dir } = setup(t);
  const first = await wait(start(), "draft");
  const changeEngine = { instruction: "改用 Keyline AI，模型 sample-alternative" };
  const next = await action(first, "refine", changeEngine);
  await assert.rejects(action(first, "refine", changeEngine), /已更新/);
  assert.equal(next.partnerCreation.instruction, undefined);
  assert.deepEqual(next.partnerCreation.instructions.map(item => item.text), [changeEngine.instruction]);
  const edit = { instruction: "名字换一个，其他不动" };
  const check = engine.partnerCreation.host.checkRuntime;
  engine.partnerCreation.host.checkRuntime = async () => { throw new Error("offline"); };
  const blocked = await wait(await action(next, "refine", edit), "blocked");
  const history = blocked.partnerCreation.instructions;
  assert.deepEqual(history.map(item => item.text), [changeEngine.instruction, edit.instruction]);
  assert.ok(history.every(item => item.id && item.at >= first.createdAt));
  assert.notEqual(history[0].id, history[1].id);
  engine.partnerCreation.host.checkRuntime = check;
  const retried = await wait(await action(blocked, "retry"), "draft");
  assert.equal(retried.partnerCreation.instruction, undefined);
  assert.deepEqual(retried.partnerCreation.instructions, history);
  const saved = await action(retried, "confirm");
  assert.equal(saved.partnerCreation.phase, "saved");
  assert.deepEqual(saved.partnerCreation.instructions, history);
  close();
  const reopened = new AgentStore(dir);
  try {
    const restored = reopened.getMatterXray(first.id).matter.task;
    assert.equal(restored.text, brief);
    assert.deepEqual(restored.partnerCreation.instructions, history);
  } finally { reopened.close(); }
});

test("a failed or stalled runtime check during confirmation returns to a retryable card without writing", async t => {
  const { engine, start, wait, action, store, orgId } = setup(t);
  const draft = await wait(start(), "draft");
  const host = engine.partnerCreation.host;
  const check = host.checkRuntime;
  host.checkRuntime = async () => { throw new Error("offline"); };
  const blocked = await action(draft, "confirm");
  assert.equal(blocked.partnerCreation.phase, "blocked");
  assert.match(blocked.partnerCreation.issue, /重试/);
  assert.deepEqual(blocked.partnerCreation.draft, draft.partnerCreation.draft);
  host.checkRuntime = check;
  const ready = await action(blocked, "retry");
  host.timeoutMs = 25;
  host.checkRuntime = () => new Promise(() => {});
  const waiting = action(ready, "confirm");
  const expired = await wait(ready, "blocked");
  await waiting;
  assert.equal(store.workspace.listAgents(false, orgId).length, 0);
  host.checkRuntime = check;
  const saved = await action(await action(expired, "retry"), "confirm");
  assert.equal(saved.partnerCreation.phase, "saved");
});

test("save and verified receipt are atomic even if the persisted runtime differs", async t => {
  const { start, wait, action, store, orgId } = setup(t);
  const draft = await wait(start(), "draft");
  const write = store.workspace.upsertAgent.bind(store.workspace);
  store.workspace.upsertAgent = input => write({ ...input, runtimeOverride: { model: "unexpected" } });
  const rejected = await action(draft, "confirm");
  assert.equal(rejected.partnerCreation.phase, "draft");
  assert.match(rejected.partnerCreation.issue, /核对失败/);
  assert.equal(store.workspace.listAgents(false, orgId).length, 0);
  store.workspace.upsertAgent = write;
  const saved = await action(rejected, "confirm");
  const agent = store.workspace.getAgent(saved.partnerCreation.savedAgentId);
  assert.equal(saved.partnerCreation.runtimeProviderId, agent.runtimeProviderId);
  assert.equal(saved.partnerCreation.model, agent.runtimeOverride?.model);
  assert.equal(saved.partnerCreation.draft.name, agent.name);
  assert.equal(saved.partnerCreation.draft.systemPrompt, agent.systemPrompt);
});

test("timeout and malformed output require explicit fallback; cancellation suppresses a late model result", async t => {
  const { engine, start, wait, action, store, orgId } = setup(t);
  engine.partnerCreation.host.timeoutMs = 25;
  engine.completeQuickExternalTextDetailed = () => new Promise(() => {});
  const timeout = await wait(start(), "failed");
  assert.match(timeout.partnerCreation.issue, /超时/);
  assert.equal(timeout.partnerCreation.canUseLocal, true);
  engine.completeQuickExternalTextDetailed = async () => ({ text: "{}" });
  const invalid = await wait(await action(timeout, "retry"), "failed");
  assert.match(invalid.partnerCreation.issue, /不完整/);
  const local = await wait(await action(invalid, "use_local"), "draft");
  assert.equal(local.partnerCreation.draft.usedAi, false);
  assert.equal(local.partnerCreation.runtimeProviderId, KEYLINE_RUNTIME_ID);
  let resume;
  engine.completeQuickExternalTextDetailed = () => new Promise(resolve => { resume = resolve; });
  const task = await wait(start({ requestId: "other" }), "generating");
  await action(task, "cancel");
  resume({ text: sample });
  await delay(40);
  assert.equal(store.background.task(task.id).partnerCreation.phase, "cancelled");
  assert.equal(store.workspace.listAgents(false, orgId).length, 0);
});

test("a host task interrupted during generation never enters the agent recovery queue", async t => {
  const { engine, start, wait, close, dir } = setup(t);
  engine.completeQuickExternalTextDetailed = () => new Promise(() => {});
  const task = await wait(start(), "generating");
  close();
  const reopened = new AgentStore(dir);
  try {
    const result = reopened.background.task(task.id);
    assert.equal(result.partnerCreation.phase, "failed");
    assert.match(result.partnerCreation.issue, /中断/);
    assert.equal(result.disposition, "needs_action");
    assert.equal(reopened.nextBackgroundTask(), undefined);
    assert.deepEqual(reopened.queuedBackgroundTasks(), []);
  } finally { reopened.close(); }
});
