import assert from "node:assert/strict";
import test from "node:test";
import { handleTeamMcpTool as handleTeamTool } from "./mcp/handlers-team.ts";
import { handleWorkspaceMcpTool as handleWorkspaceTool } from "./mcp/handlers-workspace.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function makeContext(store) {
  return {
    store,
    callbacks: {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      onMatterChanged: () => {},
      onScheduleTriggered: () => {},
      requestApproval: async () => "approved",
    },
    assertActiveGrant: () => {},
    skillTemplateVars: () => ({}),
    syncPartnerSkills: () => ({}),
    refreshRunGrantAgent: () => {},
  };
}

function makeGrant(agent, channelId, extras = {}) {
  return {
    token: `tok:${agent.id}:${channelId}`,
    runId: `run:${agent.id}:${channelId}`,
    channelId,
    agentId: agent.id,
    role: "owner",
    agent,
    taskDir: ".",
    cwd: ".",
    ...extras,
  };
}

test("same-space local channels can trigger schedules and read tasks/artifacts across channels", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-task-read-boundary-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const ctx = makeContext(store);

  const orgA = store.workspace.upsertOrganization({ name: "空间 A", slug: "org-a" });
  const agentA = store.workspace.upsertAgent({
    orgId: orgA.id,
    name: "幕僚长 A",
    handle: "chief-a",
    roleSummary: "统筹 A",
    systemPrompt: "A",
  });
  const chLocal1 = store.workspace.createChannel({
    id: `local-a-1`,
    orgId: orgA.id,
    kind: "direct",
    title: "本地频道 1",
    primaryAgentId: agentA.id,
  });
  const chLocal2 = store.workspace.createChannel({
    id: `local-a-2`,
    orgId: orgA.id,
    kind: "team",
    title: "本地频道 2",
    primaryAgentId: agentA.id,
  });
  const chExt1 = store.workspace.createChannel({
    id: `ext:feishu:chat-a-1`,
    orgId: orgA.id,
    kind: "team",
    title: "飞书群 1",
    primaryAgentId: agentA.id,
  });

  // Schedule created on local channel 1
  const schedule = store.createSchedule({
    requestId: "sched-req-a1",
    orgId: orgA.id,
    title: "每日例行汇报",
    text: "汇总今日状态",
    startsAt: Date.now() + 60_000,
    timeZone: "Asia/Shanghai",
    cadence: "daily",
    channelId: chLocal1.id,
  });

  // Local channel 2 triggers schedule_manage(run_now) and immediately queries team_get_task & artifact_list
  const grantLocal2 = makeGrant(agentA, chLocal2.id);
  const runResult = await handleWorkspaceTool(ctx, grantLocal2, "schedule_manage", {
    scheduleId: schedule.id,
    action: "run_now",
  });
  assert.equal(runResult.triggered, true);
  assert.ok(runResult.taskId);

  const taskDetail = await handleTeamTool(ctx, grantLocal2, "team_get_task", {
    taskId: runResult.taskId,
  });
  assert.equal(taskDetail.task.id, runResult.taskId);
  assert.equal(taskDetail.task.channelId, chLocal1.id);

  const artifacts = await handleWorkspaceTool(ctx, grantLocal2, "artifact_list", {
    taskId: runResult.taskId,
  });
  assert.ok(Array.isArray(artifacts.artifacts));

  // Local workspace grant can also inspect a same-space external channel task
  const extTask = store.createBackgroundTask({
    orgId: orgA.id,
    requestId: "ext-task-a1",
    title: "飞书群任务",
    text: "跟进外部消息",
    channelId: chExt1.id,
    assigneeAgentId: agentA.id,
  });
  const extDetailFromLocal = await handleTeamTool(ctx, grantLocal2, "team_get_task", {
    taskId: extTask.id,
  });
  assert.equal(extDetailFromLocal.task.id, extTask.id);
});

test("external channels remain strictly isolated to their own channelId", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-task-read-ext-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const ctx = makeContext(store);

  const orgA = store.workspace.upsertOrganization({ name: "空间 A", slug: "org-a" });
  const agentA = store.workspace.upsertAgent({
    orgId: orgA.id,
    name: "幕僚长 A",
    handle: "chief-a",
    roleSummary: "统筹 A",
    systemPrompt: "A",
  });
  const chLocal = store.workspace.createChannel({
    id: `local-a`,
    orgId: orgA.id,
    kind: "direct",
    title: "本地私聊",
    primaryAgentId: agentA.id,
  });
  const chExt1 = store.workspace.createChannel({
    id: `ext:feishu:chat-1`,
    orgId: orgA.id,
    kind: "team",
    title: "飞书群 1",
    primaryAgentId: agentA.id,
  });
  const chExt2 = store.workspace.createChannel({
    id: `ext:feishu:chat-2`,
    orgId: orgA.id,
    kind: "team",
    title: "飞书群 2",
    primaryAgentId: agentA.id,
  });

  const localTask = store.createBackgroundTask({
    orgId: orgA.id,
    requestId: "local-secret-task",
    title: "主人本地任务",
    text: "私密内容",
    channelId: chLocal.id,
    assigneeAgentId: agentA.id,
  });
  const ext1Task = store.createBackgroundTask({
    orgId: orgA.id,
    requestId: "ext1-task",
    title: "飞书群 1 任务",
    text: "群 1 内容",
    channelId: chExt1.id,
    assigneeAgentId: agentA.id,
  });
  const ext2Task = store.createBackgroundTask({
    orgId: orgA.id,
    requestId: "ext2-task",
    title: "飞书群 2 任务",
    text: "群 2 内容",
    channelId: chExt2.id,
    assigneeAgentId: agentA.id,
  });
  const localSchedule = store.createSchedule({
    requestId: "local-sched",
    orgId: orgA.id,
    title: "本地定时任务",
    text: "本地例行",
    startsAt: Date.now() + 60_000,
    timeZone: "Asia/Shanghai",
    cadence: "daily",
    channelId: chLocal.id,
  });

  const grantExt1 = makeGrant(agentA, chExt1.id, { piHostMode: "external" });

  // Own external channel task is readable
  const own = await handleTeamTool(ctx, grantExt1, "team_get_task", { taskId: ext1Task.id });
  assert.equal(own.task.id, ext1Task.id);

  // Local channel task & other external channel task are rejected
  await assert.rejects(
    () => handleTeamTool(ctx, grantExt1, "team_get_task", { taskId: localTask.id }),
    /不能跨频道访问该任务/,
  );
  await assert.rejects(
    () => handleTeamTool(ctx, grantExt1, "team_get_task", { taskId: ext2Task.id }),
    /不能跨频道访问该任务/,
  );
  await assert.rejects(
    () => handleWorkspaceTool(ctx, grantExt1, "artifact_list", { taskId: localTask.id }),
    /不能跨频道读取产物/,
  );
  await assert.rejects(
    () => handleWorkspaceTool(ctx, grantExt1, "schedule_manage", { scheduleId: localSchedule.id, action: "run_now" }),
    /不能跨频道操作该定时任务/,
  );
});

test("cross-space access and cross-channel subtask mutation remain blocked", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-task-read-cross-org-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const ctx = makeContext(store);

  const orgA = store.workspace.upsertOrganization({ name: "空间 A", slug: "org-a" });
  const orgB = store.workspace.upsertOrganization({ name: "空间 B", slug: "org-b" });
  const agentA = store.workspace.upsertAgent({
    orgId: orgA.id,
    name: "幕僚长 A",
    handle: "chief-a",
    roleSummary: "统筹 A",
    systemPrompt: "A",
  });
  const agentB = store.workspace.upsertAgent({
    orgId: orgB.id,
    name: "幕僚长 B",
    handle: "chief-b",
    roleSummary: "统筹 B",
    systemPrompt: "B",
  });
  const chA1 = store.workspace.createChannel({
    id: `local-a-1`,
    orgId: orgA.id,
    kind: "direct",
    title: "空间 A 频道 1",
    primaryAgentId: agentA.id,
  });
  const chA2 = store.workspace.createChannel({
    id: `local-a-2`,
    orgId: orgA.id,
    kind: "team",
    title: "空间 A 频道 2",
    primaryAgentId: agentA.id,
  });
  const chB = store.workspace.createChannel({
    id: `local-b-1`,
    orgId: orgB.id,
    kind: "direct",
    title: "空间 B 频道 1",
    primaryAgentId: agentB.id,
  });

  const matterA = store.createBackgroundTask({
    orgId: orgA.id,
    requestId: "matter-a",
    title: "空间 A 任务",
    text: "A 的任务",
    channelId: chA1.id,
    assigneeAgentId: agentA.id,
    taskKind: "matter",
  });
  const subtaskA = store.createBackgroundTask({
    orgId: orgA.id,
    requestId: "subtask-a",
    title: "空间 A 子步骤",
    text: "A 的子步骤",
    channelId: chA1.id,
    assigneeAgentId: agentA.id,
    parentTaskId: matterA.id,
    rootTaskId: matterA.id,
    taskKind: "subtask",
  });
  const scheduleA = store.createSchedule({
    requestId: "sched-a",
    orgId: orgA.id,
    title: "空间 A 定时任务",
    text: "A 例行",
    startsAt: Date.now() + 60_000,
    timeZone: "Asia/Shanghai",
    cadence: "daily",
    channelId: chA1.id,
  });

  const grantB = makeGrant(agentB, chB.id);
  await assert.rejects(
    () => handleTeamTool(ctx, grantB, "team_get_task", { taskId: matterA.id }),
    /不能跨频道访问该任务/,
  );
  await assert.rejects(
    () => handleWorkspaceTool(ctx, grantB, "artifact_list", { taskId: matterA.id }),
    /不能跨频道读取产物/,
  );
  await assert.rejects(
    () => handleWorkspaceTool(ctx, grantB, "schedule_manage", { scheduleId: scheduleA.id, action: "run_now" }),
    /不能跨空间操作该定时任务/,
  );
  await assert.rejects(
    () => handleWorkspaceTool(ctx, grantB, "schedule_upsert", {
      scheduleId: scheduleA.id,
      title: "篡改",
      text: "篡改",
      cadence: "daily",
      timeOfDay: "09:00",
    }),
    /不能跨空间操作该定时任务/,
  );

  // Subtask write recovery remains strictly channel-scoped even within the same space
  const grantA2 = makeGrant(agentA, chA2.id);
  await assert.rejects(
    () => handleTeamTool(ctx, grantA2, "team_skip_subtask", { taskId: subtaskA.id, reason: "跨频道跳过" }),
    /不能跨频道操作该子任务/,
  );
});
