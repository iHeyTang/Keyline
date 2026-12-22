import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-usage-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const task = (title, taskKind = "matter", parentTaskId) => store.createBackgroundTask({
    requestId: crypto.randomUUID(), title, text: title, taskKind, parentTaskId,
    channelId: DEFAULT_CHANNEL_ID, assigneeAgentId: "agent:coder",
  });
  const start = (task, agentId = "agent:coder") => store.begin({
    requestId: crypto.randomUUID(), text: task.text, agentId, channelId: DEFAULT_CHANNEL_ID,
  }, task.text, task.id).id;
  return { store, task, start, onCleanup };
}

test("matter duration merges parallel runs after subtracting approvals, skipping idle and queued time", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, task, start } = fixture(t);
  const root = task("主任务");
  start(task("同时运行的另一项任务"));
  t.mock.timers.tick(30_000);
  const lead = start(root);
  t.mock.timers.tick(3_000);
  const approval = store.workspace.createApproval({
    taskId: root.id, runId: lead, channelId: DEFAULT_CHANNEL_ID,
    agentId: "agent:coder", actionKind: "plan_approval", title: "确认方案",
  });
  t.mock.timers.tick(2_000);
  assert.equal(store.getMatterUsage(root.id).durationMs, 3_000);
  const child = start(task("并行开发", "subtask", root.id), "agent:coordinator");
  t.mock.timers.tick(3_000);
  store.workspace.resolveApproval(approval.id, "approved");
  t.mock.timers.tick(1_000);
  store.finish(child, "completed");
  t.mock.timers.tick(1_000);
  store.finish(lead, "completed");
  // Lead [0,3] and [8,10] plus child [5,9] cover [0,3] and [5,10].
  const followup = task("追问", "followup", root.id);
  t.mock.timers.tick(10_000);
  const first = start(followup);
  store.event(first, "run_usage", { inputTokens: 7, outputTokens: 3 });
  const live = store.getMatterUsage(root.id, Date.now() + 5_000);
  assert.equal(live.running, true);
  assert.equal(live.durationMs, 13_000);
  assert.equal(live.totalTokens, 10);
  t.mock.timers.tick(5_000);
  store.finish(first, "stopped");
  store.retryBackgroundTask(followup.id);
  t.mock.timers.tick(60_000);
  const retry = start(followup);
  t.mock.timers.tick(2_000);
  store.finish(retry, "completed");
  const done = store.getMatterUsage(root.id);
  assert.equal(done.running, false);
  assert.equal(done.durationMs, 15_000);
});

test("matter_usage counts each attempt once, prefers reported ledger tokens and falls back to usage snapshots", async (t) => {
  const { store, task, start, onCleanup } = fixture(t);
  const root = task("实现功能");
  const first = start(root);
  store.event(first, "started", { provider: "rt:codex" });
  store.event(first, "run_usage", { inputTokens: 12, outputTokens: 3 });
  store.finish(first, "failed");
  const entry = {
    runId: first, rootTaskId: root.id, agentId: "agent:coder", providerId: "rt:codex",
    inputTokens: 120, outputTokens: 30,
  };
  store.workspace.recordUsageLedger(entry);
  store.workspace.recordUsageLedger(entry);
  store.retryBackgroundTask(root.id);
  const retry = start(root);
  store.event(retry, "started", { provider: "rt:codex" });
  store.event(retry, "runtime_failover", { fromProviderId: "rt:codex", toProviderId: "rt:claude" });
  store.event(retry, "run_usage", { inputTokens: 10, outputTokens: 2 });
  store.event(retry, "run_usage", { inputTokens: 10, outputTokens: 40, reasoningTokens: 5 });
  store.finish(retry, "completed");
  const child = start(task("验收", "review", root.id), "agent:coordinator");
  store.event(child, "started", { provider: "rt:codex" });
  store.event(child, "run_usage", { inputTokens: 95, cachedInputTokens: 40, outputTokens: 5 });
  store.finish(child, "completed");
  store.workspace.recordUsageLedger({
    runId: child, rootTaskId: root.id, agentId: "agent:coordinator", providerId: "rt:codex",
    inputTokens: 0, outputTokens: 0,
  });
  const missing = start(task("引擎未上报", "followup", root.id));
  store.finish(missing, "completed");
  const other = task("其他任务");
  const unrelated = start(other);
  store.event(unrelated, "run_usage", { inputTokens: 9_999 });
  store.finish(unrelated, "completed");
  store.workspace.recordUsageLedger({ ...entry, rootTaskId: other.id, runId: unrelated });

  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const usage = await engine.handle("matter_usage", { taskId: root.id });
  assert.equal(usage.unreportedRuns, 1);
  assert.equal(usage.totalTokens, 300);
  assert.equal(usage.byProvider.length, 2);
  assert.equal(usage.byAgent.length, 2);
  const tokensById = (rows) => Object.fromEntries(rows.map(({ id, tokens }) => [id, tokens]));
  assert.deepEqual(tokensById(usage.byProvider), { "rt:codex": 250, "rt:claude": 50 });
  assert.deepEqual(tokensById(usage.byAgent), { "agent:coder": 200, "agent:coordinator": 100 });
});

test("a queued matter has no elapsed time and no missing reports before its first run", (t) => {
  const { store, task } = fixture(t);
  const root = task("排队中");
  const usage = store.getMatterUsage(root.id, Date.now() + 60_000);
  assert.equal(usage.durationMs, 0);
  assert.equal(usage.running, false);
  assert.equal(usage.totalTokens, 0);
  assert.equal(usage.unreportedRuns, 0);
});

test("time between a crash and restart is excluded, while a final ledger preserves a clean interruption", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, task, start } = fixture(t);
  const root = task("中断时间");
  const runId = start(root);
  t.mock.timers.tick(2_000);
  store.event(runId, "run_usage", { inputTokens: 99 });
  t.mock.timers.tick(60_000);
  store.finish(runId, "interrupted");
  assert.equal(store.getMatterUsage(root.id).durationMs, 2_000);
  store.workspace.recordUsageLedger({ rootTaskId: root.id, runId, durationMs: 62_000, inputTokens: 99 });
  assert.equal(store.getMatterUsage(root.id).durationMs, 62_000);
});

test("ledger-only history includes independent reports and resolves names without loading runtime configuration", (t) => {
  const { store, task } = fixture(t);
  const rootTaskId = task("历史任务").id;
  const provider = store.workspace.upsertProvider({ name: "Codex", kind: "cli_process", command: "codex" });
  const entry = { rootTaskId, agentId: "agent:coder", providerId: provider.id, durationMs: 2000 };
  store.workspace.recordUsageLedger({ ...entry, inputTokens: 400 }, 4000);
  store.workspace.recordUsageLedger({ ...entry, outputTokens: 100 }, 5000);
  const usage = store.getMatterUsage(rootTaskId);
  assert.equal(usage.durationMs, 3000);
  assert.deepEqual(usage.byProvider, [{ id: provider.id, name: "Codex", tokens: 500 }]);
  assert.deepEqual(usage.byAgent, [{ id: "agent:coder", name: "研发工程师", tokens: 500 }]);
});
