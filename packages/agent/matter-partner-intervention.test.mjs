import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function startRunForTask(store, task, agentId, channelId) {
  return store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
}

test("matter_instruct routes @mentioned partner directly to intervene inside the current matter", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-partner-intervene-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "测试任务内伙伴介入" });
  const project = engine.handle("project_upsert", { orgId: org.id, name: "Superun iOS" });
  const dev = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:dev-100001",
    name: "superun 开发工程师",
    description: "客户端研发",
  });
  const ops = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:43d36d85-541",
    name: "superun 运维工程师",
    description: "发布与运维",
  });
  const qa = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:qa-100003",
    name: "测试专家",
    description: "质量验收",
  });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    projectId: project.id,
    title: "App Store 重新提审",
    text: "推进 App Store 重新提审的最后 3 步收口",
    ownerAgentId: dev.id,
  });

  // Finish root turn owned by dev
  const rootRun = startRunForTask(store, matter.task, dev.id, matter.task.channelId);
  store.saveAssistant(rootRun.id, rootRun.assistantId, "1. Glow 发布生产（!2613 + !2620），可交 superun 运维工程师发并验收。");
  store.finish(rootRun.id, "completed");

  // 1. User summons @superun 运维工程师 inside the current matter
  const xrayAfterSummon = engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "@superun 运维工程师 帮我把 Glow 发生产并验收两个协议页",
  });

  const followups1 = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups1.length, 1);
  const opsFollowup = followups1[0];
  assert.equal(opsFollowup.assigneeAgentId, ops.id, "followup must be assigned to the @mentioned partner");
  assert.equal(opsFollowup.projectId, project.id, "followup must inherit matter projectId");
  assert.match(opsFollowup.title, /superun 运维工程师介入/);
  assert.match(opsFollowup.text, /原负责人：superun 开发工程师/);
  assert.match(opsFollowup.text, /Glow 发布生产（!2613 \+ !2620）/, "intervening partner must receive prior conclusion context");

  assert.equal(xrayAfterSummon.matter.ownerAgentId, dev.id, "matter owner must stay unchanged");
  assert.ok(
    xrayAfterSummon.matter.collaboratorIds.includes(ops.id),
    "intervening partner must appear in matter collaboratorIds",
  );
  const opsTimelineItem = xrayAfterSummon.timeline.find((ev) => ev.kind === "followup" && ev.taskId === opsFollowup.id);
  assert.equal(opsTimelineItem?.fromAgentId, ops.id, "timeline followup must attribute reply to intervening partner");
  const bossMail = xrayAfterSummon.timeline.find((ev) => ev.kind === "mail" && ev.subKind === "boss_instruction");
  assert.equal(bossMail?.metadata?.interveningAgentId, ops.id);

  // Finish ops's intervening turn
  const opsRun = startRunForTask(store, opsFollowup, ops.id, matter.task.channelId);
  store.saveAssistant(opsRun.id, opsRun.assistantId, "Glow !2613 + !2620 已发布生产，两个协议页验收通过。");
  store.finish(opsRun.id, "completed");

  // 2. Subsequent normal follow-up (no @mention) routes back to matter owner with ops's result in context
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "运维发完生产了，继续打 appstore 候选包",
  });
  const followups2 = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups2.length, 2);
  const devFollowup = followups2[1];
  assert.equal(devFollowup.assigneeAgentId, dev.id, "follow-up without @mention must return to matter owner");
  assert.match(devFollowup.text, /两个协议页验收通过/, "owner must receive intervening partner's completed result");

  // Finish dev followup so we can test multi-mention behavior
  const devRun2 = startRunForTask(store, devFollowup, dev.id, matter.task.channelId);
  store.finish(devRun2.id, "completed");

  // 2b. Mid-sentence @mention is treated purely as contextual reference — never hijacks or fans out
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "你先梳理下提审材料，如果遇到部署问题可以找 @superun 运维工程师，测试问题可以找 @测试专家",
  });
  const followupsRef = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followupsRef.length, 3, "mid-sentence @mentions must stay with lead instead of parallel fan-out");
  assert.equal(followupsRef[2].assigneeAgentId, dev.id, "mid-sentence @mention must stay routed to current lead");
  assert.equal(store.listSubtasksForMatter(matter.task.id, false).length, 0, "mid-sentence @mentions must not spawn fanout subtasks");
  const devRunRef = startRunForTask(store, followupsRef[2], dev.id, matter.task.channelId);
  store.finish(devRunRef.id, "completed");

  // 2c. Explicit skipMentionFanout overrides even a leading @mention so user can force sending to lead
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "@superun 运维工程师 这句我只是引用一下，仍由主控处理",
    skipMentionFanout: true,
  });
  const followupsSkip = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followupsSkip.length, 4);
  assert.equal(followupsSkip[3].assigneeAgentId, dev.id);
  const devRunSkip = startRunForTask(store, followupsSkip[3], dev.id, matter.task.channelId);
  store.finish(devRunSkip.id, "completed");

  // 3. Leading multi-@mention triggers zero-hop parallel fan-out directly to each mentioned partner
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "请 @superun 运维工程师 和 @测试专家 一起复核上线状态",
  });
  const followups3 = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups3.length, 4, "zero-hop multi-mention fan-out should not wait on a lead-owner followup hop");
  const fanoutSubtasks = store.listSubtasksForMatter(matter.task.id, false);
  assert.equal(fanoutSubtasks.length, 2);
  assert.deepEqual(
    fanoutSubtasks.map((s) => s.assigneeAgentId).sort(),
    [ops.id, qa.id].sort(),
    "both @mentioned partners receive direct parallel fan-out subtasks",
  );
  assert.ok(qa.id);
});

test("matter_instruct with deliveryMode=auto never steers a different running partner when @mentioning another partner", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-partner-intervene-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "测试插话隔离" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, name: "superun 开发工程师", description: "研发" });
  const ops = engine.handle("agent_upsert", { orgId: org.id, name: "superun 运维工程师", description: "运维" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "线上发布",
    text: "准备发布",
    ownerAgentId: dev.id,
  });

  // Simulate dev running a live steerable turn on the root matter
  const activeRun = startRunForTask(store, matter.task, dev.id, matter.task.channelId);
  let steeredDev = false;
  let abortedDev = false;
  const abort = new AbortController();
  abort.signal.addEventListener("abort", () => { abortedDev = true; });
  engine.backgroundRuns.set(activeRun.id, {
    id: activeRun.id,
    assistantId: activeRun.assistantId,
    channelId: matter.task.channelId,
    agentId: dev.id,
    phase: "thinking",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    externalAbort: abort,
    steer: async () => {
      steeredDev = true;
      return true;
    },
  });

  // User summons @superun 运维工程师 with deliveryMode="auto" (⌘+Enter)
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "@superun 运维工程师 先把 Glow 发生产",
    deliveryMode: "auto",
  });

  assert.equal(steeredDev, false, "must NOT steer dev's active run when user summoned ops");
  assert.equal(abortedDev, true, "must interrupt dev's active run before switching to ops");
  const followups = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].assigneeAgentId, ops.id, "queued interrupt followup must target ops");
});
