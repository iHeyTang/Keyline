import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_SECRETARY_AGENT_ID, DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { collectDagLineage, computeMatterDagLayout, formatDurationMs } from "../../src/shared/matter-dag-layout.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-v2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("migrates a v4 database to v5 idempotently, creates secretary desk, classifies legacy tasks, and creates v5 tables", (t) => {
  const dir = tempDir(t);
  // First create a fresh store, then downgrade its schema metadata to simulate a populated v4 database.
  const initial = new AgentStore(dir);
  seedTestTeam(initial.workspace);
  const parentTask = initial.createBackgroundTask({
    requestId: "legacy-parent-1",
    title: "旧版顶层任务",
    text: "旧版父任务说明",
    assigneeAgentId: "agent:coordinator",
  });
  const childTask = initial.createBackgroundTask({
    requestId: "legacy-child-1",
    title: "旧版子任务",
    text: "旧版子任务说明",
    assigneeAgentId: "agent:coder",
    parentTaskId: parentTask.id,
  });
  initial.close();

  const dbPath = join(dir, "agent.sqlite");
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    UPDATE agents SET is_secretary = 0;
    DELETE FROM channels WHERE id = '${DEFAULT_SECRETARY_CHANNEL_ID}';
    UPDATE background_tasks SET task_kind = 'matter', root_task_id = NULL, owner_agent_id = NULL, matter_phase = NULL, progress_done = 0, progress_total = 0;
    PRAGMA user_version = 4;
  `);
  raw.close();

  const migrated = new AgentStore(dir);
  try {
    const secretary = migrated.workspace.getSecretaryAgent();
    assert.equal(secretary.id, DEFAULT_SECRETARY_AGENT_ID);
    assert.equal(secretary.isSecretary, true);

    const secChannel = migrated.workspace.getChannel(DEFAULT_SECRETARY_CHANNEL_ID);
    assert.equal(secChannel.primaryAgentId, DEFAULT_SECRETARY_AGENT_ID);

    // matter_list must ONLY include the top-level parent, NOT the child subtask!
    const matters = migrated.listMatters();
    assert.equal(matters.length, 1);
    assert.equal(matters[0].task.id, parentTask.id);
    assert.equal(matters[0].subtaskCount, 1);
    assert.equal(matters[0].progressTotal, 1);
    assert.equal(matters[0].progressDone, 0);

    const xray = migrated.getMatterXray(parentTask.id);
    assert.equal(xray.subtasks.length, 1);
    assert.equal(xray.subtasks[0].id, childTask.id);
    assert.equal(xray.subtasks[0].taskKind, "subtask");
    assert.equal(xray.subtasks[0].rootTaskId, parentTask.id);
  } finally {
    migrated.close();
  }

  const check = new DatabaseSync(dbPath);
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 9);
  const tables = new Set(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  assert.ok(tables.has("tool_registry"));
  assert.ok(tables.has("tool_drafts"));
  assert.ok(tables.has("mcp_servers"));
  assert.ok(tables.has("usage_ledger"));
  check.close();
});

test("enforces Owner Recovery Loop before bothering Boss, emits structured Decision Card on exhaustion, and resumes on Boss choice", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // 1. Secretary creates 1 top-level Matter led by coder, with ppt collaborating
  const matter = engine.handle("matter_create", {
    title: "重构导出模块并输出汇报文档",
    text: "先完成导出接口修复，再产出汇报大纲",
    ownerAgentId: "agent:coder",
    collaboratorIds: ["agent:ppt"],
    bossSummary: "已交由研发工程师牵头推进",
  });
  assert.equal(matter.ownerAgentId, "agent:coder");
  assert.equal(matter.matterPhase, "planning");
  // Set maxRecoveryAttempts = 2 to test boundary cleanly
  store.updateMatterMeta(matter.task.id, { maxRecoveryAttempts: 2 });

  // 2. Owner splits Matter into 2 subtasks with a DAG edge (step2 depends on step1)
  const step1 = store.createBackgroundTask({
    requestId: "sub-step-1",
    title: "修复导出接口",
    text: "修复 CSV 编码异常",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    creatorAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const step2 = store.createBackgroundTask({
    requestId: "sub-step-2",
    title: "整理交付汇报 PPT 大纲",
    text: "根据修复结果撰写汇报大纲",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:ppt",
    creatorAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.workspace.addDependency(step2.id, step1.id);
  store.workspace.sendMail({
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    taskId: step1.id,
    rootTaskId: matter.task.id,
    fromAgentId: "agent:coder",
    toAgentId: "agent:ppt",
    kind: "handoff",
    subject: "导出字段变更说明",
    body: "接口完成后将同步字段清单给你做 PPT。",
  });

  // Verify matter_list strictly hides subtasks & shows rolled-up progress (0/2)
  const listed = engine.handle("matter_list", {});
  assert.equal(listed.length, 1);
  assert.equal(listed[0].task.id, matter.task.id);
  assert.equal(listed[0].progressTotal, 2);
  assert.equal(listed[0].progressDone, 0);
  assert.equal(listed[0].subtaskCount, 2);

  // 3. Failure #1 -> Owner Recovery Loop catches it; ZERO Boss approvals yet!
  store.failQueuedBackgroundTask(step1.id, "连接测试库超时");
  engine.orchestrator.onTaskRunFinished(step1.id, "failed", "");
  assert.equal(store.workspace.listApprovals({ status: "pending" }).length, 0);
  let afterFail1 = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterFail1.matter.matterPhase, "recovering");
  assert.equal(afterFail1.matter.task.recoveryAttempts, 1);
  assert.ok(afterFail1.timeline.some((e) => e.kind === "mail" && e.subKind === "failure_report"));

  // Verify recovery task is hidden from matter_list!
  assert.equal(engine.handle("matter_list", {}).length, 1);

  // 4. Failure #2 (still within maxRecoveryAttempts = 2) -> still internal recovery, ZERO Boss approvals!
  engine.orchestrator.onTaskRunFinished(step1.id, "failed", "");
  assert.equal(store.workspace.listApprovals({ status: "pending" }).length, 0);

  // 5. Failure #3 (exceeds maxRecoveryAttempts = 2) -> Emits 1 structured Decision Card to Boss!
  engine.orchestrator.onTaskRunFinished(step1.id, "failed", "");
  const pending = store.workspace.listApprovals({ status: "pending" });
  assert.equal(pending.length, 1);
  const card = pending[0];
  assert.equal(card.actionKind, "owner_escalation");
  assert.equal(card.rootTaskId, matter.task.id);
  assert.ok(card.options && card.options.length >= 4);
  assert.ok(card.attempted && card.attempted.length >= 2);

  const xrayNeedsBoss = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(xrayNeedsBoss.matter.matterPhase, "needs_boss");
  assert.equal(xrayNeedsBoss.matter.pendingDecisionCount, 1);
  assert.deepEqual(xrayNeedsBoss.edges, [{ fromTaskId: step1.id, toTaskId: step2.id }]);

  // 6. Boss picks "skip" on Decision Card -> unblocks step2, logs boss_instruction, resumes Matter!
  const resolved = engine.handle("approval_resolve", {
    approvalId: card.id,
    status: "approved",
    chosenOptionId: "skip",
    note: "测试库暂不可用，先跳过联调直接出方案",
  });
  assert.equal(resolved.chosenOptionId, "skip");
  assert.equal(store.workspace.areDependenciesMet(step2.id), true);

  // 7. Complete step2 -> Matter automatically rolls up to completed (2/2)!
  store.skipBackgroundTask(step2.id, "PPT 大纲已完成");
  engine.orchestrator.onTaskRunFinished(step2.id, "completed", "汇报大纲已交付");
  const finalXray = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(finalXray.matter.matterPhase, "completed");
  assert.equal(finalXray.matter.progressDone, 2);
  assert.equal(finalXray.matter.progressTotal, 2);
  assert.ok(finalXray.timeline.some((e) => e.kind === "mail" && e.subKind === "boss_instruction"));
  assert.ok(finalXray.timeline.some((e) => e.kind === "mail" && e.subKind === "handoff"));
});

test("supports switching Secretary, creating Secretary topics, and sending Boss instructions to Lead Owner", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // Switch secretary to agent:general
  const nextSec = engine.handle("agent_set_secretary", { agentId: "agent:general" });
  assert.equal(nextSec.isSecretary, true);
  assert.equal(store.workspace.getAgent("agent:coordinator").isSecretary, undefined);
  assert.equal(store.workspace.getChannel(DEFAULT_SECRETARY_CHANNEL_ID).primaryAgentId, "agent:general");

  // Create a Secretary topic channel
  const topic = engine.handle("secretary_topic_create", { title: "Q3 预算筹备" });
  assert.equal(topic.kind, "direct");
  assert.equal(topic.primaryAgentId, "agent:general");
  assert.match(topic.id, /^channel:sec:/);

  // Switch secretary back to agent:coordinator -> both default and topic channels rebind automatically
  engine.handle("agent_set_secretary", { agentId: "agent:coordinator" });
  assert.equal(store.workspace.getChannel(DEFAULT_SECRETARY_CHANNEL_ID).primaryAgentId, "agent:coordinator");
  assert.equal(store.workspace.getChannel(topic.id).primaryAgentId, "agent:coordinator");

  // Boss sends follow-up instruction to a Matter's Lead Owner
  const matter = engine.handle("matter_create", {
    title: "官网首页改版",
    text: "设计并实现新版首页",
    ownerAgentId: "agent:coder",
  });
  const instructed = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "配色保持液态玻璃风格，首屏突出秒级响应用例",
  });
  assert.ok(instructed.timeline.some((e) => e.kind === "mail" && e.subKind === "boss_instruction" && e.body.includes("液态玻璃")));

  // Bundle exposes secretaryAgentId and top-level matters
  const bundle = engine.handle("channel_workspace_bundle", { channelId: DEFAULT_SECRETARY_CHANNEL_ID });
  assert.equal(bundle.secretaryAgentId, "agent:coordinator");
  assert.ok(Array.isArray(bundle.matters) && bundle.matters.some((m) => m.task.id === matter.task.id));
});

test("enriches matter_xray with per-task run metrics, tool executions, CLI log counts, reviews, and handoff artifacts", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const matter = engine.handle("matter_create", {
    title: "上线性能优化专项",
    text: "剖析瓶颈、完成优化并出审校报告",
    ownerAgentId: "agent:coder",
  });
  const sub = store.createBackgroundTask({
    requestId: "xray-sub-1",
    title: "分析热点并产出报告",
    text: "生成火焰图与分析文档",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    reviewerAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });

  // Simulate a real run with tool execution, CLI log events, and a published handoff artifact
  const started = store.begin({
    requestId: "xray-run-1",
    text: sub.text,
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
    connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, sub.text, sub.id);
  store.toolStart(started.id, "tool-1", "keyline_run_extension", "运行分析脚本", "{\"target\":\"cpu\"}");
  store.toolEnd(started.id, "tool-1", "keyline_run_extension", undefined, "top hotspot: renderLoop (64%)");
  store.event(started.id, "cli_log", { stream: "stdout", line: "[perf] sampled 1200 frames" });
  store.event(started.id, "cli_log", { stream: "stdout", line: "[perf] report saved" });
  const art = store.putArtifact(started.id, "perf-report.md", "text/markdown", Buffer.from("# Perf Report\nOK", "utf8"));
  store.saveAssistant(started.id, started.assistantId, "已定位渲染主循环瓶颈并产出报告。");
  store.finish(started.id, "completed");

  store.workspace.sendMail({
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    taskId: sub.id,
    rootTaskId: matter.task.id,
    fromAgentId: "agent:coder",
    toAgentId: "agent:reviewer",
    kind: "handoff",
    subject: "性能分析报告交接",
    body: "请重点核查采样结论与优化风险。",
    artifactIds: [art.id],
    metadata: { nextAction: "执行独立质量审校并反馈修改意见" },
  });
  const rev = store.workspace.createReview({ taskId: sub.id, reviewerAgentId: "agent:reviewer" });
  store.workspace.decideReview(rev.id, "approved", "结论充分，指标可复现", []);

  const xray = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.ok(xray.runsByTask?.[sub.id]);
  assert.equal(xray.runsByTask[sub.id].runId, started.id);
  assert.equal(xray.runsByTask[sub.id].tools.length, 1);
  assert.equal(xray.runsByTask[sub.id].tools[0].label, "运行分析脚本");
  assert.equal(xray.runsByTask[sub.id].cliLogCount, 2);
  assert.ok(xray.runsByTask[sub.id].durationMs >= 0);
  assert.equal(xray.reviewsByTask?.[sub.id]?.length, 1);
  assert.equal(xray.reviewsByTask[sub.id][0].verdict, "approved");
  assert.ok(xray.artifacts.some((a) => a.id === art.id));
  assert.ok(xray.timeline.some((e) => e.kind === "subtask_event" && e.taskId === sub.id));
  assert.ok(xray.timeline.some((e) => e.kind === "mail" && e.subKind === "handoff" && e.metadata?.nextAction?.includes("质量审校")));
});

test("computes layered DAG coordinates, QA review dashed links, and transitive lineage cleanly", () => {
  const mk = (id, title, createdAt, extra = {}) => ({
    id,
    title,
    text: title,
    status: "completed",
    createdAt,
    updatedAt: createdAt,
    taskKind: "subtask",
    ...extra,
  });
  const a = mk("t-a", "需求调研", 100);
  const b = mk("t-b", "后端接口实现", 200, { status: "running" });
  const c = mk("t-c", "前端页面实现", 210, { status: "completed" });
  const d = mk("t-d", "联调验收交付", 300, { status: "queued" });
  const revB = mk("t-rev-b", "接口审校", 250, { taskKind: "review", parentTaskId: "t-b", status: "queued" });

  const layout = computeMatterDagLayout(
    [a, b, c, d, revB],
    [
      { fromTaskId: "t-a", toTaskId: "t-b" },
      { fromTaskId: "t-a", toTaskId: "t-c" },
      { fromTaskId: "t-b", toTaskId: "t-d" },
      { fromTaskId: "t-c", toTaskId: "t-d" },
      { fromTaskId: "t-a", toTaskId: "t-d" }, // skip-layer dependency
    ],
  );

  assert.equal(layout.layerCount, 3);
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get("t-a").layer, 0);
  assert.equal(byId.get("t-b").layer, 1);
  assert.equal(byId.get("t-c").layer, 1);
  assert.equal(byId.get("t-d").layer, 2);
  assert.equal(byId.get("t-rev-b").layer, 2);
  assert.ok(byId.get("t-a").x < byId.get("t-b").x);
  assert.ok(byId.get("t-b").x < byId.get("t-d").x);

  const reviewEdge = layout.edges.find((e) => e.fromTaskId === "t-b" && e.toTaskId === "t-rev-b");
  assert.ok(reviewEdge && reviewEdge.kind === "review");
  assert.equal(layout.edges.length, 6);

  // Transitive lineage for node B: upstream = {A}, downstream = {D, revB}
  const lineage = collectDagLineage("t-b", layout.edges);
  assert.deepEqual([...lineage.upstream], ["t-a"]);
  assert.deepEqual([...lineage.downstream].sort(), ["t-d", "t-rev-b"]);
  assert.ok(lineage.edgeKeys.has("t-a->t-b"));
  assert.ok(lineage.edgeKeys.has("t-b->t-d"));
  assert.ok(lineage.edgeKeys.has("t-b->t-rev-b"));
  assert.equal(lineage.edgeKeys.has("t-a->t-c"), false);

  assert.equal(formatDurationMs(400), "<1s");
  assert.equal(formatDurationMs(12_400), "12s");
  assert.equal(formatDurationMs(125_000), "2m 5s");
});

test("marks active Matter runs as interrupted on engine.close() instead of user-stopped, recovers hard crashes, and resets phase on retry", { timeout: 15_000 }, async (t) => {
  const dir = tempDir(t);
  const cliScript = join(dir, "mock-codex-slow.mjs");
  writeFileSync(cliScript, `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-mr591" }) + "\\n");
process.stdout.write(JSON.stringify({
  type: "item.completed",
  item: { id: "item_74", type: "agent_message", text: "AppShell 的 42 项本地测试已通过，我正在核对两个静态发现。" },
}) + "\\n");
setTimeout(() => {}, 30000);
`, "utf8");

  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);

  store.workspace.upsertProvider({
    id: "rt:slow-test-cli",
    name: "Slow Test CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: {
      argsTemplate: [cliScript],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
    available: true,
    enabled: true,
  });
  const coder = store.workspace.getAgent("agent:coder");
  store.workspace.upsertAgent({
    ...coder,
    runtimeProviderId: "rt:slow-test-cli",
  });

  const engine = new AgentEngine(store, async () => ({}), () => {});
  let closedStore = false;
  t.after(() => {
    engine.close();
    if (!closedStore) store.close();
  });

  const matter = engine.handle("matter_create", {
    title: "审查 MR !591",
    text: "请只读审查 MR !591 的关键改动",
    ownerAgentId: "agent:coder",
  });

  // Wait until the external CLI run starts and emits interim progress.
  const deadline = Date.now() + 8_000;
  let runningTask;
  while (Date.now() < deadline) {
    const detail = store.backgroundDetail(matter.task.id, false);
    if (
      detail.task.status === "running"
      && detail.messages.some((m) => m.role === "assistant" && m.text.includes("42 项本地测试已通过"))
    ) {
      runningTask = detail.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(runningTask, "expected CLI background task to start and emit interim progress");

  // Simulate app exit / restart closing the agent runner cleanly.
  engine.close();

  // Wait for runExternalRuntime's finally block to settle the DB state.
  const settleDeadline = Date.now() + 5_000;
  let afterClose;
  while (Date.now() < settleDeadline) {
    afterClose = store.getMatterXray(matter.task.id);
    if (afterClose.matter.task.status !== "running") break;
    await new Promise((r) => setTimeout(r, 30));
  }

  assert.equal(afterClose.matter.task.status, "interrupted");
  assert.equal(afterClose.matter.matterPhase, "interrupted");
  assert.match(afterClose.matter.task.error ?? "", /应用关闭或重启/);
  assert.doesNotMatch(afterClose.matter.bossSummary, /已停止该事项/);
  assert.equal(store.workspace.listApprovals({ status: "pending" }).length, 0);
  assert.match(afterClose.matter.task.result?.text ?? "", /42 项本地测试已通过/);

  // Explicit retry must reset matterPhase back to 'running' and clear stale error/summary.
  store.retryBackgroundTask(matter.task.id);
  const afterRetry = store.getMatterXray(matter.task.id);
  assert.equal(afterRetry.matter.task.status, "queued");
  assert.equal(afterRetry.matter.matterPhase, "running");
  assert.equal(afterRetry.matter.task.error, undefined);

  // Simulate an abrupt SIGKILL while a Matter is running -> AgentStore.recover() on next launch must also mark matterPhase = 'interrupted'.
  const crashRun = store.begin({
    requestId: `crash-run:${matter.task.id}`,
    text: "crash test",
    channelId: matter.task.channelId ?? DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "crash test", matter.task.id);
  assert.equal(store.backgroundDetail(matter.task.id, false).task.status, "running");
  store.close();
  closedStore = true;

  const recoveredStore = new AgentStore(dir);
  t.after(() => recoveredStore.close());
  const recoveredXray = recoveredStore.getMatterXray(matter.task.id);
  assert.equal(recoveredXray.matter.task.runId, crashRun.id);
  assert.equal(recoveredXray.matter.task.status, "interrupted");
  assert.equal(recoveredXray.matter.matterPhase, "interrupted");
  assert.match(recoveredXray.matter.task.error ?? "", /进程退出而中断/);
});

test("preserves cancelled phase on explicit user stop and resets matterPhase when retried", { timeout: 15_000 }, async (t) => {
  const dir = tempDir(t);
  const cliScript = join(dir, "mock-codex-stop.mjs");
  writeFileSync(cliScript, `
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "正在执行中..." } }) + "\\n");
setTimeout(() => {}, 30000);
`, "utf8");

  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);

  store.workspace.upsertProvider({
    id: "rt:slow-stop-cli",
    name: "Slow Stop CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: {
      argsTemplate: [cliScript],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
    available: true,
    enabled: true,
  });
  const coder = store.workspace.getAgent("agent:coder");
  store.workspace.upsertAgent({
    ...coder,
    runtimeProviderId: "rt:slow-stop-cli",
  });

  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const matter = engine.handle("matter_create", {
    title: "可手动停止的事项",
    text: "测试手动停止与重启",
    ownerAgentId: "agent:coder",
  });

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (store.backgroundDetail(matter.task.id, false).task.status === "running") break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(store.backgroundDetail(matter.task.id, false).task.status, "running");

  // User explicitly clicks Stop (even immediately during startup!).
  engine.handle("background_stop", { taskId: matter.task.id });

  const stopDeadline = Date.now() + 5_000;
  let afterStop;
  while (Date.now() < stopDeadline) {
    afterStop = store.getMatterXray(matter.task.id);
    if (afterStop.matter.task.status !== "running") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(afterStop.matter.task.status, "stopped");
  assert.equal(afterStop.matter.matterPhase, "cancelled");
  assert.equal(afterStop.matter.bossSummary, "已停止该事项");

  // Retrying a cancelled matter must reset matterPhase back to 'running' and clear '已停止该事项'.
  store.retryBackgroundTask(matter.task.id);
  const afterRetry = store.getMatterXray(matter.task.id);
  assert.equal(afterRetry.matter.task.status, "queued");
  assert.equal(afterRetry.matter.matterPhase, "running");
  assert.doesNotMatch(afterRetry.matter.bossSummary, /已停止该事项/);
});


