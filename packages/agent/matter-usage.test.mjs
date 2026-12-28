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
  const paused = store.getMatterUsage(root.id);
  assert.equal(paused.durationMs, 3_000);
  assert.equal(paused.humanWaitMs, 2_000);
  assert.equal(paused.waitingForHuman, true);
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
  assert.equal(live.waitingForHuman, false);
  assert.equal(live.durationMs, 13_000);
  assert.equal(live.humanWaitMs, 5_000);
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
  assert.equal(done.waitingForHuman, false);
  assert.equal(done.durationMs, 15_000);
  assert.equal(done.humanWaitMs, 5_000);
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
  assert.equal(usage.humanWaitMs, 0);
  assert.equal(usage.running, false);
  assert.equal(usage.waitingForHuman, false);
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
  assert.equal(usage.humanWaitMs, 0);
  assert.equal(usage.waitingForHuman, false);
  assert.deepEqual(usage.byProvider, [{ id: provider.id, name: "Codex", tokens: 500 }]);
  assert.deepEqual(usage.byAgent, [{ id: "agent:coder", name: "研发工程师", tokens: 500 }]);
});

test("human wait excludes normal gaps between completed turns, counts cross-turn and run-less interventions, and merges overlaps", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, task, start } = fixture(t);
  const root = task("多轮协作");

  // Turn 1 completes normally with no approvals.
  const turn1 = start(root);
  t.mock.timers.tick(5_000);
  store.finish(turn1, "completed");

  // 30 minutes idle between normal turns must NOT count as human wait time.
  t.mock.timers.tick(30 * 60_000);
  const betweenTurns = store.getMatterUsage(root.id);
  assert.equal(betweenTurns.durationMs, 5_000);
  assert.equal(betweenTurns.humanWaitMs, 0);
  assert.equal(betweenTurns.waitingForHuman, false);

  // Turn 2 raises a cross-turn owner_escalation and finishes before the user decides.
  const turn2 = start(task("第二轮", "followup", root.id));
  t.mock.timers.tick(4_000);
  const escalation = store.workspace.createApproval({
    taskId: root.id, rootTaskId: root.id, runId: turn2, channelId: DEFAULT_CHANNEL_ID,
    agentId: "agent:coder", actionKind: "owner_escalation", title: "请选择部署策略",
  });
  t.mock.timers.tick(1_000);
  store.finish(turn2, "completed");
  t.mock.timers.tick(11_000);
  const waitingCrossTurn = store.getMatterUsage(root.id);
  assert.equal(waitingCrossTurn.running, false);
  assert.equal(waitingCrossTurn.waitingForHuman, true);
  assert.equal(waitingCrossTurn.durationMs, 9_000);
  assert.equal(waitingCrossTurn.humanWaitMs, 12_000);

  t.mock.timers.tick(8_000);
  store.workspace.resolveApproval(escalation.id, "rejected", "先不发布");
  const afterDecision = store.getMatterUsage(root.id);
  assert.equal(afterDecision.waitingForHuman, false);
  assert.equal(afterDecision.humanWaitMs, 20_000);

  // Overlapping run-less escalation [0, 10s] and browser_takeover [4s, 19s] merge to 19s.
  t.mock.timers.tick(5_000);
  const runless = store.workspace.createApproval({
    taskId: root.id, rootTaskId: root.id, channelId: DEFAULT_CHANNEL_ID,
    agentId: "agent:coder", actionKind: "owner_escalation", title: "确认外部操作",
  });
  t.mock.timers.tick(4_000);
  const takeover = store.workspace.createApproval({
    taskId: root.id, rootTaskId: root.id, channelId: DEFAULT_CHANNEL_ID,
    agentId: "agent:coder", actionKind: "browser_takeover", title: "请登录后台",
  });
  t.mock.timers.tick(6_000);
  store.workspace.resolveApproval(runless.id, "approved");
  assert.equal(store.getMatterUsage(root.id).waitingForHuman, true);
  t.mock.timers.tick(9_000);
  store.workspace.resolveApproval(takeover.id, "approved");

  const finalUsage = store.getMatterUsage(root.id);
  assert.equal(finalUsage.waitingForHuman, false);
  assert.equal(finalUsage.humanWaitMs, 39_000);
});

test("human wait excludes crash gaps and migration-expired budget approvals while keeping stop-while-waiting time", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, task, start } = fixture(t);

  // 1. Orphaned non-resumable pending approval left by a crashed run excludes the crash-to-restart gap.
  const crashedMatter = task("崩溃遗留审批");
  const crashedRun = start(crashedMatter);
  t.mock.timers.tick(2_000);
  store.event(crashedRun, "run_usage", { inputTokens: 10 });
  t.mock.timers.tick(1_000);
  store.workspace.createApproval({
    taskId: crashedMatter.id, rootTaskId: crashedMatter.id, runId: crashedRun,
    channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder",
    actionKind: "destructive_command", title: "删除临时目录",
  });
  t.mock.timers.tick(60_000);
  store.finish(crashedRun, "interrupted");
  const crashedUsage = store.getMatterUsage(crashedMatter.id);
  assert.equal(crashedUsage.waitingForHuman, false);
  assert.equal(crashedUsage.durationMs, 2_000);
  assert.equal(crashedUsage.humanWaitMs, 0);

  // 2. Approval expired by interruption recovery also clamps to the run's last activity before crash.
  const recoveredMatter = task("平滑重启中断审批");
  const recoveredRun = start(recoveredMatter);
  t.mock.timers.tick(2_000);
  store.event(recoveredRun, "run_usage", { inputTokens: 10 });
  t.mock.timers.tick(1_000);
  const expiredOnCrash = store.workspace.createApproval({
    taskId: recoveredMatter.id, rootTaskId: recoveredMatter.id, runId: recoveredRun,
    channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder",
    actionKind: "system_change", title: "修改配置",
  });
  t.mock.timers.tick(60_000);
  store.finish(recoveredRun, "interrupted");
  store.workspace.resolveApproval(expiredOnCrash.id, "expired", "原运行已中断。");
  assert.equal(store.getMatterUsage(recoveredMatter.id).humanWaitMs, 0);

  // 3. Manually stopping a run while waiting on an approval preserves the actual wait time,
  //    and legacy migration-expired budget_override rows are ignored.
  const stoppedMatter = task("等待审批时手动停止");
  const stoppedRun = start(stoppedMatter);
  t.mock.timers.tick(3_000);
  const stoppedApproval = store.workspace.createApproval({
    taskId: stoppedMatter.id, rootTaskId: stoppedMatter.id, runId: stoppedRun,
    channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder",
    actionKind: "destructive_command", title: "确认执行危险命令",
  });
  const legacyBudget = store.workspace.createApproval({
    taskId: stoppedMatter.id, rootTaskId: stoppedMatter.id,
    channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder",
    actionKind: "budget_override", title: "旧版预算超限",
  });
  t.mock.timers.tick(15_000);
  store.workspace.resolveApproval(stoppedApproval.id, "expired", "运行已停止。");
  store.finish(stoppedRun, "stopped");
  t.mock.timers.tick(3_600_000);
  store.workspace.resolveApproval(legacyBudget.id, "expired", "费用预算功能已移除，此审批已失效。");
  const stoppedUsage = store.getMatterUsage(stoppedMatter.id);
  assert.equal(stoppedUsage.durationMs, 3_000);
  assert.equal(stoppedUsage.humanWaitMs, 15_000);
  assert.equal(stoppedUsage.waitingForHuman, false);

  // 4. Stopping a matter while a cross-turn escalation is waiting after the run completed keeps the wait time.
  const crossTurnStopped = task("跨轮决策时停止任务");
  const completedRun = start(crossTurnStopped);
  t.mock.timers.tick(4_000);
  const crossApproval = store.workspace.createApproval({
    taskId: crossTurnStopped.id, rootTaskId: crossTurnStopped.id, runId: completedRun,
    channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder",
    actionKind: "owner_escalation", title: "是否继续发布",
  });
  t.mock.timers.tick(1_000);
  store.finish(completedRun, "completed");
  t.mock.timers.tick(19_000);
  store.workspace.resolveApproval(crossApproval.id, "expired", "任务已停止。");
  const crossStoppedUsage = store.getMatterUsage(crossTurnStopped.id);
  assert.equal(crossStoppedUsage.durationMs, 4_000);
  assert.equal(crossStoppedUsage.humanWaitMs, 20_000);
  assert.equal(crossStoppedUsage.waitingForHuman, false);
});

test("matter usage normalizes separate cache accounting for Antigravity and Claude across ledger and live runs", (t) => {
  const { store, task, start } = fixture(t);
  const root = task("AGY 缓存统计");
  const ledgerRun = start(root);
  store.event(ledgerRun, "started", { provider: "rt:agy" });
  store.finish(ledgerRun, "completed");
  store.workspace.recordUsageLedger({
    runId: ledgerRun,
    rootTaskId: root.id,
    agentId: "agent:coder",
    providerId: "rt:agy",
    inputTokens: 88_451,
    cachedInputTokens: 303_329,
    cacheWriteTokens: 0,
    outputTokens: 6_407,
  });

  // Live AGY warmup child run (cached <= input, no ledger row yet)
  const liveChild = start(task("预热轮", "followup", root.id), "agent:coordinator");
  store.event(liveChild, "started", { provider: "rt:agy" });
  store.event(liveChild, "run_usage", {
    inputTokens: 195_454,
    cachedInputTokens: 190_817,
    cacheWriteTokens: 0,
    outputTokens: 2_895,
  });

  const usage = store.getMatterUsage(root.id);
  assert.equal(usage.totalTokens, 398_187 + 389_166);
});
