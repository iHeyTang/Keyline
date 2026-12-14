import test from "node:test";
import assert from "node:assert/strict";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";
import { buildRunExecutionTrace } from "./execution-trace.ts";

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
