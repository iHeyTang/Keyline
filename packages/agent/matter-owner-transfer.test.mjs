import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { finishTaskWithReply, startRunForTask } from "./matter-self-organizing-collab-fixture.mjs";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function setup(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-owner-transfer-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};

  const org = engine.handle("organization_upsert", { name: "研发空间" });
  const intake = engine.handle("agent_upsert", { orgId: org.id, name: "需求接待" });
  const root = engine.handle("matter_create", {
    orgId: org.id,
    title: "智能体名称校验",
    text: "请补齐智能体名称保存时的关键词校验。",
  }).task;
  const dev = engine.handle("agent_upsert", { orgId: org.id, name: "应用开发工程师" });

  const handoff = (sender, recipient, overrides = {}) => handleTeamMcpTool({
    store,
    callbacks: {
      onMatterHandoff: input => engine.orchestrator.dispatchMatterHandoff({ ...input, deferTick: true }),
    },
  }, {
    agent: sender,
    agentId: sender.id,
    taskId: root.id,
    rootTaskId: root.id,
    channelId: root.channelId,
  }, "team_handoff", {
    toAgentId: recipient.id,
    subject: "补齐名称校验",
    summary: "已确认校验需要在保存接口实现，请负责开发、验证和后续沟通。",
    ...overrides,
  });

  const instruct = async (instruction, assigneeAgentId) => {
    const previous = new Set(store.listFollowupsForMatter(root.id, false).map(task => task.id));
    await engine.handle("matter_instruct", { taskId: root.id, instruction, assigneeAgentId });
    const created = store.listFollowupsForMatter(root.id, false).filter(task => !previous.has(task.id));
    assert.equal(created.length, 1);
    return created[0];
  };

  return { store, engine, org, root, intake, dev, handoff, instruct };
}

test("owner handoff directs new messages to the specialist during and after the handoff", async (t) => {
  const { store, engine, org, root, intake, dev, handoff, instruct } = setup(t);
  assert.equal(root.ownerAgentId, intake.id);
  const product = engine.handle("project_upsert", { orgId: org.id, name: "研发产品" });
  const prompt = engine.v2PromptLines(intake, true, root.id, root.channelId);
  const intakeRun = startRunForTask(store, root, intake.id, root.channelId);

  const transfer = await handoff(intake, dev, { transferOwnership: true, projectId: product.id });
  const updated = store.getMatterXray(root.id).matter;
  assert.equal(updated.ownerAgentId, dev.id);
  assert.equal(updated.task.assigneeAgentId, intake.id);
  assert.equal(updated.task.projectId, product.id);
  const relayTask = store.background.task(transfer.wokenTaskId);
  assert.equal(relayTask.assigneeAgentId, dev.id);
  assert.equal(relayTask.projectId, product.id);

  const intakeReply = "已定位需要补齐校验的保存接口，开发伙伴继续负责。";
  store.saveAssistant(intakeRun.id, intakeRun.assistantId, intakeReply);
  store.finish(intakeRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(root.id, "completed", intakeReply);
  const relayRun = startRunForTask(store, relayTask, dev.id, root.channelId);

  const whileWorking = await instruct("已有名称不变时也能保存设置吗？");
  assert.equal(whileWorking.assigneeAgentId, dev.id);

  const developerReply = "名称不变时仍可保存其他设置。";
  store.saveAssistant(relayRun.id, relayRun.assistantId, developerReply);
  store.finish(relayRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(relayTask.id, "completed", developerReply);
  finishTaskWithReply(store, engine.orchestrator, whileWorking, dev.id, root.channelId, "已验证原名称的兼容路径。");

  const afterHandoff = await instruct("再核对模板创建场景。");
  assert.equal(afterHandoff.assigneeAgentId, dev.id);
  const explicitlyDirected = await instruct("帮我补充最初的需求说明。", intake.id);
  assert.equal(explicitlyDirected.assigneeAgentId, intake.id);
  assert.equal(store.getMatterXray(root.id).matter.ownerAgentId, dev.id);
  assert.ok(prompt.some(line => line.includes("team_handoff") && line.includes("transferOwnership")));
});

test("an ordinary handoff keeps unmentioned follow-up messages with the original owner", async (t) => {
  const { store, root, intake, dev, handoff, instruct } = setup(t);
  const collaboration = await handoff(intake, dev);
  assert.equal(store.background.task(collaboration.wokenTaskId).assigneeAgentId, dev.id);
  assert.equal(store.getMatterXray(root.id).matter.ownerAgentId, intake.id);
  const followup = await instruct("请汇总当前处理进度。");
  assert.equal(followup.assigneeAgentId, intake.id);

  const takeover = await handoff(intake, dev, { transferOwnership: true, autoWake: false });
  assert.equal(takeover.ownerAgentId, dev.id);
  assert.equal(takeover.wokenTaskId, undefined);
  assert.equal(store.listSubtasksForMatter(root.id, false).length, 1);
  assert.equal((await instruct("请继续完成验证。")).assigneeAgentId, dev.id);
});

test("owner transfer retargets unstarted default follow-ups and preserves explicit recipients", async (t) => {
  const { store, root, intake, dev, handoff, instruct } = setup(t);
  startRunForTask(store, root, intake.id, root.channelId);
  const defaultFollowup = await instruct("还有一个输入边界需要一起验证。");
  const explicitFollowup = await instruct("请你保留一份原始需求。", intake.id);
  assert.equal(defaultFollowup.assigneeAgentId, intake.id);
  assert.equal(explicitFollowup.assigneeAgentId, intake.id);

  await handoff(intake, dev, { transferOwnership: true });

  assert.equal(store.background.task(defaultFollowup.id).assigneeAgentId, dev.id);
  assert.equal(store.background.task(explicitFollowup.id).assigneeAgentId, intake.id);
  const mail = store.workspace.listMail({ rootTaskId: root.id });
  assert.equal(mail.find(item => item.metadata?.followupTaskId === defaultFollowup.id)?.toAgentId, dev.id);
  assert.equal(mail.find(item => item.metadata?.followupTaskId === explicitFollowup.id)?.toAgentId, intake.id);
});

test("a user can change a queued or finished Matter's owner without starting another turn", async (t) => {
  const { store, engine, root, intake, dev, instruct } = setup(t);
  const setOwner = ownerAgentId => engine.handle("matter_set_owner", { taskId: root.id, ownerAgentId });
  const queued = await setOwner(dev.id);
  assert.equal(queued.ownerAgentId, dev.id);
  assert.equal(queued.task.assigneeAgentId, dev.id);
  assert.equal(queued.task.status, "queued");

  finishTaskWithReply(store, engine.orchestrator, queued.task, dev.id, root.channelId, "名称校验开发完成。");
  const finished = await setOwner(intake.id);
  assert.equal(finished.ownerAgentId, intake.id);
  assert.equal(finished.task.assigneeAgentId, dev.id);
  assert.equal(finished.task.status, "completed");
  assert.equal(store.listFollowupsForMatter(root.id, false).length, 0);
  assert.equal((await instruct("请补齐发布记录。")).assigneeAgentId, intake.id);
});

test("invalid owner transfers leave the Matter and handoff state unchanged", async (t) => {
  const { store, engine, org, root, intake, dev, handoff } = setup(t);
  const unrelated = engine.handle("matter_create", {
    orgId: org.id,
    title: "另一个任务",
    text: "另一个需求。",
    ownerAgentId: intake.id,
  }).task;
  const otherOrg = engine.handle("organization_upsert", { name: "另一个空间" });
  const outsider = engine.handle("agent_upsert", { orgId: otherOrg.id, name: "外部伙伴" });
  const inactive = engine.handle("agent_upsert", { orgId: org.id, name: "已离队伙伴" });
  engine.handle("agent_archive", { id: inactive.id, archived: true });
  const update = async ownerAgentId => engine.handle("matter_set_owner", { taskId: root.id, ownerAgentId });

  await assert.rejects(() => update(outsider.id), /伙伴|空间|组织/);
  await assert.rejects(() => update(inactive.id), /伙伴|归档/);
  await assert.rejects(handoff(dev, intake, { transferOwnership: true }), /负责人|接管|转交/);
  await assert.rejects(handoff(intake, outsider, { transferOwnership: true }), /伙伴|空间|组织/);
  await assert.rejects(handoff(intake, dev, {
    transferOwnership: true, rootTaskId: unrelated.id, taskId: unrelated.id,
  }), /任务/);
  await assert.rejects(handoff(intake, dev, { transferOwnership: true, returnToAgentId: intake.id }), /负责人|自动回传/);
  await assert.rejects(handoff(intake, dev, { transferOwnership: true, subject: "x".repeat(321) }), /主题/);
  assert.equal(store.background.task(root.id).ownerAgentId, intake.id);
  assert.equal(store.listSubtasksForMatter(root.id, false).length, 0);
  assert.equal(store.workspace.listMail({ rootTaskId: root.id }).some(mail => mail.kind === "handoff"), false);
});
