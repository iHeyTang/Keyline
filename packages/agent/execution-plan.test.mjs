import assert from "node:assert/strict";
import test from "node:test";
import {
  extractExecutionPlanFromTool,
  formatExecutionPlanPromptBlock,
  isExecutionPlanToolName,
  mergeMatterExecutionPlan,
  summarizeExecutionPlanProgress,
} from "./execution-plan.ts";
import {
  buildRunTraceDigest,
  classifyToolExecution,
  summarizeRunTraceDigest,
  summarizeToolCallLabel,
} from "./execution-trace.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("extractExecutionPlanFromTool parses Claude TodoWrite, Codex update_plan, Keyline update_plan, and todo_list", () => {
  assert.equal(isExecutionPlanToolName("TodoWrite"), true);
  assert.equal(isExecutionPlanToolName("update_plan"), true);
  assert.equal(isExecutionPlanToolName("mcp__keyline__update_plan"), true);
  assert.equal(isExecutionPlanToolName("shell"), false);

  const claude = extractExecutionPlanFromTool(
    "TodoWrite",
    JSON.stringify({
      todos: [
        { content: "核查 SC 三仓线上基线", status: "completed" },
        { content: "归档并校验 Build 10", status: "in_progress" },
        { content: "上传至 TestFlight", status: "pending" },
      ],
    }),
  );
  assert.ok(claude);
  assert.equal(claude.items.length, 3);
  assert.equal(claude.items[0].status, "completed");
  assert.equal(claude.items[1].status, "in_progress");
  assert.equal(claude.items[2].status, "pending");

  const codex = extractExecutionPlanFromTool(
    "update_plan",
    JSON.stringify({
      explanation: "推进归档与上传",
      plan: [
        { step: "核查基线", status: "completed" },
        { step: "上传 TestFlight", status: "inProgress" },
        { step: "汇总结果", status: "pending" },
      ],
    }),
  );
  assert.ok(codex);
  assert.equal(codex.explanation, "推进归档与上传");
  assert.equal(codex.items[1].title, "上传 TestFlight");
  assert.equal(codex.items[1].status, "in_progress");

  const keyline = extractExecutionPlanFromTool(
    "update_plan",
    JSON.stringify({
      items: [
        { step: "步骤 A", status: "completed" },
        { step: "步骤 B", status: "blocked" },
      ],
    }),
  );
  assert.ok(keyline);
  assert.equal(keyline.items[1].status, "blocked");
});

test("mergeMatterExecutionPlan preserves timestamps across continuation rounds and resets on a new chain", () => {
  const plan1 = mergeMatterExecutionPlan(
    undefined,
    {
      items: [
        { title: "核查 SC 基线", status: "in_progress" },
        { title: "归档校验", status: "pending" },
        { title: "上传 TestFlight", status: "pending" },
      ],
    },
    { taskId: "t-root", agentId: "agent-dev", chainStartTaskId: "t-root", now: 1_000 },
  );
  assert.equal(plan1.revision, 1);
  assert.equal(plan1.steps[0].startedAt, 1_000);
  assert.equal(plan1.steps[0].finishedAt, undefined);
  assert.equal(plan1.chainStartTaskId, "t-root");

  // Continuation round (chainStartTaskId omitted): inherits chain & preserves step 1 id/startedAt
  const plan2 = mergeMatterExecutionPlan(
    plan1,
    {
      items: [
        { title: "核查 SC 基线", status: "completed" },
        { title: "归档校验", status: "in_progress" },
        { title: "上传 TestFlight", status: "pending" },
      ],
    },
    { taskId: "t-follow-1", agentId: "agent-dev", now: 5_000 },
  );
  assert.equal(plan2.revision, 2);
  assert.equal(plan2.steps[0].id, plan1.steps[0].id);
  assert.equal(plan2.steps[0].startedAt, 1_000);
  assert.equal(plan2.steps[0].finishedAt, 5_000);
  assert.equal(plan2.steps[1].startedAt, 5_000);
  assert.deepEqual(plan2.taskIds, ["t-root", "t-follow-1"]);

  const checkpoint = formatExecutionPlanPromptBlock(plan2);
  assert.ok(checkpoint);
  assert.match(checkpoint, /共 3 步，已完成 1 步/);
  assert.match(checkpoint, /\[已完成\] 核查 SC 基线/);
  assert.match(checkpoint, /\[进行中\] 归档校验/);
  assert.match(checkpoint, /\[待执行\] 上传 TestFlight/);

  // Once all steps complete, checkpoint prompt block returns undefined (0 extra tokens)
  const planDone = mergeMatterExecutionPlan(
    plan2,
    {
      items: [
        { title: "核查 SC 基线", status: "completed" },
        { title: "归档校验", status: "completed" },
        { title: "上传 TestFlight", status: "completed" },
      ],
    },
    { taskId: "t-follow-2", agentId: "agent-dev", now: 9_000 },
  );
  assert.equal(formatExecutionPlanPromptBlock(planDone), undefined);
  const progress = summarizeExecutionPlanProgress(planDone);
  assert.equal(progress.completed, 3);
  assert.equal(progress.pending, 0);

  // New human turn starts a fresh chainStartTaskId
  const planNewChain = mergeMatterExecutionPlan(
    planDone,
    {
      items: [{ title: "新需求步骤 1", status: "in_progress" }],
    },
    { taskId: "t-human-2", agentId: "agent-dev", chainStartTaskId: "t-human-2", now: 20_000 },
  );
  assert.equal(planNewChain.chainStartTaskId, "t-human-2");
  assert.deepEqual(planNewChain.taskIds, ["t-human-2"]);
  assert.equal(planNewChain.steps.length, 1);
});

test("command intent labels and traceDigest prefer explicit description/label while keeping raw command", () => {
  const claudeBash = {
    id: "tc-1",
    name: "Bash",
    input: JSON.stringify({
      command: "set -euo pipefail\nxcodebuild -exportArchive -archivePath app.xcarchive",
      description: "导出并校验 iOS 归档",
    }),
    status: "completed",
  };
  assert.equal(summarizeToolCallLabel("Bash", claudeBash.input), "导出并校验 iOS 归档");
  const step = classifyToolExecution(claudeBash, 1);
  assert.equal(step.kind, "command");
  assert.equal(step.title, "导出并校验 iOS 归档");
  assert.match(step.command ?? "", /xcodebuild -exportArchive/);

  // External command without description keeps truncated first line directly (no heuristic guessing)
  const rawCodex = {
    id: "tc-2",
    name: "command_execution",
    input: JSON.stringify({ command: "/bin/zsh -lc 'git status --short'" }),
    status: "completed",
  };
  assert.equal(classifyToolExecution(rawCodex, 2).title, "git status --short");

  // Failed async command + plan update produce concise traceDigest
  const digest = buildRunTraceDigest([
    claudeBash,
    {
      id: "tc-3",
      name: "mcp__keyline__async_command_start",
      input: JSON.stringify({
        label: "上传 TestFlight 归档",
        command: "xcrun altool --upload-app -f Build10.ipa",
      }),
      output: JSON.stringify({ exitCode: 70 }),
      status: "failed",
    },
    {
      id: "tc-4",
      name: "update_plan",
      input: JSON.stringify({
        items: [
          { step: "核查基线", status: "completed" },
          { step: "上传 TestFlight", status: "in_progress" },
        ],
      }),
      status: "completed",
    },
  ]);
  assert.ok(digest);
  assert.equal(digest.commandCount, 2);
  assert.equal(digest.failedLabel, "上传 TestFlight 归档");
  assert.equal(digest.failedExitCode, 70);
  assert.equal(digest.latestPlan?.length, 2);
  assert.equal(summarizeRunTraceDigest(digest), "上传 TestFlight 归档 · 退出码 70");
});

test("AgentStore persists MatterExecutionPlan across restarts and populates paged traceDigest", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-exec-plan-store-");
  const store = new AgentStore(dir);
  const cleanup1 = onCleanup(() => store.close());
  let matterId = "";
  try {
    const channel = store.workspace.listChannels()[0];
    const agent = store.workspace.listAgents()[0];
    const matter = store.background.createTask({
      requestId: "exec-plan-matter-1",
      title: "长任务发版验证",
      text: "核查三仓并上传 TestFlight",
      channelId: channel.id,
      assigneeAgentId: agent.id,
      taskKind: "matter",
      matterPhase: "running",
    }, 1_000);
    matterId = matter.id;
    const run = store.begin({
      requestId: "run-exec-plan-1",
      text: matter.text,
      channelId: channel.id,
      agentId: agent.id,
      backgroundTaskId: matter.id,
      backgroundOnly: true,
      connection: { provider: "openai", model: "gpt-5.4", apiKey: null },
    }, matter.text);
    store.background.start(matter.id, run.id, 1_100);
    store.toolStart(
      run.id,
      "t-cmd-1",
      "shell",
      "核查 SC 三仓提交",
      JSON.stringify({ label: "核查 SC 三仓提交", command: "git rev-parse HEAD" }),
    );
    store.toolEnd(run.id, "t-cmd-1", "shell", undefined, JSON.stringify({ ok: true }));
    store.toolEnd(
      run.id,
      "t-plan-1",
      "update_plan",
      undefined,
      undefined,
      {
        input: JSON.stringify({
          items: [
            { step: "核查 SC 三仓提交", status: "completed" },
            { step: "归档并校验 Build 10", status: "in_progress" },
            { step: "上传 TestFlight", status: "pending" },
          ],
        }),
      },
    );
    const savedPlan = store.recordMatterExecutionPlanFromTool(matter.id, {
      toolName: "update_plan",
      input: JSON.stringify({
        items: [
          { step: "核查 SC 三仓提交", status: "completed" },
          { step: "归档并校验 Build 10", status: "in_progress" },
          { step: "上传 TestFlight", status: "pending" },
        ],
      }),
      taskId: matter.id,
      agentId: agent.id,
      chainStartTaskId: matter.id,
      now: 2_000,
    });
    assert.ok(savedPlan);
    assert.equal(savedPlan.steps.length, 3);
    store.finish(run.id, "completed");
    store.background.finishRun(run.id, "completed", 3_000);
  } finally {
    store.close();
    cleanup1();
  }

  // Reopen store to verify durable SQLite persistence and paged traceDigest hydration
  const reopened = new AgentStore(dir);
  const cleanup2 = onCleanup(() => reopened.close());
  try {
    const xray = reopened.getMatterXray(matterId, { page: { limit: 20 } });
    assert.ok(xray.matter.executionPlan, "executionPlan must survive SQLite reopen");
    assert.equal(xray.matter.executionPlan.steps.length, 3);
    assert.equal(xray.matter.executionPlan.steps[0].status, "completed");
    assert.equal(xray.matter.executionPlan.steps[1].status, "in_progress");
    assert.equal(xray.matter.executionPlan.steps[2].status, "pending");

    const rootRun = xray.runsByTask[matterId];
    assert.ok(rootRun?.traceDigest, "paged MatterRunSummary must carry lightweight traceDigest");
    assert.equal(rootRun.traceDigest.commandCount, 1);
    assert.equal(rootRun.traceDigest.highlights[0], "核查 SC 三仓提交");
    assert.equal(rootRun.traceDigest.latestPlan?.length, 3);
  } finally {
    reopened.close();
    cleanup2();
  }
});
