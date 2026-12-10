import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { resolveAgentMatterRole, selectAgentMatters } from "../../src/shared/agent-matters.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-agent-matters-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedTeam(workspace) {
  workspace.upsertAgent({
    id: "agent:lead",
    slug: "lead",
    name: "幕僚长",
    roleTitle: "负责人",
    description: "统筹推进",
    systemPrompt: "统筹推进",
    isSecretary: true,
  });
  workspace.upsertAgent({
    id: "agent:coder",
    slug: "coder",
    name: "代码审查",
    roleTitle: "工程师",
    description: "审查代码",
    systemPrompt: "审查代码",
  });
  workspace.upsertAgent({
    id: "agent:reviewer",
    slug: "reviewer",
    name: "安全审校",
    roleTitle: "审校官",
    description: "安全审校",
    systemPrompt: "安全审校",
  });
}

test("selectAgentMatters includes owned and participated matters with accurate owner vs participant badges and active-first ordering", () => {
  const baseTask = {
    title: "t",
    text: "body",
    status: "completed",
    createdAt: 1000,
    updatedAt: 1000,
  };
  const matters = [
    {
      task: { ...baseTask, id: "m-done-owner", title: "已完成主导", updatedAt: 4000 },
      ownerAgentId: "agent:coder",
      collaboratorIds: [],
      matterPhase: "completed",
      progressDone: 1,
      progressTotal: 1,
      bossSummary: "done",
      pendingDecisionCount: 0,
      subtaskCount: 0,
      artifactCount: 0,
    },
    {
      task: { ...baseTask, id: "m-running-collab", title: "进行中参与", status: "running", updatedAt: 2000 },
      ownerAgentId: "agent:lead",
      collaboratorIds: ["agent:coder"],
      matterPhase: "running",
      progressDone: 0,
      progressTotal: 2,
      bossSummary: "working",
      pendingDecisionCount: 0,
      subtaskCount: 2,
      artifactCount: 0,
    },
    {
      task: { ...baseTask, id: "m-subtask-only", title: "子任务参与", updatedAt: 5000 },
      ownerAgentId: "agent:lead",
      collaboratorIds: [],
      matterPhase: "completed",
      progressDone: 1,
      progressTotal: 1,
      bossSummary: "done",
      pendingDecisionCount: 0,
      subtaskCount: 1,
      artifactCount: 0,
      subtasksPreview: [{ id: "s1", title: "实现", status: "completed", assigneeAgentId: "agent:coder" }],
    },
    {
      task: { ...baseTask, id: "m-unrelated", title: "无关任务", updatedAt: 9000 },
      ownerAgentId: "agent:lead",
      collaboratorIds: ["agent:reviewer"],
      matterPhase: "completed",
      progressDone: 1,
      progressTotal: 1,
      bossSummary: "done",
      pendingDecisionCount: 0,
      subtaskCount: 0,
      artifactCount: 0,
    },
  ];

  const selected = selectAgentMatters(matters, "agent:coder");
  assert.deepEqual(
    selected.map((x) => ({ id: x.matter.task.id, role: x.role })),
    [
      { id: "m-running-collab", role: "participant" },
      { id: "m-subtask-only", role: "participant" },
      { id: "m-done-owner", role: "owner" },
    ],
  );
  assert.equal(resolveAgentMatterRole(matters[3], "agent:coder"), null);
});

test("buildMatterSummary automatically folds review assignees and mailbox handoff recipients into collaboratorIds", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const matter = engine.handle("matter_create", {
    title: "MR !591 安全复核",
    text: "请审查 MR !591",
    ownerAgentId: "agent:lead",
  });

  // Invite agent:coder via handoff mail and agent:reviewer via review child task
  store.workspace.sendMail({
    channelId: matter.task.channelId,
    taskId: matter.task.id,
    rootTaskId: matter.task.id,
    fromAgentId: "agent:lead",
    toAgentId: "agent:coder",
    kind: "handoff",
    subject: "协助排查鸿蒙回跳",
    body: "请帮忙检查清单配置",
  });
  store.createBackgroundTask({
    requestId: `review:${matter.task.id}:r1`,
    title: "安全审校",
    text: "请执行安全复核",
    channelId: matter.task.channelId,
    assigneeAgentId: "agent:reviewer",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "review",
  });

  const matters = store.listMatters({});
  const found = matters.find((m) => m.task.id === matter.task.id);
  assert.ok(found);
  assert.equal(resolveAgentMatterRole(found, "agent:lead"), "owner");
  assert.equal(resolveAgentMatterRole(found, "agent:coder"), "participant");
  assert.equal(resolveAgentMatterRole(found, "agent:reviewer"), "participant");
});
