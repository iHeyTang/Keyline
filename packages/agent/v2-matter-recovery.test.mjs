import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_SECRETARY_AGENT_ID, DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/index.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { collectDagLineage, computeMatterDagLayout, formatDurationMs } from "../../src/shared/matter-dag-layout.ts";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";


test("migrates a v4 database to v5 idempotently, creates secretary desk, classifies legacy tasks, and creates v5 tables", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  // First create a fresh store, then downgrade its schema metadata to simulate a populated v4 database.
  const initial = new AgentStore(dir);
  const unregisterInitialCleanup = onCleanup(() => initial.close());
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
  unregisterInitialCleanup();

  const dbPath = join(dir, "agent.sqlite");
  const raw = new DatabaseSync(dbPath);
  const unregisterRawCleanup = onCleanup(() => raw.close());
  raw.exec(`
    UPDATE agents SET is_secretary = 0;
    DELETE FROM channels WHERE id = '${DEFAULT_SECRETARY_CHANNEL_ID}';
    UPDATE background_tasks SET task_kind = 'matter', root_task_id = NULL, owner_agent_id = NULL, matter_phase = NULL, progress_done = 0, progress_total = 0;
    PRAGMA user_version = 4;
  `);
  raw.close();
  unregisterRawCleanup();

  const migrated = new AgentStore(dir);
  const unregisterMigratedCleanup = onCleanup(() => migrated.close());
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
    unregisterMigratedCleanup();
  }

  const check = new DatabaseSync(dbPath);
  const unregisterCheckCleanup = onCleanup(() => check.close());
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, LATEST_LOCAL_SCHEMA_VERSION);
  const tables = new Set(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  assert.ok(tables.has("tool_registry"));
  assert.ok(tables.has("tool_drafts"));
  assert.ok(tables.has("mcp_servers"));
  assert.ok(tables.has("usage_ledger"));
  check.close();
  unregisterCheckCleanup();
});

test("enforces Owner Recovery Loop before bothering Boss, emits structured Decision Card on exhaustion, and resumes on Boss choice", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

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
  assert.equal(card.title, `子步骤「${step1.title}」受阻，待你确认`);
  assert.ok(!card.title.includes(matter.task.title));
  assert.deepEqual(card.options?.map((o) => o.id), ["retry", "skip", "cancel"]);
  assert.equal(card.detail?.recoveryEscalation, true);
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
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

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
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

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
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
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
  const unregisterStoreCleanup = onCleanup(() => store.close());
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
  const unregisterEngineCleanup = onCleanup(() => engine.close());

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
  unregisterEngineCleanup();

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
  assert.equal(afterClose.matter.disposition, "needs_action");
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
  unregisterStoreCleanup();

  const recoveredStore = new AgentStore(dir);
  onCleanup(() => recoveredStore.close());
  const recoveredXray = recoveredStore.getMatterXray(matter.task.id);
  assert.equal(recoveredXray.matter.task.runId, crashRun.id);
  assert.equal(recoveredXray.matter.task.status, "interrupted");
  assert.equal(recoveredXray.matter.matterPhase, "interrupted");
  assert.match(recoveredXray.matter.task.error ?? "", /进程退出而中断/);
});

test("preserves cancelled phase on explicit user stop and resets matterPhase when retried", { timeout: 15_000 }, async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const cliScript = join(dir, "mock-codex-stop.mjs");
  writeFileSync(cliScript, `
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "正在执行中..." } }) + "\\n");
setTimeout(() => {}, 30000);
`, "utf8");

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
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
  onCleanup(() => engine.close());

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

test("follow-up instructions on a completed matter run sequentially, populate xray timeline/runs/artifacts, and transition phase back to completed", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  // 1. Create and complete Round 1 of a Matter.
  const matter = engine.handle("matter_create", {
    title: "MR !591 代码审查",
    text: "请审查 MR !591 并整理结论",
    ownerAgentId: "agent:coder",
  });
  const round1Run = store.begin({
    requestId: "round1-run",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.toolStart(round1Run.id, "t1", "shell", "运行 git diff", '{"cmd":"git diff"}');
  store.toolEnd(round1Run.id, "t1", "shell", undefined, "ok");
  store.saveAssistant(round1Run.id, round1Run.assistantId, "MR !591 只读审查完成，发现 4 项 P2、1 项 P3。");
  store.finish(round1Run.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "MR !591 只读审查完成，发现 4 项 P2、1 项 P3。");

  const doneXray = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(doneXray.matter.matterPhase, "completed");
  assert.equal(doneXray.matter.task.status, "completed");
  const round1FinishedAt = doneXray.matter.task.finishedAt;
  assert.ok(typeof round1FinishedAt === "number");

  // 2. Boss sends follow-up #1 ("再review") after completion.
  const xray1 = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "再review",
  });
  assert.equal(xray1.matter.matterPhase, "running");
  // Round 1's finishedAt and result must stay preserved so Round 1 remains anchored before follow-ups.
  assert.equal(xray1.matter.task.finishedAt, round1FinishedAt);
  assert.match(xray1.matter.task.result?.text ?? "", /MR !591/);
  // Follow-up must NOT clutter xray.subtasks.
  assert.equal(xray1.subtasks.length, 0);
  const followups1 = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups1.length, 1);
  assert.equal(followups1[0].taskKind, "followup");
  assert.match(followups1[0].text, /上一轮交付结论摘要/);
  assert.match(followups1[0].text, /再review/);

  // 3. Start follow-up #1, then send follow-up #2 ("再review一下") back-to-back while #1 is running.
  const f1 = followups1[0];
  const f1Run = store.begin({
    requestId: "followup-run-1",
    text: f1.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, f1.text, f1.id);
  store.toolStart(f1Run.id, "tf1", "shell", "复核鸿蒙清单", '{"cmd":"cat EntryAbility.json"}');

  const xray2 = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "再review一下",
  });
  const followups2 = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups2.length, 2);
  const f2 = followups2[1];

  // Serialization check: while f1 is running, selectRunnableTasks must NOT start f2 concurrently.
  const runnableWhileF1Active = engine.orchestrator.selectRunnableTasks({ total: 1, byAgent: { "agent:coder": 1 } }, 4);
  assert.equal(runnableWhileF1Active.some((c) => c.task.id === f2.id), false);

  // Timeline ordering check: boss_1 -> f1 -> boss_2 -> f2 (f1 never jumps below boss_2).
  const idsWhileRunning = xray2.timeline
    .filter((e) => e.subKind === "boss_instruction" || e.kind === "followup")
    .map((e) => (e.kind === "followup" ? `followup:${e.taskId}` : `boss:${e.body}`));
  assert.deepEqual(idsWhileRunning, [
    "boss:再review",
    `followup:${f1.id}`,
    "boss:再review一下",
    `followup:${f2.id}`,
  ]);
  assert.ok(xray2.runsByTask?.[f1.id], "running follow-up run must be exposed in runsByTask");

  // 4. Complete f1 with reply + artifact -> matter stays running because f2 is still queued.
  store.toolEnd(f1Run.id, "tf1", "shell", undefined, "checked");
  const f1Art = store.putArtifact(f1Run.id, "re-review.md", "text/markdown", Buffer.from("# Re-review\n"));
  store.saveAssistant(f1Run.id, f1Run.assistantId, "已复核 MR !591，确认鸿蒙回跳问题仍存在。");
  store.finish(f1Run.id, "completed");
  engine.orchestrator.onTaskRunFinished(f1.id, "completed", "已复核 MR !591，确认鸿蒙回跳问题仍存在。");

  const afterF1 = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterF1.matter.matterPhase, "running");
  assert.ok(afterF1.artifacts.some((a) => a.id === f1Art.id), "follow-up artifact must be aggregated in xray.artifacts");
  const f1Item = afterF1.timeline.find((e) => e.id === `followup:${f1.id}`);
  assert.equal(f1Item?.subKind, "followup_completed");
  assert.match(f1Item?.body ?? "", /已复核 MR !591/);

  // Now f2 becomes runnable!
  const runnableAfterF1 = engine.orchestrator.selectRunnableTasks({ total: 0, byAgent: {} }, 4);
  assert.equal(runnableAfterF1.some((c) => c.task.id === f2.id), true);

  // 5. Complete f2 -> matter transitions cleanly back to 'completed' with updated bossSummary.
  const f2Run = store.begin({
    requestId: "followup-run-2",
    text: f2.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, f2.text, f2.id);
  store.saveAssistant(f2Run.id, f2Run.assistantId, "二次复核完毕，已补充冷启动验证建议。");
  store.finish(f2Run.id, "completed");
  engine.orchestrator.onTaskRunFinished(f2.id, "completed", "二次复核完毕，已补充冷启动验证建议。");

  const afterF2 = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterF2.matter.matterPhase, "completed");
  assert.match(afterF2.matter.bossSummary, /二次复核完毕/);
  const f2Item = afterF2.timeline.find((e) => e.id === `followup:${f2.id}`);
  assert.equal(f2Item?.subKind, "followup_completed");
  assert.match(f2Item?.body ?? "", /二次复核完毕/);
});

test("stopping and retrying a follow-up on an already-completed matter stops queued follow-ups and retries the follow-up child", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const matter = engine.handle("matter_create", {
    title: "已完成的任务继续跟进后停止",
    text: "初始任务",
    ownerAgentId: "agent:coder",
  });
  const r1 = store.begin({
    requestId: "r1-stop-test",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.saveAssistant(r1.id, r1.assistantId, "第一轮完成。");
  store.finish(r1.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "第一轮完成。");

  // Send follow-up (queued because builtin_api has no connection in this unit test).
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "再检查一遍" });
  const followups = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].status, "queued");

  // Stop the matter -> must stop the queued follow-up child and move matterPhase to cancelled.
  engine.handle("background_stop", { taskId: matter.task.id });
  const afterStop = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterStop.matter.matterPhase, "cancelled");
  assert.equal(store.listFollowupsForMatter(matter.task.id, false)[0].status, "stopped");

  // Retry the matter -> must retry the stopped follow-up child (not fail because root is completed!).
  engine.handle("background_retry", { taskId: matter.task.id });
  const afterRetry = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterRetry.matter.matterPhase, "running");
  assert.equal(store.listFollowupsForMatter(matter.task.id, false)[0].status, "queued");
});

test("v10 migration reclassifies legacy boss-instruct recovery tasks to followup and heals completed matters stuck in running", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store1 = new AgentStore(dir);
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  seedTestTeam(store1.workspace);
  const engine1 = new AgentEngine(store1, async () => ({}), () => {});
  const unregisterEngine1Cleanup = onCleanup(() => engine1.close());
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  const matter = engine1.handle("matter_create", {
    title: "历史卡住的跟进任务",
    text: "首轮需求",
    ownerAgentId: "agent:coder",
  });
  const r1 = store1.begin({
    requestId: "legacy-r1",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store1.saveAssistant(r1.id, r1.assistantId, "首轮完成。");
  store1.finish(r1.id, "completed");
  engine1.orchestrator.onTaskRunFinished(matter.task.id, "completed", "首轮完成。");

  // Simulate legacy pre-v10 state: boss-instruct child stored with task_kind='recovery', completed, and parent stuck in matter_phase='running'.
  const legacyChild = store1.createBackgroundTask({
    requestId: `boss-instruct:${matter.task.id}:legacy1`,
    title: "响应老板指示：历史卡住的跟进任务",
    text: "再review",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "recovery",
  });
  const r2 = store1.begin({
    requestId: "legacy-r2",
    text: legacyChild.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, legacyChild.text, legacyChild.id);
  store1.saveAssistant(r2.id, r2.assistantId, "历史跟进已完成。");
  store1.finish(r2.id, "completed");
  store1.updateMatterMeta(matter.task.id, { matterPhase: "running" });
  store1.db.exec("PRAGMA user_version = 9;");
  engine1.close();
  unregisterEngine1Cleanup();
  store1.close();
  unregisterStore1Cleanup();

  // Reopen store -> v10 migration runs automatically.
  const store2 = new AgentStore(dir);
  onCleanup(() => store2.close());
  const healedXray = store2.getMatterXray(matter.task.id);
  assert.equal(healedXray.matter.matterPhase, "completed");
  const healedFollowups = store2.listFollowupsForMatter(matter.task.id, false);
  assert.equal(healedFollowups.length, 1);
  assert.equal(healedFollowups[0].taskKind, "followup");
  assert.ok(healedXray.timeline.some((e) => e.kind === "followup" && e.body.includes("历史跟进已完成")));
});

test("background_stop immediately cancels running/orphan matters, expires pending approvals, and publishes snapshot", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-stop-matter-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const published = [];
  const engine = new AgentEngine(store, async () => ({}), (snap) => { published.push(snap); });
  onCleanup(() => engine.close());

  const mockConn = {
    provider: "openai",
    baseUrl: "https://example.invalid/v1",
    apiKey: "sk-test",
    model: "gpt-test",
    primaryLanguage: "zh",
  };
  const matter = await engine.handle("matter_create", {
    requestId: "req-stop-orphan",
    title: "测试停止孤儿运行任务",
    text: "执行一项长时间分析",
    ownerAgentId: "agent:coder",
  });
  // Simulate a task marked running in DB (e.g. mid-flight or orphaned) with a pending approval card.
  const run = store.begin({
    requestId: "orphan-run-1",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.updateMatterMeta(matter.task.id, { matterPhase: "planning" });
  const approval = store.workspace.createApproval({
    channelId: matter.task.channelId,
    taskId: matter.task.id,
    rootTaskId: matter.task.id,
    runId: run.id,
    agentId: "agent:coder",
    actionKind: "owner_escalation",
    title: "待确认操作",
    summary: "需要老板拍板",
  });

  const beforePublishCount = published.length;
  await engine.handle("background_stop", { taskId: matter.task.id });

  const afterXray = store.getMatterXray(matter.task.id);
  assert.equal(afterXray.matter.matterPhase, "cancelled");
  assert.equal(afterXray.matter.task.status, "stopped");
  assert.equal(afterXray.runsByTask?.[matter.task.id]?.status, "stopped");
  const resolvedApproval = store.workspace.listApprovals({ limit: 20 }).find((a) => a.id === approval.id);
  assert.equal(resolvedApproval?.status, "expired");
  assert.ok(published.length > beforePublishCount, "background_stop must publish a snapshot update");
});

test("matter_delete cascades cleanly across subtasks, followups, mail, approvals, docs, and internal matter dir", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-delete-matter-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const published = [];
  const engine = new AgentEngine(store, async () => ({}), (snap) => { published.push(snap); });
  onCleanup(() => engine.close());

  const mockConn = {
    provider: "openai",
    baseUrl: "https://example.invalid/v1",
    apiKey: "sk-test",
    model: "gpt-test",
    primaryLanguage: "zh",
  };
  const matter = await engine.handle("matter_create", {
    requestId: "req-delete-1",
    title: "待删除任务",
    text: "测试完整级联删除",
    ownerAgentId: "agent:coder",
  });
  const keepMatter = await engine.handle("matter_create", {
    requestId: "req-keep-1",
    title: "保留的任务",
    text: "不应被误删",
    ownerAgentId: "agent:coder",
  });

  const sub = store.createBackgroundTask({
    requestId: `sub:${matter.task.id}:1`,
    title: "关联子任务",
    text: "子步骤",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.begin({
    requestId: "del-run-1",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.workspace.createApproval({
    channelId: matter.task.channelId,
    taskId: sub.id,
    rootTaskId: matter.task.id,
    agentId: "agent:coder",
    actionKind: "owner_escalation",
    title: "阻塞确认",
    summary: "待确认",
  });
  store.workspace.upsertDocument({
    channelId: matter.task.channelId,
    rootTaskId: matter.task.id,
    docKey: "plan",
    title: "待删计划",
    kind: "plan",
    content: "# Plan",
    authorType: "agent",
    authorAgentId: "agent:coder",
  });

  const beforePublish = published.length;
  const res = await engine.handle("matter_delete", { taskId: matter.task.id });
  assert.equal(res.deleted, true);
  assert.ok(res.deletedIds.includes(matter.task.id));
  assert.ok(res.deletedIds.includes(sub.id));
  assert.ok(published.length > beforePublish);

  // Deleted matter & related records are completely gone; unrelated matter stays intact.
  assert.equal(store.background.findTask(matter.task.id), undefined);
  assert.equal(store.background.findTask(sub.id), undefined);
  assert.equal(store.workspace.listDocuments({ rootTaskId: matter.task.id }).length, 0);
  assert.equal(store.workspace.listApprovals({ limit: 20 }).filter((a) => a.rootTaskId === matter.task.id).length, 0);
  assert.equal(store.workspace.listMail({ rootTaskId: matter.task.id }).length, 0);
  assert.ok(store.background.findTask(keepMatter.task.id));

  // Deleting an already-deleted task is an idempotent no-op.
  const again = await engine.handle("matter_delete", { taskId: matter.task.id });
  assert.equal(again.deleted, false);
});

test("getMatterXray exposes live tool timings and places mid-turn review cards between pre-review and post-review work", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Complete Round 1 so the active lead turn is a follow-up (matching multi-turn collaboration).
  const matter = engine.handle("matter_create", {
    title: "Keyline 小工具 1.0.1",
    text: "实现并交付 1.0.1",
    ownerAgentId: "agent:coder",
  });
  const r1 = store.begin({
    requestId: "interleave-root-1",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.saveAssistant(r1.id, r1.assistantId, "首轮完成。");
  store.finish(r1.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "首轮完成。");

  await pause(5);
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "修复并找审校复核" });
  const [f1] = store.listFollowupsForMatter(matter.task.id, false);
  assert.ok(f1);

  const f1Run = store.begin({
    requestId: "interleave-f1-run",
    text: f1.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, f1.text, f1.id);

  await pause(5);
  store.toolStart(f1Run.id, "t-pre-1", "command_execution", "pytest", '{"command":"pytest"}');
  await pause(5);
  store.toolEnd(f1Run.id, "t-pre-1", "command_execution", undefined, "20 passed");

  // Queue a second follow-up while f1 is running — it must stay below f1's active span and mid-turn review.
  await pause(5);
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "之后再顺便打个包" });
  const followups = store.listFollowupsForMatter(matter.task.id, false);
  const f2 = followups[1];
  assert.ok(f2);

  // Mid-turn review request sent by f1 + woken reviewer subtask completes.
  await pause(5);
  const reviewMail = store.workspace.sendMail({
    channelId: matter.task.channelId,
    taskId: f1.id,
    rootTaskId: matter.task.id,
    fromAgentId: "agent:coder",
    toAgentId: "agent:reviewer",
    kind: "review_request",
    subject: "复核 1.0.1 最终改动",
    body: "请独立复核...",
  });
  const reviewSub = store.createBackgroundTask({
    requestId: `mail:${reviewMail.id}:rev`,
    title: `响应协作消息：${reviewMail.subject}`,
    text: reviewMail.body,
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    creatorAgentId: "agent:coder",
    parentTaskId: f1.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  await pause(5);
  const subRun = store.begin({
    requestId: "interleave-sub-run",
    text: reviewSub.text,
    channelId: matter.task.channelId,
    agentId: "agent:reviewer",
    connection: mockConn,
  }, reviewSub.text, reviewSub.id);
  store.saveAssistant(subRun.id, subRun.assistantId, "复核通过，可继续安装。");
  store.finish(subRun.id, "completed");

  // f1 continues executing a post-review command (still running!).
  await pause(5);
  store.toolStart(f1Run.id, "t-post-1", "command_execution", "node upgrade.mjs", '{"command":"node upgrade.mjs"}');

  const xray = engine.handle("matter_xray", { taskId: matter.task.id });
  const f1RunSummary = xray.runsByTask?.[f1.id];
  assert.ok(f1RunSummary);
  assert.equal(f1RunSummary.tools.length, 2);
  assert.ok(typeof f1RunSummary.tools[0].startedAt === "number", "pre-review tool must expose startedAt");
  assert.ok(typeof f1RunSummary.tools[1].startedAt === "number", "post-review tool must expose startedAt");
  assert.ok(
    f1RunSummary.updatedAt >= f1RunSummary.tools[1].startedAt,
    "running run updatedAt must reflect latest live tool activity",
  );

  const model = buildMatterThreadModel({
    matter: xray.matter,
    timeline: xray.timeline,
    rootRunSummary: xray.runsByTask?.[matter.task.id],
    runsByTask: xray.runsByTask,
  });
  const ids = model.entries.map((e) => e.id);
  const preSegIdx = ids.indexOf(`run-seg:${f1Run.id}:before:mail:${reviewMail.id}`);
  const reviewMailIdx = ids.indexOf(`mail:${reviewMail.id}`);
  const subDoneIdx = ids.indexOf(`subtask-done:${reviewSub.id}`);
  const f1Idx = ids.indexOf(`followup:${f1.id}`);
  const f2Idx = ids.indexOf(`followup:${f2.id}`);
  assert.ok(preSegIdx >= 0, `expected pre-review segment in ${JSON.stringify(ids)}`);
  assert.ok(preSegIdx < reviewMailIdx, "pre-review segment must appear before review request");
  assert.ok(reviewMailIdx < subDoneIdx, "review request must appear before reviewer completion");
  assert.ok(subDoneIdx < f1Idx, "reviewer completion must appear before continuing f1 live card");
  assert.ok(f1Idx < f2Idx, "queued f2 must remain below active f1");

  const preSeg = model.entries[preSegIdx];
  const f1Entry = model.entries[f1Idx];
  assert.deepEqual(preSeg.segment.tools.map((tool) => tool.id), ["t-pre-1"]);
  assert.equal(f1Entry.hasPriorSegments, true);
  assert.deepEqual(f1Entry.runSegment.tools.map((tool) => tool.id), ["t-post-1"]);
});




test("transitions matterPhase to completed when follow-up or final subtask finishes despite historical failed/interrupted subtasks", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);

  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const matter = engine.handle("matter_create", {
    title: "制作 superun 多仓 MR 与分支管理看板",
    text: "实现多仓分支管理小工具",
    ownerAgentId: "agent:coder",
  });

  // Simulate root interrupted on an earlier app restart.
  const rootRun = store.begin({
    requestId: "stale-root-run",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.finish(rootRun.id, "interrupted", "应用关闭或重启，本次运行被中断。已有进展已保留。");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "interrupted", "");
  assert.equal(engine.handle("matter_xray", { taskId: matter.task.id }).matter.matterPhase, "interrupted");

  // Create 3 subtasks: 1 completed, 1 historically failed (CLI timeout), 1 historically interrupted (app restart).
  const subDone = store.createBackgroundTask({
    requestId: "stale-sub-done",
    title: "复验 1.0.2 修正",
    text: "复验通过",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.skipBackgroundTask(subDone.id, "已完成复验");

  const subFailed = store.createBackgroundTask({
    requestId: "stale-sub-failed",
    title: "修复六项看板审查问题并验证交付",
    text: "旧步骤",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.failQueuedBackgroundTask(subFailed.id, "本地 CLI 执行超时。");

  const subInterrupted = store.createBackgroundTask({
    requestId: "stale-sub-interrupted",
    title: "响应协作消息：独立复核 Keyline 原生小工具",
    text: "重启中断的旧协作步骤",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const intSubRun = store.begin({
    requestId: "stale-sub-int-run",
    text: subInterrupted.text,
    channelId: matter.task.channelId,
    agentId: "agent:reviewer",
    connection: mockConn,
  }, subInterrupted.text, subInterrupted.id);
  store.finish(intSubRun.id, "interrupted", "应用关闭或重启，本次运行被中断。");
  store.recomputeMatterProgress(matter.task.id);

  // Boss sends follow-up -> supersedes stale interrupted root AND clears lingering root error.
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "你还在推进什么的？",
  });
  const afterInstruct = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterInstruct.matter.task.status, "completed");
  assert.equal(afterInstruct.matter.task.error, undefined);
  assert.equal(afterInstruct.matter.matterPhase, "running");

  // Complete the follow-up -> NO active work remains, so matterPhase MUST become 'completed' (NOT stay 'running'!).
  const followups = store.listFollowupsForMatter(matter.task.id, false);
  const f1 = followups.at(-1);
  const f1Run = store.begin({
    requestId: "stale-followup-run-1",
    text: f1.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, f1.text, f1.id);
  store.saveAssistant(f1Run.id, f1Run.assistantId, "这项看板我这边已经收工。");
  store.finish(f1Run.id, "completed");
  engine.orchestrator.onTaskRunFinished(f1.id, "completed", "这项看板我这边已经收工。");

  const afterFollowup = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterFollowup.matter.matterPhase, "completed");
  assert.equal(afterFollowup.matter.task.status, "completed");
  assert.equal(afterFollowup.matter.task.error, undefined);
  assert.equal(afterFollowup.matter.progressDone, 1);
  assert.equal(afterFollowup.matter.progressTotal, 3);
  assert.match(afterFollowup.matter.bossSummary, /已经收工/);

  // Manually skipping the two leftover subtasks on an already-completed matter must NOT spawn a spurious finalize followup
  // even when the owner has an available external runtime provider!
  store.workspace.upsertProvider({
    id: "rt:fake-owner-cli",
    name: "Fake Owner CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: ["-e", "console.log('ok')"], promptMode: "stdin", outputMode: "plain_text" },
    available: true,
    enabled: true,
  });
  const coder = store.workspace.getAgent("agent:coder");
  store.workspace.upsertAgent({ ...coder, runtimeProviderId: "rt:fake-owner-cli" });
  const beforeFollowupCount = store.listFollowupsForMatter(matter.task.id, false).length;
  engine.handle("subtask_skip", { taskId: subFailed.id });
  engine.handle("subtask_skip", { taskId: subInterrupted.id });
  const afterSkips = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterSkips.matter.matterPhase, "completed");
  assert.equal(afterSkips.matter.progressDone, 3);
  assert.equal(afterSkips.matter.progressTotal, 3);
  assert.equal(store.listFollowupsForMatter(matter.task.id, false).length, beforeFollowupCount);
});

test("startup recovery heals stale active matters without perturbing updated_at and distinguishes DAG-blocked subtasks", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store1 = new AgentStore(dir);
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  seedTestTeam(store1.workspace);
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  // Matter A: completed root + historical failed/interrupted subtasks + zero active work, stuck in matter_phase='running'.
  const matterA = store1.createBackgroundTask({
    requestId: "heal-a",
    title: "卡在推进中的历史事项",
    text: "历史事项",
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
    matterPhase: "running",
  });
  const runA = store1.begin({
    requestId: "heal-a-run",
    text: matterA.text,
    channelId: matterA.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matterA.text, matterA.id);
  store1.finish(runA.id, "completed");
  const subA1 = store1.createBackgroundTask({
    requestId: "heal-a-sub1",
    title: "超时旧步骤",
    text: "x",
    channelId: matterA.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matterA.id,
    rootTaskId: matterA.id,
    taskKind: "subtask",
  });
  store1.failQueuedBackgroundTask(subA1.id, "本地 CLI 执行超时。");
  store1.db.prepare("UPDATE background_tasks SET matter_phase = 'running', error = '应用关闭或重启，本次运行被中断。', updated_at = 1700000000000 WHERE id = ?")
    .run(matterA.id);

  // Matter B: completed root + failed sub1 + queued sub2 blocked on sub1, stuck in matter_phase='running'.
  const matterB = store1.createBackgroundTask({
    requestId: "heal-b",
    title: "DAG 被失败步骤阻塞的事项",
    text: "阻塞事项",
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
    matterPhase: "running",
  });
  const runB = store1.begin({
    requestId: "heal-b-run",
    text: matterB.text,
    channelId: matterB.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matterB.text, matterB.id);
  store1.finish(runB.id, "completed");
  const subB1 = store1.createBackgroundTask({
    requestId: "heal-b-sub1",
    title: "前置步骤",
    text: "b1",
    channelId: matterB.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matterB.id,
    rootTaskId: matterB.id,
    taskKind: "subtask",
  });
  const subB2 = store1.createBackgroundTask({
    requestId: "heal-b-sub2",
    title: "后置步骤",
    text: "b2",
    channelId: matterB.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matterB.id,
    rootTaskId: matterB.id,
    taskKind: "subtask",
  });
  store1.workspace.addDependency(subB2.id, subB1.id);
  store1.failQueuedBackgroundTask(subB1.id, "执行失败");
  store1.db.prepare("UPDATE background_tasks SET matter_phase = 'running' WHERE id = ?").run(matterB.id);

  // Matter C: completed root + interrupted sub1 + queued sub2 blocked on sub1, stuck in matter_phase='running'.
  const matterC = store1.createBackgroundTask({
    requestId: "heal-c",
    title: "DAG 被重启中断阻塞的事项",
    text: "中断阻塞事项",
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
    matterPhase: "running",
  });
  const runC = store1.begin({
    requestId: "heal-c-run",
    text: matterC.text,
    channelId: matterC.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matterC.text, matterC.id);
  store1.finish(runC.id, "completed");
  const subC1 = store1.createBackgroundTask({
    requestId: "heal-c-sub1",
    title: "中断前置步骤",
    text: "c1",
    channelId: matterC.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matterC.id,
    rootTaskId: matterC.id,
    taskKind: "subtask",
  });
  const subC2 = store1.createBackgroundTask({
    requestId: "heal-c-sub2",
    title: "后置步骤",
    text: "c2",
    channelId: matterC.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matterC.id,
    rootTaskId: matterC.id,
    taskKind: "subtask",
  });
  store1.workspace.addDependency(subC2.id, subC1.id);
  const subC1Run = store1.begin({
    requestId: "heal-c-sub1-run",
    text: subC1.text,
    channelId: matterC.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, subC1.text, subC1.id);
  store1.finish(subC1Run.id, "interrupted", "应用重启中断");
  store1.db.prepare("UPDATE background_tasks SET matter_phase = 'running' WHERE id = ?").run(matterC.id);

  store1.close();
  unregisterStore1Cleanup();

  // Reopen store -> startup self-healing runs automatically!
  const store2 = new AgentStore(dir);
  onCleanup(() => store2.close());

  const healedA = store2.background.findTask(matterA.id);
  assert.equal(healedA?.matterPhase, "completed");
  assert.equal(healedA?.error, undefined);
  assert.equal(healedA?.updatedAt, 1700000000000);
  assert.equal(store2.getMatterXray(matterA.id).matter.matterPhase, "completed");

  const healedB = store2.background.findTask(matterB.id);
  assert.equal(healedB?.matterPhase, "needs_boss");
  assert.equal(store2.getMatterXray(matterB.id).matter.matterPhase, "needs_boss");

  const healedC = store2.background.findTask(matterC.id);
  assert.equal(healedC?.matterPhase, "interrupted");
  assert.equal(store2.getMatterXray(matterC.id).matter.matterPhase, "interrupted");
});

test("supports team_skip_subtask MCP tool, reconciles recovery completion without active work, and heals matter_cancel_followup", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const matter = engine.handle("matter_create", {
    title: "协作子任务关闭与排查收尾验证",
    text: "测试 team_skip_subtask 与 recovery 收尾",
    ownerAgentId: "agent:coder",
  });
  const rootRun = store.begin({
    requestId: "skip-mcp-root",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.finish(rootRun.id, "completed");

  const sub1 = store.createBackgroundTask({
    requestId: "skip-mcp-sub1",
    title: "超时旧复核",
    text: "step1",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const sub2 = store.createBackgroundTask({
    requestId: "skip-mcp-sub2",
    title: "下游收尾步骤",
    text: "step2",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.workspace.addDependency(sub2.id, sub1.id);
  store.failQueuedBackgroundTask(sub1.id, "本地 CLI 超时");
  engine.orchestrator.onTaskRunFinished(sub1.id, "failed", "");
  assert.equal(engine.handle("matter_xray", { taskId: matter.task.id }).matter.matterPhase, "recovering");
  assert.equal(store.workspace.areDependenciesMet(sub2.id), false);

  // Start the spawned recovery task and call team_skip_subtask via the Local MCP Bridge.
  const recoveryTask = store.background.listSubtasksForMatter(matter.task.id, true)
    .find((item) => item.taskKind === "recovery");
  assert.ok(recoveryTask);
  const recRun = store.begin({
    requestId: "skip-mcp-rec",
    text: recoveryTask.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, recoveryTask.text, recoveryTask.id);
  const coder = store.workspace.getAgent("agent:coder");
  const leaderGrant = {
    runId: recRun.id,
    taskId: recoveryTask.id,
    rootTaskId: matter.task.id,
    channelId: matter.task.channelId,
    agentId: coder.id,
    role: "leader",
    agent: coder,
    taskDir: dir,
    cwd: dir,
  };
  assert.ok(engine.mcp.toolsForGrant(leaderGrant).some((tool) => tool.name === "team_subtask_recover"));
  const callRes = await engine.mcp.handleRpc(leaderGrant, "tools/call", {
    name: "team_subtask_recover",
    arguments: { taskId: sub1.id, action: "skip", reason: "已由新轮次独立复核覆盖" },
  });
  const payload = JSON.parse(callRes.content[0].text);
  assert.equal(payload.skipped, true);
  assert.equal(store.background.findTask(sub1.id)?.status, "completed");
  assert.equal(store.workspace.areDependenciesMet(sub2.id), true);

  // Complete sub2 and finish recovery -> matter settles cleanly to 'completed' (never stuck in 'running' or 'recovering').
  store.skipBackgroundTask(sub2.id, "下游步骤已完成");
  store.finish(recRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(recoveryTask.id, "completed", "已跳过旧步骤并完成交付。");
  assert.equal(engine.handle("matter_xray", { taskId: matter.task.id }).matter.matterPhase, "completed");

  // Queue a follow-up on the completed matter, then cancel it before it runs -> must reconcile back to 'completed'!
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "临时加一句" });
  const queuedFollowup = store.listFollowupsForMatter(matter.task.id, false).at(-1);
  assert.equal(queuedFollowup?.status, "queued");
  assert.equal(engine.handle("matter_xray", { taskId: matter.task.id }).matter.matterPhase, "running");

  const afterCancel = engine.handle("matter_cancel_followup", { taskId: queuedFollowup.id });
  assert.equal(afterCancel.matter.matterPhase, "completed");

  // Completing a replacement subtask while an older historical subtask remains failed must settle to 'completed' (never stuck in 'running').
  const oldFailedSub = store.createBackgroundTask({
    requestId: "skip-mcp-old-failed",
    title: "历史超时协作步骤",
    text: "old",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.failQueuedBackgroundTask(oldFailedSub.id, "超时");
  const replacementSub = store.createBackgroundTask({
    requestId: "skip-mcp-replacement",
    title: "新轮次复核步骤",
    text: "new",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.updateMatterMeta(matter.task.id, { matterPhase: "running" });
  const repRun = store.begin({
    requestId: "skip-mcp-rep-run",
    text: replacementSub.text,
    channelId: matter.task.channelId,
    agentId: "agent:reviewer",
    connection: mockConn,
  }, replacementSub.text, replacementSub.id);
  store.finish(repRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(replacementSub.id, "completed", "新轮次复核完成");
  assert.equal(engine.handle("matter_xray", { taskId: matter.task.id }).matter.matterPhase, "completed");
});

test("interrupted matters resume cleanly when user sends a follow-up instruction", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const matter = engine.handle("matter_create", {
    title: "遗留中断任务续跑验证",
    text: "继续完成接口迁移",
    ownerAgentId: "agent:coder",
  });
  store.db.prepare(`UPDATE background_tasks
    SET status = 'interrupted', matter_phase = 'interrupted', disposition = 'needs_action',
        error = '应用关闭或重启，本次运行被中断。已有进展已保留。',
        boss_summary = '应用关闭或重启，本次运行被中断。已有进展已保留。'
    WHERE id = ?`).run(matter.task.id);

  const xray = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(xray.matter.matterPhase, "interrupted");

  const resumed = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "请承接中断前的进展继续完成接口迁移",
  });
  assert.equal(resumed.matter.matterPhase, "running");
  assert.equal(resumed.matter.disposition, "in_progress");
  const resumeMail = resumed.timeline.find((e) => e.kind === "mail" && e.subKind === "boss_instruction");
  assert.ok(resumeMail);
});

test("root matter and followup failures route to lightweight RuntimeRecoveryCard without creating approval escalations", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const matter = engine.handle("matter_create", {
    title: "苹果审核被拒绝了，看下是什么情况",
    text: "查一下 App Store 拒审原因",
    ownerAgentId: "agent:coder",
  });

  // 1. Root matter failure marks matter interrupted/needs_action for RuntimeRecoveryCard with ZERO approval cards
  store.failQueuedBackgroundTask(matter.task.id, "ACP 执行超时。");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "failed", "");
  assert.equal(store.workspace.listApprovals({ rootTaskId: matter.task.id, status: "pending" }).length, 0);
  const rootXray = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(rootXray.matter.matterPhase, "interrupted");
  assert.equal(rootXray.matter.disposition, "needs_action");
  assert.equal(rootXray.matter.task.status, "failed");
  assert.match(rootXray.matter.bossSummary ?? "", /ACP 执行超时/);

  // 2. Followup failure also routes to lightweight recovery without polluting Approvals
  const followup = store.createBackgroundTask({
    requestId: "req-followup-fail-title",
    title: "老板补充指示：重跑发版脚本",
    text: "重跑 publish.sh",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "followup",
  });
  store.failQueuedBackgroundTask(followup.id, "ACP 执行超时。");
  engine.orchestrator.onTaskRunFinished(followup.id, "failed", "");
  assert.equal(store.workspace.listApprovals({ rootTaskId: matter.task.id, status: "pending" }).length, 0);
  const followupXray = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(followupXray.matter.matterPhase, "interrupted");
  assert.equal(followupXray.matter.disposition, "needs_action");
  assert.match(followupXray.matter.bossSummary ?? "", /ACP 执行超时/);
});

test("matter_stop_turn aborts only the active conversation turn without cancelling or closing the Matter", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  // 1. Round 1 running -> composer stop (matter_stop_turn) stops only the turn and keeps the Matter open in needs_review
  const matter = engine.handle("matter_create", {
    title: "重构登录流程",
    text: "帮我梳理并重构登录流程",
    ownerAgentId: "agent:coder",
  });
  const r1 = store.begin({
    requestId: "r1-stop-turn",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.saveAssistant(r1.id, r1.assistantId, "先梳理一下当前登录入口…");

  const r1StopRes = engine.handle("matter_stop_turn", { taskId: matter.task.id });
  assert.equal(r1StopRes.xray.matter.matterPhase, "stopped");
  assert.equal(r1StopRes.xray.matter.disposition, "needs_action");
  assert.equal(r1StopRes.xray.matter.interactionState, "needs_review");
  assert.equal(r1StopRes.xray.matter.task.status, "stopped");
  assert.equal(r1StopRes.xray.matter.lastViewedAt, r1StopRes.xray.matter.lastDeliveredAt);

  // Even when async onTaskRunFinished("stopped") settles afterward, Matter stays stopped/needs_review (never cancelled!)
  engine.orchestrator.onTaskRunFinished(matter.task.id, "stopped", "先梳理一下当前登录入口…");
  const afterR1Settle = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterR1Settle.matter.matterPhase, "stopped");
  assert.equal(afterR1Settle.matter.disposition, "needs_action");
  assert.equal(afterR1Settle.matter.interactionState, "needs_review");

  // User can immediately continue the conversation with matter_instruct without reopening a cancelled task
  const resumed = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "先只改 OAuth 回调，不要动密码登录",
  });
  assert.equal(resumed.matter.matterPhase, "running");
  assert.equal(resumed.matter.disposition, "in_progress");
  const f1 = store.listFollowupsForMatter(matter.task.id, false)[0];
  assert.ok(f1);

  // 2. Round 2 follow-up running -> composer stop aborts only f1 and keeps the Matter open
  const f1Run = store.begin({
    requestId: "f1-stop-turn",
    text: f1.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, f1.text, f1.id);
  store.saveAssistant(f1Run.id, f1Run.assistantId, "正在检查 OAuth 回调…");

  const f1StopRes = engine.handle("matter_stop_turn", { taskId: matter.task.id });
  assert.equal(f1StopRes.xray.matter.matterPhase, "stopped");
  assert.equal(f1StopRes.xray.matter.disposition, "needs_action");
  assert.equal(f1StopRes.xray.matter.interactionState, "needs_review");
  assert.equal(store.background.task(f1.id).status, "stopped");

  engine.orchestrator.onTaskRunFinished(f1.id, "stopped", "正在检查 OAuth 回调…");
  const afterF1Settle = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterF1Settle.matter.matterPhase, "stopped");
  assert.equal(afterF1Settle.matter.disposition, "needs_action");
  assert.equal(afterF1Settle.matter.interactionState, "needs_review");

  // 3. Explicit task termination (background_stop on root Matter) marks cancelled + closed, even from stopped phase
  engine.handle("background_stop", { taskId: matter.task.id });
  const afterTerminate = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterTerminate.matter.matterPhase, "cancelled");
  assert.equal(afterTerminate.matter.disposition, "closed");
  assert.equal(afterTerminate.matter.interactionState, "closed");

  // Late async settlement of a previously aborted run must NEVER downgrade cancelled back to stopped
  engine.orchestrator.onTaskRunFinished(f1.id, "stopped", "晚到的停止结算");
  const afterLateSettle = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterLateSettle.matter.matterPhase, "cancelled");
  assert.equal(afterLateSettle.matter.disposition, "closed");
  assert.equal(afterLateSettle.matter.interactionState, "closed");
});

test("matter_stop_turn preserves queued followups and running subtasks while stopping only the live conversation turn", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const matter = engine.handle("matter_create", {
    title: "并行队列与子步骤隔离测试",
    text: "初始任务",
    ownerAgentId: "agent:coder",
  });
  const r1 = store.begin({
    requestId: "r1-preserve-test",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.finish(r1.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "首轮完成");

  // Enqueue f1 and start running it, then queue f2 behind f1
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "跟进1" });
  const f1 = store.listFollowupsForMatter(matter.task.id, false)[0];
  store.begin({
    requestId: "f1-preserve-run",
    text: f1.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, f1.text, f1.id);
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "跟进2", deliveryMode: "queue" });
  const followupsBefore = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followupsBefore.length, 2);
  const f2 = followupsBefore[1];
  assert.equal(f2.status, "queued");

  // Stop only the currently running turn (f1) -> f2 stays queued and Matter stays running
  const res = engine.handle("matter_stop_turn", { taskId: matter.task.id });
  assert.equal(store.background.task(f1.id).status, "stopped");
  assert.equal(store.background.task(f2.id).status, "queued");
  assert.equal(res.xray.matter.matterPhase, "running");

  // Stopping a single subtask does NOT cancel/close the parent Matter
  const sub = store.createBackgroundTask({
    requestId: "sub-preserve-1",
    title: "子步骤1",
    text: "执行子步骤",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  engine.handle("matter_cancel_followup", { taskId: f2.id });
  engine.handle("background_stop", { taskId: sub.id });
  const afterSubStop = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(store.background.task(sub.id).status, "stopped");
  assert.notEqual(afterSubStop.matter.matterPhase, "cancelled");
  assert.equal(afterSubStop.matter.interactionState, "needs_review");
});

test("background_retry stops queued and running owner recoveries, revokes MCP token, and guards running subtasks from duplicate requeue", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  const matter = engine.handle("matter_create", {
    title: "个推修复与自救防竞态",
    text: "修复归属校验并完成复核",
    ownerAgentId: "agent:coder",
  });
  const rootRun = store.begin({
    requestId: "rec-race-root",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "首轮完成");

  const sub = store.createBackgroundTask({
    requestId: "relay:revision:sub1",
    title: "修改：个推第八轮复审退回",
    text: "修复归属校验",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    creatorAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  store.failQueuedBackgroundTask(sub.id, "CLI 异常中断");
  engine.orchestrator.onTaskRunFinished(sub.id, "failed", "");

  const recTask = store.background.listSubtasksForMatter(matter.task.id, true)
    .find((item) => item.taskKind === "recovery");
  assert.ok(recTask, "triggerOwnerRecovery should spawn a recovery task");

  // Simulate the recovery task actively running with an issued MCP token and AbortController.
  const recRun = store.begin({
    requestId: "rec-race-rec-run",
    text: recTask.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, recTask.text, recTask.id);
  const coder = store.workspace.getAgent("agent:coder");
  const issued = await engine.mcp.issueToken({
    runId: recRun.id,
    channelId: matter.task.channelId,
    agentId: coder.id,
    taskId: recTask.id,
    rootTaskId: matter.task.id,
    role: "leader",
    agent: coder,
    taskDir: dir,
    cwd: dir,
  });
  const recAbort = new AbortController();
  engine.backgroundRuns.set(recRun.id, {
    id: recRun.id,
    assistantId: recRun.assistantId,
    channelId: matter.task.channelId,
    agentId: coder.id,
    phase: "thinking",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: recTask.id,
    rootTaskId: matter.task.id,
    externalAbort: recAbort,
    mcpToken: issued.token,
  });

  // User clicks manual Retry on the failed subtask -> must stop the running recovery and revoke its MCP token!
  engine.handle("background_retry", { taskId: sub.id });
  assert.equal(store.background.task(sub.id).status, "queued");
  assert.equal(recAbort.signal.aborted, true, "running recovery must be aborted when failed subtask is retried");
  assert.equal(engine.backgroundRuns.get(recRun.id)?.stopRequested, true);
  assert.equal(engine.mcp.grants.has(issued.token), false, "superseded recovery MCP token must be revoked immediately");

  // Start the retried subtask and verify team_retry_subtask & store guards refuse to overwrite a running subtask!
  const retryRun = store.begin({
    requestId: "rec-race-retry-run",
    text: sub.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, sub.text, sub.id);
  assert.equal(store.background.task(sub.id).status, "running");

  const lateRes = await engine.mcp.handleRpc({
    runId: recRun.id,
    taskId: recTask.id,
    channelId: matter.task.channelId,
    agentId: coder.id,
    role: "leader",
    agent: coder,
    taskDir: dir,
    cwd: dir,
  }, "tools/call", {
    name: "team_retry_subtask",
    arguments: { taskId: sub.id, feedback: "重复自救重试" },
  });
  const latePayload = JSON.parse(lateRes.content[0].text);
  assert.equal(latePayload.alreadyActive, true, "team_retry_subtask must not overwrite a running subtask");
  assert.equal(store.background.task(sub.id).status, "running");
  assert.equal(store.background.task(sub.id).runId, retryRun.id);

  assert.throws(
    () => store.requeueTaskWithFeedback(sub.id, "不应覆盖运行中任务"),
    /正在执行中/,
  );
  assert.throws(
    () => store.reassignBackgroundTask(sub.id, "agent:reviewer", "不应覆盖运行中任务"),
    /正在执行中/,
  );
});

test("subtask that already dispatched a live downstream review before failing does not trigger erroneous owner recovery", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  const matter = engine.handle("matter_create", {
    title: "交棒后异常退出的子步骤",
    text: "修改后交由独立审查",
    ownerAgentId: "agent:coder",
  });
  const rootRun = store.begin({
    requestId: "handed-off-root",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "首轮完成");

  const devSub = store.createBackgroundTask({
    requestId: "relay:revision:handed-off-sub",
    title: "修改：修复边界条件",
    text: "修完后发复核",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const devRun = store.begin({
    requestId: "handed-off-dev-run",
    text: devSub.text,
    channelId: matter.task.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, devSub.text, devSub.id);

  // Subtask dispatches review turn while running, then exits abnormally before teardown completes.
  const dispatched = engine.orchestrator.dispatchMatterReview({
    rootTaskId: matter.task.id,
    sourceTaskId: devSub.id,
    reviewerAgentId: "agent:reviewer",
    requestedBy: "agent",
    callerAgentId: "agent:coder",
    objective: "核查边界条件修复",
    deferTick: true,
  });
  assert.ok(dispatched.reviewTask);
  store.finish(devRun.id, "failed", "进程收尾超时");
  engine.orchestrator.onTaskRunFinished(devSub.id, "failed", "已交由审校官复核");

  const recoveries = store.background.listSubtasksForMatter(matter.task.id, true)
    .filter((item) => item.taskKind === "recovery");
  assert.equal(recoveries.length, 0, "must NOT spawn redundant recovery after subtask already handed off to review");
  const failureMails = store.workspace.listMail({ rootTaskId: matter.task.id, limit: 50 })
    .filter((m) => m.kind === "failure_report");
  assert.equal(failureMails.length, 0);
  assert.equal(store.background.task(matter.task.id).matterPhase, "running");
});

test("abnormal_exit_recovery_resume skips superseded recovery tasks when resuming an interrupted subtask", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v2-");
  const store1 = new AgentStore(dir);
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  seedTestTeam(store1.workspace);
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };

  const matter = store1.createBackgroundTask({
    requestId: "resume-skip-matter",
    title: "崩溃恢复不重启冗余自救",
    text: "执行步骤",
    channelId: "channel:general",
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
    matterPhase: "running",
  });
  const rootRun = store1.begin({
    requestId: "resume-skip-root",
    text: matter.text,
    channelId: matter.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, matter.text, matter.id);
  store1.finish(rootRun.id, "completed");

  const sub = store1.createBackgroundTask({
    requestId: "resume-skip-rec-sub",
    title: "修复步骤",
    text: "修复问题",
    channelId: matter.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "subtask",
  });
  const rec = store1.createBackgroundTask({
    requestId: `recovery:${sub.id}:1:abcd1234`,
    title: `负责人内部排查：${sub.title}`,
    text: "内部排查",
    channelId: matter.channelId,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "recovery",
  });
  // Simulate crash while BOTH the recovery task and the subtask were running simultaneously.
  store1.begin({
    requestId: "resume-skip-rec-run",
    text: rec.text,
    channelId: matter.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, rec.text, rec.id);
  store1.begin({
    requestId: "resume-skip-sub-run",
    text: sub.text,
    channelId: matter.channelId,
    agentId: "agent:coder",
    connection: mockConn,
  }, sub.text, sub.id);
  store1.close();
  unregisterStore1Cleanup();

  const store2 = new AgentStore(dir, {
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-rec-2",
    previousSessionId: "sess-rec-1",
    previousSessionStartedAt: Date.now() - 60_000,
  });
  onCleanup(() => store2.close());
  const engine2 = new AgentEngine(store2, async () => ({}), () => {});
  onCleanup(() => engine2.close());

  const bundle = engine2.handle("channel_workspace_bundle", { channelId: matter.channelId });
  assert.ok(bundle.abnormalExitRecovery, "expected abnormalExitRecovery record after crash");
  const res = engine2.handle("abnormal_exit_recovery_resume", {
    recoveryId: bundle.abnormalExitRecovery.recoveryId,
  });
  assert.deepEqual(res.resumedIds, [`matter:${matter.id}`]);
  assert.equal(store2.background.task(sub.id).status, "queued", "interrupted subtask should be resumed");
  assert.notEqual(store2.background.task(rec.id).status, "queued", "superseded recovery targeting the resumed subtask must NOT be re-queued");
});





