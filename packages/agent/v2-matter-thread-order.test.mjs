import test from "node:test";
import assert from "node:assert/strict";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";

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
