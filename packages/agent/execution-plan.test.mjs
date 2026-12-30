import assert from "node:assert/strict";
import test from "node:test";
import {
  extractExecutionPlanFromTool,
  formatExecutionPlanPromptBlock,
  isExecutionPlanSemanticallyEqual,
  isExecutionPlanToolName,
  mergeMatterExecutionPlan,
  resolveActivePlanStepRouting,
  resolvePlanStepForSubagent,
  summarizeExecutionPlanProgress,
} from "./execution-plan.ts";
import {
  buildRunTraceDigest,
  classifyToolExecution,
  summarizeRunTraceDigest,
  summarizeToolCallLabel,
} from "./execution-trace.ts";
import { buildMcpToolsForGrant } from "./mcp/tool-catalog.ts";
import { handleWorkspaceMcpTool } from "./mcp/handlers-workspace.ts";
import { workspaceUpdatePlan } from "./pi-code-tools.ts";
import { PI_SUBAGENT_DESCRIPTOR } from "./pi-host-tools.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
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

  // Even when all current steps are marked completed, keep injecting the plan while the chain
  // is still waking up so the agent can dynamically append/adjust remaining steps until final delivery.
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
  const doneCheckpoint = formatExecutionPlanPromptBlock(planDone);
  assert.ok(doneCheckpoint, "continuing chain must still receive plan checkpoint even when existing steps are all completed");
  assert.match(doneCheckpoint, /已有 3 步已全部标记完成，但本轮尚未最终交付/);
  assert.match(doneCheckpoint, /追加或调整计划步骤/);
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

test("matter_plan_update MCP tool exposes to external CLIs, auto-allows in readonly, stays decoupled from docs, and deduplicates revision bumps", async (t) => {
  assert.equal(isExecutionPlanToolName("matter_plan_update"), true);
  assert.equal(isExecutionPlanToolName("mcp__keyline__matter_plan_update"), true);
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__matter_plan_update", "readonly").decision, "allow");
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__matter_plan_update", "workspace_write").decision, "allow");
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__matter_plan_update", "auto_approve").decision, "allow");

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mcp-plan-update-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const channel = store.workspace.listChannels()[0];
  const agent = store.workspace.listAgents()[0];
  const matter = store.background.createTask({
    requestId: "mcp-plan-matter-1",
    title: "FDE 服务端正式发布",
    text: "请先出方案再上线",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    taskKind: "matter",
    matterPhase: "running",
  }, 1_000);

  store.workspace.upsertDocument({
    channelId: channel.id,
    rootTaskId: matter.id,
    docKey: "fde-release.md",
    title: "FDE 服务端正式发布方案",
    kind: "doc",
    content: "# 发布方案\n\n1. 发布 glow\n2. 发布 agents\n3. 发布 center",
    authorType: "agent",
    authorAgentId: agent.id,
  }, 1_200);

  let matterChangedCount = 0;
  const ctx = {
    store,
    callbacks: {
      onMatterChanged: () => { matterChangedCount += 1; },
      onTaskCreated: () => {},
      onRunTriggered: () => {},
    },
  };

  // External CLI grant in a Matter gets `matter_plan_update`
  const externalGrant = {
    token: "tok-ext",
    agentId: agent.id,
    agent,
    channelId: channel.id,
    taskId: matter.id,
    rootTaskId: matter.id,
  };
  const externalTools = buildMcpToolsForGrant(externalGrant, ctx);
  assert.ok(externalTools.some((tool) => tool.name === "matter_plan_update"), "external CLIs must receive matter_plan_update in a Matter");

  // Keyline AI coding grant already has hosted `update_plan` and should not duplicate `matter_plan_update`
  const piCodeGrant = {
    ...externalGrant,
    piHostMode: "local",
    cwd: dir,
  };
  const piCodeTools = buildMcpToolsForGrant(piCodeGrant, ctx);
  assert.ok(piCodeTools.some((tool) => tool.name === "update_plan"));
  assert.equal(piCodeTools.some((tool) => tool.name === "matter_plan_update"), false);

  // Keyline AI non-coding grant (no cwd) gets `matter_plan_update`
  const piNonCodeGrant = {
    ...externalGrant,
    piHostMode: "local",
  };
  const piNonCodeTools = buildMcpToolsForGrant(piNonCodeGrant, ctx);
  assert.ok(piNonCodeTools.some((tool) => tool.name === "matter_plan_update"));

  // Invoke MCP handler with title + note (no document cross-linking)
  const res1 = await handleWorkspaceMcpTool(ctx, externalGrant, "matter_plan_update", {
    title: "FDE 服务端正式发布",
    steps: [
      { title: "发布 glow", status: "completed", note: "4/4 Pod 就绪" },
      { title: "发布 agents", status: "in_progress" },
      { title: "发布 center", status: "pending" },
    ],
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.revision, 1);
  assert.equal(res1.title, "FDE 服务端正式发布");
  assert.equal("linkedDoc" in res1, false);
  assert.match(res1.summary, /已完成 1\/3/);
  assert.match(res1.summary, /当前：发布 agents/);
  assert.equal(matterChangedCount, 1);

  // Identical repeat call must not spuriously bump revision
  const resRepeat = await handleWorkspaceMcpTool(ctx, externalGrant, "matter_plan_update", {
    title: "FDE 服务端正式发布",
    steps: [
      { title: "发布 glow", status: "completed", note: "4/4 Pod 就绪" },
      { title: "发布 agents", status: "in_progress" },
      { title: "发布 center", status: "pending" },
    ],
  });
  assert.equal(resRepeat.revision, 1, "semantic no-op update must not bump revision");

  // Prompt checkpoint includes title and step progress guidance, without proposal-doc coupling
  const persisted = store.getMatterExecutionPlan(matter.id);
  assert.ok(persisted);
  assert.equal(isExecutionPlanSemanticallyEqual(persisted, persisted), true);
  const promptBlock = formatExecutionPlanPromptBlock(persisted);
  assert.ok(promptBlock);
  assert.match(promptBlock, /当前推进链计划「FDE 服务端正式发布」/);
  assert.doesNotMatch(promptBlock, /关联方案文档/);
  assert.match(promptBlock, /matter_plan_update/);

  // Follow-up turn starts a fresh step chain without auto-linking any document
  const followup = store.background.createTask({
    requestId: "mcp-plan-followup-1",
    title: "确认按方案执行",
    text: "按方案开工",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  }, 5_000);
  const followupPlan = store.recordMatterExecutionPlanFromTool(matter.id, {
    toolName: "TodoWrite",
    input: JSON.stringify({
      todos: [
        { content: "发布 glow", status: "in_progress" },
        { content: "发布 agents", status: "pending" },
      ],
    }),
    taskId: followup.id,
    agentId: agent.id,
    now: 5_500,
  });
  assert.ok(followupPlan);
  assert.equal(followupPlan.chainStartTaskId, followup.id);
  assert.equal("linkedDocId" in followupPlan, false);

  const unrelatedFollowup = store.background.createTask({
    requestId: "mcp-plan-followup-unrelated",
    title: "顺便核查日志",
    text: "顺便查一下昨天的错误日志",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  }, 6_000);
  const unrelatedPlan = store.recordMatterExecutionPlanFromTool(matter.id, {
    toolName: "TodoWrite",
    input: JSON.stringify({
      todos: [
        { content: "检索错误日志", status: "in_progress" },
        { content: "输出排查结论", status: "pending" },
      ],
    }),
    taskId: unrelatedFollowup.id,
    agentId: agent.id,
    now: 6_500,
  });
  assert.ok(unrelatedPlan);

  // Async continuation turn from `unrelatedFollowup` preserves task attribution even when steps are unchanged
  const asyncCont = store.background.createTask({
    requestId: "mcp-plan-async-cont-1",
    title: "异步续跑",
    text: "后台命令完成",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  }, 7_000);
  store.workspace.sendMail({
    channelId: channel.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    fromAgentId: agent.id,
    toAgentId: agent.id,
    kind: "boss_instruction",
    subject: "后台命令完成",
    body: "继续处理",
    metadata: {
      triggerKind: "async_command_completed",
      followupTaskId: asyncCont.id,
      asyncSourceTaskId: unrelatedFollowup.id,
    },
  }, 7_000);
  const contPlan = store.recordMatterExecutionPlanFromTool(matter.id, {
    toolName: "TodoWrite",
    input: JSON.stringify({
      todos: [
        { content: "检索错误日志", status: "in_progress" },
        { content: "输出排查结论", status: "pending" },
      ],
    }),
    taskId: asyncCont.id,
    agentId: agent.id,
    now: 7_500,
  });
  assert.ok(contPlan);
  assert.equal(contPlan.chainStartTaskId, unrelatedFollowup.id);
  assert.equal(contPlan.updatedByTaskId, asyncCont.id);
  assert.ok(contPlan.taskIds?.includes(asyncCont.id), "continuation turn must record its taskId even when steps stay identical");

  // Multi-hop async continuation (`unrelatedFollowup` -> `asyncCont` -> `asyncContHop2`) stays in `unrelatedFollowup`'s chain
  const asyncContHop2 = store.background.createTask({
    requestId: "mcp-plan-async-cont-2",
    title: "异步续跑二跳",
    text: "监听命中",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  }, 7_800);
  store.workspace.sendMail({
    channelId: channel.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    fromAgentId: agent.id,
    toAgentId: agent.id,
    kind: "boss_instruction",
    subject: "监听命中",
    body: "核验回调结果",
    metadata: {
      triggerKind: "async_wakeup_triggered",
      followupTaskId: asyncContHop2.id,
      asyncSourceTaskId: asyncCont.id,
    },
  }, 7_800);
  const hop2Read = store.getMatterExecutionPlan(asyncContHop2.id);
  assert.equal(hop2Read?.chainStartTaskId, unrelatedFollowup.id, "multi-hop continuation must resolve back to chain head");
  assert.equal(hop2Read?.steps[0]?.title, "检索错误日志");

  // Brand-new human followup without its own plan starts clean (no stale plan inherited from earlier chains)
  const freshHumanTurn = store.background.createTask({
    requestId: "mcp-plan-fresh-human",
    title: "新一轮对话",
    text: "换个问题问一下",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  }, 7_900);
  assert.equal(store.getMatterExecutionPlan(freshHumanTurn.id), undefined, "fresh user turn must not inherit previous chain plan");

  // Async wakeup from older `followup` updates ONLY `followup`'s own chain slot and never clobbers `unrelatedFollowup` or `matter`
  const staleWake = store.background.createTask({
    requestId: "mcp-plan-stale-wake",
    title: "旧轮异步唤醒",
    text: "旧轮命令结束",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "followup",
  }, 8_000);
  store.workspace.sendMail({
    channelId: channel.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    fromAgentId: agent.id,
    toAgentId: agent.id,
    kind: "boss_instruction",
    subject: "旧轮命令结束",
    body: "旧轮续跑",
    metadata: {
      triggerKind: "async_command_completed",
      followupTaskId: staleWake.id,
      asyncSourceTaskId: followup.id,
    },
  }, 8_000);
  const afterStale = store.recordMatterExecutionPlanFromTool(matter.id, {
    toolName: "TodoWrite",
    input: JSON.stringify({
      todos: [
        { content: "发布 glow", status: "completed" },
        { content: "发布 agents", status: "completed" },
      ],
    }),
    taskId: staleWake.id,
    agentId: agent.id,
    now: 8_500,
  });
  assert.equal(afterStale?.chainStartTaskId, followup.id, "older chain wakeup updates its own chain slot");
  assert.equal(store.getMatterExecutionPlan(matter.id)?.title, "FDE 服务端正式发布", "root chain plan remains isolated");
  assert.equal(store.getMatterExecutionPlan(unrelatedFollowup.id)?.chainStartTaskId, unrelatedFollowup.id, "newer chain plan remains untouched");
  assert.equal(store.getMatterExecutionPlan(unrelatedFollowup.id)?.steps[0]?.title, "检索错误日志");

  const xray = store.getMatterXray(matter.id);
  assert.equal(xray.executionPlansByChain?.[matter.id]?.title, "FDE 服务端正式发布");
  assert.equal(xray.executionPlansByChain?.[followup.id]?.steps[1]?.status, "completed");
  assert.equal(xray.executionPlansByChain?.[unrelatedFollowup.id]?.steps[0]?.title, "检索错误日志");

  // Security boundaries: external non-owner grants are denied and cross-matter writes are rejected
  const nonOwnerGrant = { ...externalGrant, externalTrustScope: "external_participant" };
  assert.equal(
    buildMcpToolsForGrant(nonOwnerGrant, ctx).some((tool) => tool.name === "matter_plan_update"),
    false,
    "non-owner external grant must not receive matter_plan_update",
  );
  await assert.rejects(
    () => handleWorkspaceMcpTool(ctx, nonOwnerGrant, "matter_plan_update", {
      steps: [{ title: "越权写入", status: "in_progress" }],
    }),
    /当前信任域不允许更新任务执行计划/,
  );
  await assert.rejects(
    () => handleWorkspaceMcpTool(ctx, externalGrant, "matter_plan_update", {
      rootTaskId: "other-matter-id",
      steps: [{ title: "跨任务写入", status: "in_progress" }],
    }),
    /无权修改其他任务的执行计划/,
  );
  const mcpDesc = externalTools.find((tool) => tool.name === "matter_plan_update");
  assert.notEqual(mcpDesc?.annotations?.readOnlyHint, true, "matter_plan_update must not claim readOnlyHint=true");
  assert.equal("linkedDocKey" in (mcpDesc?.inputSchema?.properties ?? {}), false);
  assert.equal("linkedDocId" in (mcpDesc?.inputSchema?.properties ?? {}), false);

  // Keyline AI workspaceUpdatePlan supports title, note, blocked & skipped without document coupling
  const hostedResult = workspaceUpdatePlan({
    title: "代码改造",
    items: [
      { step: "修改后端", status: "completed", note: "单测全过" },
      { step: "更新前端", status: "blocked", note: "等待设计确认" },
      { step: "清理旧逻辑", status: "skipped" },
    ],
  });
  assert.equal(hostedResult.ok, true);
  assert.equal(hostedResult.title, "代码改造");
  assert.equal("linkedDocKey" in hostedResult, false);
  assert.equal(hostedResult.items[1].status, "blocked");
  assert.equal(hostedResult.items[2].status, "skipped");
  const extractedHosted = extractExecutionPlanFromTool("update_plan", undefined, JSON.stringify(hostedResult));
  assert.equal(extractedHosted?.title, "代码改造");
  assert.equal(extractedHosted?.items[1].note, "等待设计确认");
});

test("matter_plan_update step routing metadata emits activeStepRouting, preserves tags across updates, and resolves subagent step defaults", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-plan-routing-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const agent = store.workspace.listAgents()[0];
  assert.ok(agent);
  const channel = store.workspace.listChannels()[0];
  assert.ok(channel);
  const matter = store.background.createTask({
    requestId: "mcp-plan-routing-1",
    channelId: channel.id,
    orgId: agent.orgId,
    assigneeAgentId: agent.id,
    title: "计划阶段与子代理分档联动测试",
    text: "实现并复核改造",
    taskKind: "matter",
    matterPhase: "running",
  }, 1_000);
  const ctx = {
    store,
    callbacks: {
      onMatterChanged: () => {},
      onTaskCreated: () => {},
      onRunTriggered: () => {},
    },
  };
  const grant = {
    token: "tok-routing",
    agentId: agent.id,
    agent,
    channelId: channel.id,
    taskId: matter.id,
    rootTaskId: matter.id,
  };

  // 1) Active step marked execution="subagent" emits activeStepRouting with inferred tier
  const r1 = await handleWorkspaceMcpTool(ctx, grant, "matter_plan_update", {
    title: "混合难度改造",
    steps: [
      { title: "广度摸底现有实现", status: "in_progress", execution: "subagent", taskKind: "search_extract" },
      { title: "核心编码实现", status: "pending", execution: "main" },
      { title: "干净上下文独立复核", status: "pending", execution: "subagent", taskKind: "code_review", tier: "heavy" },
    ],
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.steps[0].execution, "subagent");
  assert.equal(r1.steps[0].taskKind, "search_extract");
  assert.ok(r1.steps[0].id);
  assert.ok(r1.activeStepRouting);
  assert.equal(r1.activeStepRouting.stepId, r1.steps[0].id);
  assert.equal(r1.activeStepRouting.taskKind, "search_extract");
  assert.equal(r1.activeStepRouting.tier, "light");
  assert.equal(r1.activeStepRouting.readOnly, true);

  // Checkpoint prompt block appends compact [subagent · taskKind/tier] suffix
  const persisted1 = store.getMatterExecutionPlan(matter.id);
  const block1 = formatExecutionPlanPromptBlock(persisted1);
  assert.ok(block1);
  assert.match(block1, /广度摸底现有实现 \[subagent · search_extract\/light\]/);
  assert.match(block1, /干净上下文独立复核 \[subagent · code_review\/heavy\]/);
  assert.doesNotMatch(block1, /核心编码实现 \[subagent/);

  // resolvePlanStepForSubagent binds sole in_progress step automatically & honors explicit planStepId
  const autoBound = resolvePlanStepForSubagent(persisted1);
  assert.equal(autoBound?.step.id, r1.steps[0].id);
  assert.equal(autoBound?.explicit, false);
  assert.equal(autoBound?.suggestedTaskKind, "search_extract");
  assert.equal(autoBound?.suggestedTier, "light");

  const explicitReviewBound = resolvePlanStepForSubagent(persisted1, r1.steps[2].id);
  assert.equal(explicitReviewBound?.step.id, r1.steps[2].id);
  assert.equal(explicitReviewBound?.explicit, true);
  assert.equal(explicitReviewBound?.suggestedTaskKind, "code_review");
  assert.equal(explicitReviewBound?.suggestedTier, "heavy");

  // 2) Switching to main step omits activeStepRouting and preserves prior step annotations when omitted
  const r2 = await handleWorkspaceMcpTool(ctx, grant, "matter_plan_update", {
    steps: [
      { title: "广度摸底现有实现", status: "completed" },
      { title: "核心编码实现", status: "in_progress" },
      { title: "干净上下文独立复核", status: "pending" },
    ],
  });
  assert.equal(r2.activeStepRouting, undefined);
  assert.equal(r2.steps[2].execution, "subagent");
  assert.equal(r2.steps[2].taskKind, "code_review");
  assert.equal(r2.steps[2].tier, "heavy");

  // 3) Multiple concurrent in_progress steps do not guess implicitly in either helper
  const multiPlan = mergeMatterExecutionPlan(
    store.getMatterExecutionPlan(matter.id),
    {
      items: [
        { title: "广度摸底现有实现", status: "in_progress", execution: "subagent", taskKind: "search_extract", tier: "heavy" },
        { title: "干净上下文独立复核", status: "in_progress", execution: "subagent", taskKind: "code_review" },
      ],
    },
    { taskId: matter.id, chainStartTaskId: matter.id },
  );
  assert.equal(resolvePlanStepForSubagent(multiPlan), undefined);
  assert.equal(resolvePlanStepForSubagent(multiPlan, multiPlan.steps[1].id)?.suggestedTier, "heavy");
  assert.equal(resolveActivePlanStepRouting(multiPlan), undefined);

  // 3b) Re-declaring execution="subagent" without tier preserves existing custom tier
  const preservedTierPlan = mergeMatterExecutionPlan(
    multiPlan,
    {
      items: [
        { title: "广度摸底现有实现", status: "in_progress", execution: "subagent" },
        { title: "干净上下文独立复核", status: "pending" },
      ],
    },
    { taskId: matter.id, chainStartTaskId: matter.id },
  );
  assert.equal(preservedTierPlan.steps[0].tier, "heavy");
  assert.equal(resolveActivePlanStepRouting(preservedTierPlan)?.tier, "heavy");

  // 3c) PI_SUBAGENT_DESCRIPTOR exposes planStepId for explicit binding
  assert.ok("planStepId" in (PI_SUBAGENT_DESCRIPTOR.inputSchema.properties ?? {}));

  // 4) Switching a step explicitly back to execution="main" clears stale tier
  const revertedPlan = mergeMatterExecutionPlan(
    multiPlan,
    {
      items: [
        { title: "广度摸底现有实现", status: "completed" },
        { title: "干净上下文独立复核", status: "in_progress", execution: "main" },
      ],
    },
    { taskId: matter.id, chainStartTaskId: matter.id },
  );
  assert.equal(revertedPlan.steps[1].execution, "main");
  assert.equal(revertedPlan.steps[1].tier, undefined);
  assert.equal(resolveActivePlanStepRouting(revertedPlan), undefined);

  // 5) Invalid execution enum fails cleanly
  await assert.rejects(
    () => handleWorkspaceMcpTool(ctx, grant, "matter_plan_update", {
      steps: [{ title: "非法执行模式", status: "in_progress", execution: "worker" }],
    }),
    /execution 仅支持/,
  );
});
