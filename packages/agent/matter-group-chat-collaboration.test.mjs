import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { composeComposerPrompt, BUILTIN_SLASH_COMMANDS, parseMatterReviewInstruction } from "./composer-commands.ts";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";
import { classifyMatterTimelineItem } from "../../src/shared/matter-thread-presentation.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-group-collab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startRunForTask(store, task, agentId, channelId) {
  return store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
}

test("subtasks and reviews appear live in Matter timeline while queued/running and keep full untruncated body on completion", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "测试群聊子任务实时可见" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "superun 开发工程师", description: "研发" });
  const feishu = engine.handle("agent_upsert", { orgId: org.id, id: "agent:feishu", name: "superun 飞书事务助理", description: "飞书事务" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "清理旧待办台账残留",
    text: "排查并清理待办台账残留记忆",
    ownerAgentId: dev.id,
  });

  // Complete root turn
  const rootRun = startRunForTask(store, matter.task, dev.id, matter.task.channelId);
  store.saveAssistant(rootRun.id, rootRun.assistantId, "我已立即派子任务让飞书事务助理自查清理。");
  store.finish(rootRun.id, "completed");

  // Dispatch subtask to feishu peer right after root turn
  const sub = store.createBackgroundTask({
    orgId: org.id,
    requestId: "plan:sub:feishu-1",
    title: "排查并清理飞书事务助理中的待办台账残留记忆",
    text: "自查并清理私有记忆与残留配置",
    channelId: matter.task.channelId,
    creatorAgentId: dev.id,
    assigneeAgentId: feishu.id,
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
    workspaceMode: "shared",
  });

  // 1. While queued: MUST already appear in timeline as a live partner turn below root report!
  const queuedXray = store.getMatterXray(matter.task.id);
  const queuedItem = queuedXray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === sub.id);
  assert.ok(queuedItem, "queued subtask must appear in matter timeline immediately");
  assert.equal(queuedItem.fromAgentId, feishu.id);
  assert.equal(queuedItem.metadata?.status, "queued");

  const queuedPres = classifyMatterTimelineItem(queuedItem, {
    rootTaskId: matter.task.id,
    timeline: queuedXray.timeline,
  });
  assert.equal(queuedPres.kind, "agent_message");
  assert.equal(queuedPres.turnKind, "subtask");
  assert.equal(queuedPres.taskStatus, "queued");
  assert.equal(queuedPres.badge?.label, "排队中");

  const queuedModel = buildMatterThreadModel({
    matter: queuedXray.matter,
    timeline: queuedXray.timeline,
    rootRunSummary: queuedXray.runsByTask[matter.task.id],
    runsByTask: queuedXray.runsByTask,
  });
  const rootIdx = queuedModel.entries.findIndex((e) => e.id === "root-report");
  const subIdx = queuedModel.entries.findIndex((e) => e.kind === "timeline" && e.item.taskId === sub.id);
  assert.ok(rootIdx >= 0 && subIdx > rootIdx, "running/queued subtask must render BELOW the parent turn that dispatched it");

  // 2. While running with streaming partial text: live body & running badge appear!
  const subRun = startRunForTask(store, sub, feishu.id, matter.task.channelId);
  store.saveAssistant(subRun.id, subRun.assistantId, "正在检索私有记忆条目，已定位到 2 条旧台账引用…");

  const runningXray = store.getMatterXray(matter.task.id);
  const runningItem = runningXray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === sub.id);
  assert.ok(runningItem);
  assert.equal(runningItem.metadata?.status, "running");
  assert.match(runningItem.body, /已定位到 2 条旧台账引用/);
  assert.ok(runningXray.runsByTask[sub.id], "runsByTask must include running subtask run summary");

  const runningPres = classifyMatterTimelineItem(runningItem, {
    rootTaskId: matter.task.id,
    timeline: runningXray.timeline,
  });
  assert.equal(runningPres.kind, "agent_message");
  assert.equal(runningPres.badge, undefined, "active partner turns must not render noisy status badges");

  // 3. After completion with a long (>800 char) report: full body MUST NOT be truncated to 480 chars!
  const longReport = `自查完成，详细清理清单如下：\n${"A".repeat(750)}\n全部验证通过。`;
  store.saveAssistant(subRun.id, subRun.assistantId, longReport);
  store.finish(subRun.id, "completed");

  const doneXray = store.getMatterXray(matter.task.id);
  const doneItem = doneXray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === sub.id);
  assert.ok(doneItem);
  assert.equal(doneItem.metadata?.status, "completed");
  assert.ok(doneItem.body.length > 750, "completed subtask speech must not be truncated at 480 chars");
  assert.match(doneItem.body, /全部验证通过/);
});

test("/review inside a Matter directly invites a reviewer partner into the group chat without forced readonly", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "测试任务内独立复核群聊" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "superun 开发工程师", description: "开发实现" });
  const qa = engine.handle("agent_upsert", { orgId: org.id, id: "agent:qa", name: "代码审校官", roleTitle: "代码审查与测试", description: "MR 代码审查与质量复核" });
  const ops = engine.handle("agent_upsert", { orgId: org.id, id: "agent:ops", name: "superun 运维工程师", description: "发布运维" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "推送改造 MR 审核",
    text: "完成 iOS 与服务端推送改造并提交 MR",
    ownerAgentId: dev.id,
  });

  const rootRun = startRunForTask(store, matter.task, dev.id, matter.task.channelId);
  store.saveAssistant(rootRun.id, rootRun.assistantId, "3 个仓库的 MR 已提交，可开展审核。");
  store.finish(rootRun.id, "completed");

  // 1. User runs /review without @mention -> auto-selects QA/reviewer peer (NOT owner!)
  const reviewCmd = BUILTIN_SLASH_COMMANDS.find((c) => c.id === "review");
  const composed = composeComposerPrompt({ text: "审核一下这些mr吧", command: reviewCmd });
  assert.deepEqual(parseMatterReviewInstruction(composed), { isReview: true, focusText: "审核一下这些mr吧" });

  const xray1 = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: composed,
  });

  const reviewTasks1 = store.listSubtasksForMatter(matter.task.id, false).filter((task) => task.taskKind === "review");
  assert.equal(reviewTasks1.length, 1, "should spawn a visible taskKind='review' turn directly");
  assert.equal(reviewTasks1[0].assigneeAgentId, qa.id, "should auto-pick peer reviewer partner over owner");
  assert.equal(reviewTasks1[0].executionSafetyMode, undefined, "must NOT force executionSafetyMode='readonly' by default");
  assert.equal(store.listFollowupsForMatter(matter.task.id, false).length, 0, "must NOT route /review through owner followup black-box");
  assert.ok(xray1.matter.collaboratorIds.includes(qa.id), "reviewer partner must join collaboratorIds");

  const reviewTimelineItem = xray1.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === reviewTasks1[0].id);
  assert.ok(reviewTimelineItem, "independent review turn must be visible immediately in timeline");
  assert.equal(reviewTimelineItem.fromAgentId, qa.id);
  const reviewPres = classifyMatterTimelineItem(reviewTimelineItem, {
    rootTaskId: matter.task.id,
    timeline: xray1.timeline,
  });
  assert.equal(reviewPres.kind, "agent_message");
  assert.equal(reviewPres.turnKind, "review");
  assert.equal(reviewPres.badge?.label, "排队中");
  assert.equal(reviewPres.badge?.tone, "muted");

  // Finish reviewer's turn and confirm next follow-up to owner receives reviewer's findings!
  const revRun = startRunForTask(store, reviewTasks1[0], qa.id, matter.task.channelId);
  store.saveAssistant(revRun.id, revRun.assistantId, "【必须关注】iOS 推送 Token 刷新时未做空值保护。");
  store.finish(revRun.id, "completed");

  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "按上面的审查意见修一下",
  });
  const followups = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].assigneeAgentId, dev.id);
  assert.match(followups[0].text, /代码审校官（独立复核）/, "owner must see reviewer partner's group-chat findings");
  assert.match(followups[0].text, /空值保护/);

  // 2. User runs /review with explicit @ops -> invites @ops directly!
  const composedSpecific = composeComposerPrompt({ text: `@${ops.name} 检查上线脚本`, command: reviewCmd });
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: composedSpecific,
  });
  const reviewTasks2 = store.listSubtasksForMatter(matter.task.id, false).filter((task) => task.taskKind === "review");
  assert.equal(reviewTasks2.length, 2);
  assert.equal(reviewTasks2[1].assigneeAgentId, ops.id);

  // 3. Multi-@ triggers zero-hop parallel fan-out directly to each mentioned partner
  const devRunF1 = startRunForTask(store, followups[0], dev.id, matter.task.channelId);
  store.finish(devRunF1.id, "completed");
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: `@${ops.name} @${qa.name} 一起确认下发布前准备`,
  });
  const subtasksAfterMulti = store.listSubtasksForMatter(matter.task.id, false).filter((task) => task.taskKind === "subtask");
  assert.equal(subtasksAfterMulti.length, 2, "multi-@ spawns parallel fan-out subtasks for both mentioned partners");
  assert.deepEqual(
    subtasksAfterMulti.map((t) => t.assigneeAgentId).sort(),
    [ops.id, qa.id].sort(),
  );
  for (const sub of subtasksAfterMulti) {
    assert.match(sub.text, /并行协同说明/);
    assert.match(sub.text, /superun 运维工程师/);
    assert.match(sub.text, /代码审校官/);
  }
});

test("Keyline native collaboration and review MCP tools are auto-allowed without spurious permission prompts", () => {
  for (const tool of [
    "mcp__keyline__independent_verify",
    "mcp__keyline__team_plan_subtasks",
    "mcp__keyline__team_handoff",
    "mcp__keyline__team_send_mail",
    "mcp__keyline__team_submit_review",
    "mcp__keyline__matter_doc_read",
    "mcp__keyline__matter_doc_list",
  ]) {
    assert.equal(classifyAcpPermissionRequest(tool, {}, "workspace_write").decision, "allow", `${tool} should auto-allow in ACP`);
    assert.equal(classifyRuntimePermissionAction(tool, "execute", {}, "workspace_write").decision, "allow", `${tool} should auto-allow in runtime`);
  }
  assert.equal(classifyAcpPermissionRequest("mcp__keyline__independent_verify", {}, "readonly").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("mcp__keyline__matter_doc_write", {}, "workspace_write").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("mcp__keyline__matter_doc_write", {}, "readonly").decision, "reject");
});
