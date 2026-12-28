import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";
import { buildMatterAutonomousWorkModel } from "../../src/shared/matter-autonomous-work.ts";
import { classifyMatterTimelineItem } from "../../src/shared/matter-thread-presentation.ts";
import { buildRunExecutionTrace } from "./execution-trace.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

function makeMatter(overrides = {}) {
  return {
    task: {
      id: "matter-1",
      title: "MR !591 审查",
      text: "帮我只读审查 MR !591",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 2_000,
      result: {
        text: "MR !591 只读审查完成，发现 4 项 P2、1 项 P3。",
        artifacts: [{ id: "art-round1", name: "review.md", mimeType: "text/markdown", size: 120, createdAt: 2_000 }],
      },
      ...(overrides.task ?? {}),
    },
    ownerAgentId: "agent:reviewer",
    collaboratorIds: [],
    matterPhase: "running",
    progressDone: 1,
    progressTotal: 1,
    bossSummary: "已收到你的指示：再review一下",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 2,
    ...overrides,
  };
}

test("places follow-up messages and follow-up replies BELOW prior completed root report even after matter.task.updatedAt advances", () => {
  const matter = makeMatter();
  const rootRunSummary = {
    runId: "run-1",
    taskId: "matter-1",
    agentId: "agent:reviewer",
    status: "completed",
    startedAt: 1_010,
    updatedAt: 2_000,
    finishedAt: 2_000,
    durationMs: 990,
    tools: [],
    cliLogCount: 0,
  };
  const timeline = [
    {
      id: "mail:delegate-0",
      kind: "mail",
      at: 1_000,
      taskId: "matter-1",
      toAgentId: "agent:reviewer",
      subKind: "delegate",
      title: "指定负责人",
      body: "初始分派",
    },
    {
      id: "mail:status-1",
      kind: "mail",
      at: 1_800,
      taskId: "matter-1",
      fromAgentId: "agent:reviewer",
      subKind: "status",
      title: "进展同步",
      body: "已整理好审查文档。",
    },
    {
      id: "mail:boss-1",
      kind: "mail",
      at: 4_000,
      taskId: "matter-1",
      toAgentId: "agent:reviewer",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "再review",
    },
    {
      id: "followup:f1",
      kind: "followup",
      at: 4_500,
      taskId: "f1",
      fromAgentId: "agent:reviewer",
      subKind: "followup_completed",
      title: "跟进响应",
      body: "已完成第二轮复核。",
      artifactIds: ["art-followup1"],
      metadata: { status: "completed", displayAt: 4_500 },
    },
    {
      id: "mail:boss-2",
      kind: "mail",
      at: 5_000,
      taskId: "matter-1",
      toAgentId: "agent:reviewer",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "再review一下",
    },
    {
      id: "followup:f2",
      kind: "followup",
      at: 5_000,
      taskId: "f2",
      fromAgentId: "agent:reviewer",
      subKind: "followup_running",
      title: "跟进响应",
      body: "",
      metadata: { status: "running", displayAt: 5_000 },
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline, rootRunSummary });

  assert.deepEqual(
    model.entries.map((e) => e.id),
    [
      "mail:status-1",
      "root-report",
      "mail:boss-1",
      "followup:f1",
      "mail:boss-2",
      "followup:f2",
    ],
  );
  assert.equal(model.rootReportAt, 2_000);
  assert.equal(model.hasCollabBeforeRoot, true);
  assert.equal(model.hasFollowupAfterRoot, true);
  assert.equal(model.prevBeforeRootIsCollab, true);
  assert.equal(model.followupArtifactIds.has("art-followup1"), true);
  assert.equal(model.followupArtifactIds.has("art-round1"), false);
});

test("preserves deterministic tie-breaking when collab, root report, boss instruction, and follow-up share the exact same timestamp", () => {
  const matter = makeMatter({
    task: {
      id: "matter-1",
      title: "同毫秒排序测试",
      text: "初始要求",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 1_000,
      finishedAt: 1_000,
      result: { text: "第一轮结果", artifacts: [] },
    },
  });
  const timeline = [
    {
      id: "followup:f1",
      kind: "followup",
      at: 1_000,
      taskId: "f1",
      fromAgentId: "agent:reviewer",
      subKind: "followup_queued",
      title: "跟进",
      body: "",
      metadata: { status: "queued" },
    },
    {
      id: "mail:boss-1",
      kind: "mail",
      at: 1_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "继续",
    },
    {
      id: "subtask-done:s1",
      kind: "subtask_event",
      at: 1_000,
      taskId: "s1",
      fromAgentId: "agent:coder",
      subKind: "completed",
      title: "子任务完成",
      body: "完成",
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline });
  assert.deepEqual(
    model.entries.map((e) => e.id),
    ["subtask-done:s1", "root-report", "mail:boss-1", "followup:f1"],
  );
});

test("suppresses duplicate root_interim spinner when a follow-up turn is actively running", () => {
  const matter = makeMatter({
    matterPhase: "running",
    task: {
      id: "matter-1",
      title: "空首轮汇报跟进",
      text: "初始要求",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 3_000,
      finishedAt: 2_000,
      result: { text: "", artifacts: [] },
    },
  });
  const timeline = [
    {
      id: "mail:boss-1",
      kind: "mail",
      at: 3_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "再跑一下",
    },
    {
      id: "followup:f1",
      kind: "followup",
      at: 3_000,
      taskId: "f1",
      fromAgentId: "agent:reviewer",
      subKind: "followup_running",
      title: "跟进",
      body: "",
      metadata: { status: "running" },
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline });
  assert.deepEqual(model.entries.map((e) => e.id), ["mail:boss-1", "followup:f1"]);
});

test("keeps final report badge eligibility when multi-agent collaboration finishes without later follow-ups", () => {
  const matter = makeMatter({ matterPhase: "completed" });
  const timeline = [
    {
      id: "subtask-done:s1",
      kind: "subtask_event",
      at: 1_500,
      taskId: "s1",
      fromAgentId: "agent:coder",
      subKind: "completed",
      title: "子步骤完成",
      body: "已完成代码检查",
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline });
  assert.deepEqual(model.entries.map((e) => e.id), ["subtask-done:s1", "root-report"]);
  assert.equal(model.hasCollabBeforeRoot, true);
  assert.equal(model.hasFollowupAfterRoot, false);
  assert.equal(model.prevBeforeRootIsCollab, true);
});

test("interleaves pre-review and post-review execution steps around mid-turn review handoff while follow-up is still running", () => {
  const matter = makeMatter({
    matterPhase: "running",
    ownerAgentId: "agent:dev",
    task: {
      id: "matter-1",
      title: "Keyline 小工具 1.0.1 改动",
      text: "初始要求",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 2_000,
      finishedAt: 2_000,
      result: { text: "首轮交付完成。", artifacts: [] },
    },
  });
  const runsByTask = {
    "matter-1": {
      runId: "run-root",
      taskId: "matter-1",
      agentId: "agent:dev",
      status: "completed",
      startedAt: 1_010,
      updatedAt: 2_000,
      finishedAt: 2_000,
      durationMs: 990,
      tools: [],
      cliLogCount: 0,
    },
    f1: {
      runId: "run-f1",
      taskId: "f1",
      agentId: "agent:dev",
      status: "running",
      startedAt: 4_010,
      updatedAt: 6_500,
      durationMs: 2_490,
      cliLogCount: 31,
      tools: [
        { id: "t1", name: "command_execution", label: "pytest", status: "completed", startedAt: 4_100, finishedAt: 4_200, order: 1 },
        { id: "t2", name: "team_send_mail", label: "提交审校", status: "completed", startedAt: 4_995, finishedAt: 5_005, order: 2 },
        { id: "t3", name: "command_execution", label: "sed workspace-store.ts", status: "completed", startedAt: 6_100, finishedAt: 6_200, order: 3 },
        { id: "t4", name: "command_execution", label: "node upgrade.mjs", status: "running", startedAt: 6_500, order: 4 },
      ],
    },
  };
  const timeline = [
    {
      id: "mail:boss-1",
      kind: "mail",
      at: 4_000,
      taskId: "matter-1",
      toAgentId: "agent:dev",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "修复并安装 1.0.1",
      metadata: { followupTaskId: "f1" },
    },
    {
      id: "mail:review-1",
      kind: "mail",
      at: 5_000,
      taskId: "f1",
      fromAgentId: "agent:dev",
      toAgentId: "agent:reviewer",
      subKind: "review_request",
      title: "复核 Keyline 小工具 1.0.1 最终改动",
      body: "请独立复核...",
    },
    {
      id: "subtask-done:sub-1",
      kind: "subtask_event",
      at: 6_000,
      taskId: "sub-1",
      fromAgentId: "agent:reviewer",
      subKind: "completed",
      title: "已完成子任务：响应协作消息：复核 Keyline 小工具 1.0.1 最终改动",
      body: "暂缓放行...",
    },
    {
      id: "followup:f1",
      kind: "followup",
      at: 6_500,
      taskId: "f1",
      fromAgentId: "agent:dev",
      subKind: "followup_running",
      title: "跟进响应",
      body: "",
      metadata: { status: "running", displayAt: 6_500 },
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline, runsByTask });
  assert.deepEqual(
    model.entries.map((e) => e.id),
    [
      "root-report",
      "mail:boss-1",
      "run-seg:run-f1:before:mail:review-1",
      "mail:review-1",
      "subtask-done:sub-1",
      "followup:f1",
    ],
  );
  const preSeg = model.entries.find((e) => e.id === "run-seg:run-f1:before:mail:review-1");
  assert.equal(preSeg?.kind, "run_segment");
  assert.deepEqual(preSeg.segment.tools.map((t) => t.id), ["t1", "t2"]);
  const tailEntry = model.entries.find((e) => e.id === "followup:f1");
  assert.equal(tailEntry?.hasPriorSegments, true);
  assert.deepEqual(tailEntry?.runSegment?.tools.map((t) => t.id), ["t3", "t4"]);
});

test("supports multiple mid-turn review rounds inside a single completed turn without duplicating raw CLI steps on the tail", () => {
  const matter = makeMatter({
    matterPhase: "completed",
    ownerAgentId: "agent:dev",
    task: {
      id: "matter-1",
      title: "多轮复核",
      text: "实现并复核",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 9_000,
      finishedAt: 9_000,
      result: { text: "两轮复核全部通过并已发布。", artifacts: [] },
    },
  });
  const rootRunSummary = {
    runId: "run-multi",
    taskId: "matter-1",
    agentId: "agent:dev",
    status: "completed",
    runtimeKind: "codex_cli",
    startedAt: 1_000,
    updatedAt: 9_000,
    finishedAt: 9_000,
    durationMs: 8_000,
    cliLogCount: 20,
    tools: [
      { id: "r1-edit", name: "command_execution", label: "edit round 1", status: "completed", startedAt: 1_500, finishedAt: 1_600, order: 1 },
      { id: "r2-fix", name: "command_execution", label: "fix round 2", status: "completed", startedAt: 4_500, finishedAt: 4_600, order: 2 },
    ],
  };
  const timeline = [
    { id: "mail:rev-1", kind: "mail", at: 2_000, taskId: "matter-1", fromAgentId: "agent:dev", toAgentId: "agent:reviewer", subKind: "review_request", title: "第 1 轮复核", body: "..." },
    { id: "subtask-done:s1", kind: "subtask_event", at: 3_000, taskId: "s1", fromAgentId: "agent:reviewer", subKind: "completed", title: "第 1 轮反馈", body: "需修改" },
    { id: "mail:rev-2", kind: "mail", at: 5_000, taskId: "matter-1", fromAgentId: "agent:dev", toAgentId: "agent:reviewer", subKind: "review_request", title: "第 2 轮复核", body: "..." },
    { id: "subtask-done:s2", kind: "subtask_event", at: 6_000, taskId: "s2", fromAgentId: "agent:reviewer", subKind: "completed", title: "第 2 轮反馈", body: "通过" },
  ];

  const model = buildMatterThreadModel({ matter, timeline, rootRunSummary });
  assert.deepEqual(
    model.entries.map((e) => e.id),
    [
      "run-seg:run-multi:before:mail:rev-1",
      "mail:rev-1",
      "subtask-done:s1",
      "run-seg:run-multi:before:mail:rev-2",
      "mail:rev-2",
      "subtask-done:s2",
      "root-report",
    ],
  );
  const rootEntry = model.entries.at(-1);
  assert.equal(rootEntry?.id, "root-report");
  assert.equal(rootEntry?.hasPriorSegments, true);
  assert.deepEqual(rootEntry?.runSegment?.tools, []);
  assert.equal(model.prevBeforeRootIsCollab, true);

  // Even when raw CLI logs contain earlier tool JSON frames, disableLogStepFallback prevents duplicating them in the tail.
  const cliLogs = [
    { seq: 1, stream: "stdout", createdAt: 1_500, line: JSON.stringify({ type: "item.completed", item: { id: "r1-edit", type: "command_execution", command: "edit round 1", status: "completed" } }) },
  ];
  const tailTrace = buildRunExecutionTrace(
    { id: "run-multi", status: "completed", tools: [], cliLogCount: 1, artifacts: [] },
    cliLogs,
    "两轮复核全部通过并已发布。",
    { disableLogStepFallback: true },
  );
  assert.equal(tailTrace.steps.length, 0);
  assert.equal(tailTrace.hasRawLogs, true);
});

test("keeps root_interim live below mid-turn steer and review even when a follow-up is queued behind it", () => {
  const matter = makeMatter({
    matterPhase: "running",
    ownerAgentId: "agent:dev",
    task: {
      id: "matter-1",
      title: "运行中任务",
      text: "初始任务",
      status: "running",
      createdAt: 1_000,
      updatedAt: 5_000,
    },
  });
  const runsByTask = {
    "matter-1": {
      runId: "run-root-live",
      taskId: "matter-1",
      agentId: "agent:dev",
      status: "running",
      startedAt: 1_000,
      updatedAt: 5_000,
      durationMs: 4_000,
      cliLogCount: 5,
      tools: [
        { id: "t-before-steer", name: "command_execution", label: "step 1", status: "completed", startedAt: 1_200, finishedAt: 1_300, order: 1 },
        { id: "t-before-review", name: "command_execution", label: "step 2", status: "completed", startedAt: 2_500, finishedAt: 2_600, order: 2 },
        { id: "t-live", name: "command_execution", label: "step 3", status: "running", startedAt: 5_000, order: 3 },
      ],
    },
  };
  const timeline = [
    {
      id: "mail:steer-1",
      kind: "mail",
      at: 2_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "即时插话",
      body: "顺便加个回归测试",
      metadata: { deliveryMode: "steer" },
    },
    {
      id: "mail:review-1",
      kind: "mail",
      at: 3_000,
      taskId: "matter-1",
      fromAgentId: "agent:dev",
      toAgentId: "agent:reviewer",
      subKind: "review_request",
      title: "提交审校",
      body: "请复核",
    },
    {
      id: "subtask-done:s1",
      kind: "subtask_event",
      at: 4_000,
      taskId: "s1",
      fromAgentId: "agent:reviewer",
      subKind: "completed",
      title: "审校完成",
      body: "通过",
    },
    {
      id: "mail:boss-queued",
      kind: "mail",
      at: 5_001,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "完成后顺便打包",
      metadata: { followupTaskId: "f-queued", deliveryMode: "queue", displayAt: 2_200 },
    },
    {
      id: "followup:f-queued",
      kind: "followup",
      at: 5_001,
      taskId: "f-queued",
      fromAgentId: "agent:dev",
      subKind: "followup_queued",
      title: "排队跟进",
      body: "",
      metadata: { status: "queued" },
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline, runsByTask });
  assert.deepEqual(
    model.entries.map((e) => e.id),
    [
      "run-seg:run-root-live:before:mail:steer-1",
      "mail:steer-1",
      "run-seg:run-root-live:before:mail:review-1",
      "mail:review-1",
      "subtask-done:s1",
      "root-interim",
      "mail:boss-queued",
      "followup:f-queued",
    ],
  );
  const interim = model.entries.find((e) => e.id === "root-interim");
  assert.equal(interim?.hasPriorSegments, true);
  assert.deepEqual(interim?.runSegment?.tools.map((t) => t.id), ["t-live"]);
});

test("does not split root_report on collaboration events that occurred after the root run already finished", () => {
  const matter = makeMatter({
    matterPhase: "running",
    task: {
      id: "matter-1",
      title: "完成后再审校",
      text: "初始要求",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 2_500,
      finishedAt: 2_000,
      result: { text: "已完成主体开发。", artifacts: [] },
    },
  });
  const rootRunSummary = {
    runId: "run-root",
    taskId: "matter-1",
    agentId: "agent:dev",
    status: "completed",
    startedAt: 1_000,
    updatedAt: 2_000,
    finishedAt: 2_000,
    durationMs: 1_000,
    cliLogCount: 0,
    tools: [
      { id: "t1", name: "command_execution", label: "build", status: "completed", startedAt: 1_200, finishedAt: 1_500, order: 1 },
    ],
  };
  const timeline = [
    {
      id: "mail:post-review",
      kind: "mail",
      at: 2_200,
      taskId: "matter-1",
      fromAgentId: "agent:dev",
      toAgentId: "agent:reviewer",
      subKind: "review_request",
      title: "待审校",
      body: "自动触发审校",
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline, rootRunSummary });
  assert.deepEqual(model.entries.map((e) => e.id), ["root-report", "mail:post-review"]);
  assert.equal(model.entries[0]?.hasPriorSegments, undefined);
});

test("does not split a single run into multiple run_segments when mid-turn runtime approvals or engine failover occur", () => {
  const matter = makeMatter({
    matterPhase: "completed",
    ownerAgentId: "agent:dev",
    task: {
      id: "matter-1",
      title: "带权限确认的单轮执行",
      text: "检查插件代码",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      result: { text: "已检查完毕。", artifacts: [] },
    },
  });
  const rootRunSummary = {
    runId: "run-perm",
    taskId: "matter-1",
    agentId: "agent:dev",
    status: "completed",
    startedAt: 1_000,
    updatedAt: 5_000,
    finishedAt: 5_000,
    durationMs: 4_000,
    cliLogCount: 0,
    tools: [
      { id: "t1", name: "command_execution", label: "ls", status: "completed", startedAt: 1_200, finishedAt: 1_300, order: 1 },
      { id: "t2", name: "command_execution", label: "rg -n foo", status: "completed", startedAt: 2_500, finishedAt: 2_600, order: 2 },
    ],
  };
  const timeline = [
    {
      id: "decision:ap-1",
      kind: "decision",
      at: 2_000,
      taskId: "matter-1",
      fromAgentId: "agent:dev",
      subKind: "approved",
      title: "允许 Codex 执行命令：rg -n foo",
      body: "Codex 请求在沙箱外或以更高权限执行此命令。",
      metadata: { approvalId: "ap-1", runId: "run-perm", actionKind: "destructive_command" },
    },
    {
      id: "mail:failover-1",
      kind: "mail",
      at: 2_200,
      taskId: "matter-1",
      fromAgentId: "agent:dev",
      subKind: "status",
      title: "引擎自动接力：已切换至 Claude Code",
      body: "限流切换",
      metadata: { failoverStage: "mid_run" },
    },
  ];

  const model = buildMatterThreadModel({ matter, timeline, rootRunSummary });
  assert.equal(model.entries.some((e) => e.kind === "run_segment"), false);
  const rootEntry = model.entries.find((e) => e.id === "root-report");
  assert.ok(rootEntry);
  assert.equal(rootEntry.hasPriorSegments, undefined);
  assert.equal(model.hasCollabBeforeRoot, false);
  assert.equal(model.prevBeforeRootIsCollab, false);
});

test("parallel same-agent review clones keep stable timeline order across interleaved live logs, tools, and out-of-order completion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-parallel-order-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "并行复核排序稳定性" });
  const orgRev = engine.handle("organization_upsert", { name: "Superun Review", mission: "独立复核" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "superun 开发工程师", description: "研发" });
  const reviewer = engine.handle("agent_upsert", { orgId: orgRev.id, id: "agent:reviewer", name: "superun 代码审查", description: "独立复核" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "并行分身复核稳定性测试",
    text: "整改完成后由同一审校伙伴分身并行核查两个仓库",
    ownerAgentId: dev.id,
  });
  const rootRun = store.begin({
    requestId: "par-root",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: dev.id,
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.saveAssistant(rootRun.id, rootRun.assistantId, "初版完成。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "初版完成。");

  await pause(5);
  const devSub = store.createBackgroundTask({
    orgId: org.id,
    requestId: "relay:revision:par-dev-sub",
    title: "修改：第八轮复审整改",
    text: "完成整改并交由复核",
    channelId: matter.task.channelId,
    assigneeAgentId: dev.id,
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const devRun = store.begin({
    requestId: "par-dev-run",
    text: devSub.text,
    channelId: matter.task.channelId,
    agentId: dev.id,
    connection: mockConn,
  }, devSub.text, devSub.id);
  store.saveAssistant(devRun.id, devRun.assistantId, "已完成整改，现交由代码审查执行第九轮复核。");

  // Dispatch TWO parallel review turns to the SAME reviewer partner (agent clones), spaced apart while devSub is still running!
  await pause(5);
  const rev1 = engine.orchestrator.dispatchMatterReview({
    rootTaskId: matter.task.id,
    sourceTaskId: devSub.id,
    reviewerAgentId: reviewer.id,
    requestedBy: "agent",
    callerAgentId: dev.id,
    objective: "核查 uxarts-agents MR",
    deferTick: true,
  }).reviewTask;
  await pause(10);
  const rev2 = engine.orchestrator.dispatchMatterReview({
    rootTaskId: matter.task.id,
    sourceTaskId: devSub.id,
    reviewerAgentId: reviewer.id,
    requestedBy: "agent",
    callerAgentId: dev.id,
    objective: "核查 superun-macbuild MR",
    deferTick: true,
  }).reviewTask;

  const rev1Run = store.begin({
    requestId: "par-rev1-run",
    text: rev1.text,
    channelId: matter.task.channelId,
    agentId: reviewer.id,
    connection: mockConn,
  }, rev1.text, rev1.id);
  const rev2Run = store.begin({
    requestId: "par-rev2-run",
    text: rev2.text,
    channelId: matter.task.channelId,
    agentId: reviewer.id,
    connection: mockConn,
  }, rev2.text, rev2.id);

  const snapshotOrder = () => {
    const xray = store.getMatterXray(matter.task.id);
    const model = buildMatterThreadModel({
      matter: xray.matter,
      timeline: xray.timeline,
      rootRunSummary: xray.runsByTask[matter.task.id],
      runsByTask: xray.runsByTask,
    });
    const rel = model.entries
      .filter((e) => e.kind === "timeline" && (
        e.item.taskId === devSub.id
        || e.item.taskId === rev1.id
        || e.item.taskId === rev2.id
      ))
      .map((e) => `${e.item.kind}:${e.item.taskId}`);
    return rel;
  };

  const expected = [
    `subtask_event:${devSub.id}`,
    `mail:${rev1.id}`,
    `subtask_event:${rev1.id}`,
    `mail:${rev2.id}`,
    `subtask_event:${rev2.id}`,
  ];

  // Snapshot 1: initial parallel running state
  assert.deepEqual(snapshotOrder(), expected);

  // Snapshot 2: rev1 emits tool + streaming output LATER than rev2 -> must NOT leapfrog rev2!
  await pause(8);
  store.toolStart(rev1Run.id, "r1-cmd-1", "command_execution", "git diff", "{}");
  store.toolEnd(rev1Run.id, "r1-cmd-1", "command_execution", undefined, "ok");
  store.saveAssistant(rev1Run.id, rev1Run.assistantId, "三条远端 MR 候选提交一致，测试通过。");
  assert.deepEqual(snapshotOrder(), expected, "activity on rev1 must not jump it below rev2");

  // Snapshot 3: rev2 emits thinking + tool LATER than rev1 -> must stay below rev1 (no flip-flop!)
  await pause(8);
  store.event(rev2Run.id, "cli_log", { stream: "stdout", line: "thinking..." });
  store.toolStart(rev2Run.id, "r2-cmd-1", "command_execution", "pytest", "{}");
  assert.deepEqual(snapshotOrder(), expected, "activity on rev2 must preserve order");

  // Snapshot 4: devSub (parent still running!) emits late log -> must stay ABOVE both invites and reviews!
  await pause(8);
  store.event(devRun.id, "cli_log", { stream: "stdout", line: "wrapping up..." });
  assert.deepEqual(snapshotOrder(), expected, "late activity on still-running parent subtask must not jump below its spawned reviews");

  // Snapshot 5: rev2 finishes BEFORE rev1 -> order stays rock-solid!
  await pause(8);
  store.saveAssistant(rev2Run.id, rev2Run.assistantId, "macbuild MR 核查通过。");
  store.finish(rev2Run.id, "completed");
  assert.deepEqual(snapshotOrder(), expected, "out-of-order completion of rev2 must not shuffle timeline");

  // Snapshot 6: devSub finishes, then rev1 finishes -> order stays identical!
  await pause(8);
  store.finish(devRun.id, "completed");
  assert.deepEqual(snapshotOrder(), expected, "parent completion must not jump below reviews");
  await pause(8);
  store.finish(rev1Run.id, "completed");
  assert.deepEqual(snapshotOrder(), expected, "rev1 completion must preserve original dispatch slot");
});

test("same-millisecond parallel fan-out under running root stays stably ordered below root through live updates and root completion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-root-fanout-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "并发派发排序" });
  const orgQa = engine.handle("organization_upsert", { name: "Superun QA", mission: "独立复核" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "superun 开发工程师", description: "研发" });
  const qa = engine.handle("agent_upsert", { orgId: orgQa.id, id: "agent:qa", name: "superun 代码审查", description: "复核" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "一次性派发两个分身任务",
    text: "并行核查 A/B 两项",
    ownerAgentId: dev.id,
  });
  const rootRun = store.begin({
    requestId: "fanout-root-run",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: dev.id,
    connection: mockConn,
  }, matter.task.text, matter.task.id);

  // Dispatch two parallel reviews synchronously (same or adjacent ms) while root is still running!
  const revA = engine.orchestrator.dispatchMatterHandoff({
    channelId: matter.task.channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: qa.id,
    subject: "核查仓库 A",
    summary: "检查仓库 A 改动",
    intent: "review",
    deferTick: true,
  }).wokenTaskId;
  const revB = engine.orchestrator.dispatchMatterHandoff({
    channelId: matter.task.channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: qa.id,
    subject: "核查仓库 B",
    summary: "检查仓库 B 改动",
    intent: "review",
    deferTick: true,
  }).wokenTaskId;
  assert.ok(revA && revB);

  const runA = store.begin({
    requestId: "fanout-run-a",
    text: "A",
    channelId: matter.task.channelId,
    agentId: qa.id,
    connection: mockConn,
  }, "A", revA);
  const runB = store.begin({
    requestId: "fanout-run-b",
    text: "B",
    channelId: matter.task.channelId,
    agentId: qa.id,
    connection: mockConn,
  }, "B", revB);

  const getTurnOrder = () => {
    const xray = store.getMatterXray(matter.task.id);
    const model = buildMatterThreadModel({
      matter: xray.matter,
      timeline: xray.timeline,
      rootRunSummary: xray.runsByTask[matter.task.id],
      runsByTask: xray.runsByTask,
    });
    return model.entries
      .filter((e) => e.kind === "root_interim" || e.kind === "root_report" || (e.kind === "timeline" && e.item.kind === "subtask_event"))
      .map((e) => (e.kind === "timeline" ? e.item.taskId : "root"));
  };

  assert.deepEqual(getTurnOrder(), ["root", revA, revB]);

  // Interleave activity across root, revA, revB
  await pause(8);
  store.event(runA.id, "cli_log", { stream: "stdout", line: "A log 1" });
  assert.deepEqual(getTurnOrder(), ["root", revA, revB]);

  await pause(8);
  store.event(rootRun.id, "cli_log", { stream: "stdout", line: "root wrapup" });
  assert.deepEqual(getTurnOrder(), ["root", revA, revB]);

  await pause(8);
  store.event(runB.id, "cli_log", { stream: "stdout", line: "B log 1" });
  assert.deepEqual(getTurnOrder(), ["root", revA, revB]);

  // Root finishes -> transitions from root_interim to root_report without jumping past revA/revB!
  await pause(8);
  store.saveAssistant(rootRun.id, rootRun.assistantId, "已并行派发两个复核任务。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "已并行派发两个复核任务。");
  assert.deepEqual(getTurnOrder(), ["root", revA, revB]);

  // revB completes before revA -> order stays ["root", revA, revB]!
  await pause(8);
  store.saveAssistant(runB.id, runB.assistantId, "仓库 B 复核通过。");
  store.finish(runB.id, "completed");
  assert.deepEqual(getTurnOrder(), ["root", revA, revB]);
});

test("legacy relay mail with stale root sourceTaskId dispatched during a later follow-up still anchors between follow-up and woken review", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-legacy-relay-anchor-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => ({ needsConnection: false });
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const mockConn = { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const agy = store.workspace.upsertProvider({
    id: "rt:agy",
    kind: "cli_process",
    preset: "agy",
    name: "Antigravity",
    command: "agy",
    available: true,
  });
  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    command: "codex",
    available: true,
  });
  const org = engine.handle("organization_upsert", { name: "Anchor", mission: "历史跨引擎复核排序" });
  const lead = engine.handle("agent_upsert", { orgId: org.id, name: "幕僚长", runtimeProviderId: agy.id });
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "滚动性能优化",
    text: "首轮排查",
    ownerAgentId: lead.id,
    runtimeProviderId: agy.id,
  });
  const rootRun = store.begin({
    requestId: "legacy-root",
    text: matter.task.text,
    channelId: matter.task.channelId,
    agentId: lead.id,
    connection: mockConn,
  }, matter.task.text, matter.task.id);
  store.saveAssistant(rootRun.id, rootRun.assistantId, "首轮排查完成。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "首轮排查完成。");

  await pause(25);
  engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "修复并交给 Codex 复审" });
  const followup = store.background.listFollowupsForMatter(matter.task.id).at(-1);
  assert.ok(followup);
  const fRun = store.begin({
    requestId: "legacy-followup",
    text: followup.text,
    channelId: matter.task.channelId,
    agentId: lead.id,
    connection: mockConn,
  }, followup.text, followup.id);

  await pause(15);
  // Simulate legacy bug: relay mail created mid-followup with `sourceTaskId` mistakenly set to the older root Matter ID.
  const dispatched = engine.orchestrator.dispatchMatterHandoff({
    channelId: matter.task.channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: lead.id,
    toAgentId: lead.id,
    fromProviderId: agy.id,
    toProviderId: codex.id,
    toModel: "gpt-6.3-astra",
    intent: "review",
    contextMode: "clean",
    subject: "Round 4 Review",
    summary: "请只读复审最新改动",
    deferTick: true,
  });
  assert.ok(dispatched.wokenTaskId);

  // Followup finishes AFTER dispatching the review mail
  await pause(20);
  store.saveAssistant(fRun.id, fRun.assistantId, "已完成整改并交由 Codex 复审。");
  store.finish(fRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(followup.id, "completed", "已完成整改并交由 Codex 复审。");

  const xray = store.getMatterXray(matter.task.id);
  const model = buildMatterThreadModel({
    matter: xray.matter,
    timeline: xray.timeline,
    rootRunSummary: xray.runsByTask[matter.task.id],
    runsByTask: xray.runsByTask,
  });
  const ids = model.entries
    .filter((e) => e.kind === "timeline" && (
      (e.item.kind === "followup" && e.item.taskId === followup.id)
      || (e.item.kind === "mail" && e.item.subKind === "review_request")
      || (e.item.kind === "subtask_event" && e.item.taskId === dispatched.wokenTaskId)
    ))
    .map((e) => `${e.item.kind}:${e.item.subKind}`);
  assert.deepEqual(ids, [
    "followup:followup_completed",
    "mail:review_request",
    "subtask_event:review_queued",
  ]);

  // Verify the full UI timeline model folds the relay mail and unifies followup + review into ONE timeline group
  const presentations = new Map();
  const presCtx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline: xray.timeline };
  for (const entry of model.entries) {
    if (entry.kind === "timeline") {
      presentations.set(entry.item.id, classifyMatterTimelineItem(entry.item, presCtx));
    }
  }
  const autoModel = buildMatterAutonomousWorkModel({
    matter: xray.matter,
    entries: model.entries,
    presentations,
    runsByTask: xray.runsByTask,
    rootRunSummary: xray.runsByTask[matter.task.id],
  });
  assert.equal(autoModel.groups.length, 1);
  assert.equal(autoModel.groups[0].hasEngineSwitch, true);
  assert.deepEqual(autoModel.groups[0].taskIds, [followup.id, dispatched.wokenTaskId]);
  assert.equal(autoModel.groups[0].rounds[0].runtimeProviderId, agy.id);
  assert.equal(autoModel.groups[0].rounds[1].runtimeProviderId, codex.id);
  assert.equal(autoModel.groups[0].rounds[1].runtimeModel, "gpt-6.3-astra");
  assert.equal(autoModel.groups[0].rounds[1].wokenBy?.kind, "engine_handoff");
  const reviewMailEntry = model.entries.find((e) => e.kind === "timeline" && e.item.kind === "mail" && e.item.subKind === "review_request");
  assert.ok(reviewMailEntry && autoModel.foldedTriggerEntryIds.has(reviewMailEntry.id));
});
