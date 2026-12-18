import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { isDirectMentionFanoutRequestId, isFreshContextRequestId } from "./matter-relay.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-multi-mention-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockAvailableProvider(store) {
  return store.workspace.upsertProvider({
    id: "rt:mock-avail",
    name: "Mock Engine",
    kind: "cli_process",
    preset: "codex",
    command: "echo",
    available: true,
  });
}

function completeTaskWithAnswer(store, task, agentId, channelId, answerText) {
  const started = store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
  store.saveAssistant(started.id, started.assistantId, answerText);
  store.finish(started.id, "completed");
  return started;
}

test("matter_create @1 assigns owner directly and @2+ runs zero-hop parallel fan-out followed by lead-owner final synthesis", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};
  t.after(() => {
    engine.close();
    store.close();
  });

  const provider = createMockAvailableProvider(store);
  const org = engine.handle("organization_upsert", { name: "Product Org", mission: "产品协作" });
  const pm = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "产品经理",
    description: "需求与定价",
    runtimeProviderId: provider.id,
  });
  const arch = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "架构师",
    description: "技术架构",
    runtimeProviderId: provider.id,
  });
  const qa = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "测试专家",
    description: "质量验收",
    runtimeProviderId: provider.id,
  });
  const project = engine.handle("project_upsert", {
    orgId: org.id,
    name: "Keyline Core",
    defaultAgentId: pm.id,
  });

  // 1. Single @mention on matter_create overrides default project owner directly
  const single = engine.handle("matter_create", {
    orgId: org.id,
    projectId: project.id,
    text: "@架构师 评估一下 SQLite WAL 并发性能",
  });
  assert.equal(single.task.ownerAgentId, arch.id);
  assert.equal(store.listSubtasksForMatter(single.task.id, false).length, 0);

  // 2. Multi @mention on matter_create spawns zero-hop parallel subtasks for every mentioned partner
  const multi = engine.handle("matter_create", {
    orgId: org.id,
    projectId: project.id,
    text: "@产品经理 @架构师 @测试专家 一起碰一下资料库版本方案的风险与落地优先级",
  });
  const rootTask = store.background.task(multi.task.id);
  assert.equal(rootTask.status, "completed", "root matter skips redundant lead run when fan-out starts immediately");
  assert.equal(rootTask.matterPhase, "running");

  const fanoutSubs = store.listSubtasksForMatter(multi.task.id, false);
  assert.equal(fanoutSubs.length, 3);
  assert.deepEqual(
    fanoutSubs.map((s) => s.assigneeAgentId).sort(),
    [pm.id, arch.id, qa.id].sort(),
  );
  for (const sub of fanoutSubs) {
    const reqId = store.background.getTaskRequestId(sub.id);
    assert.equal(isDirectMentionFanoutRequestId(reqId), true);
    assert.equal(isFreshContextRequestId(reqId), true, "first-time fanout turns start with clean context");
    assert.match(sub.text, /系统会自动由任务负责人汇总最终结论/);
  }

  // Verify selectRunnableTasks selects ALL 3 mentioned partners concurrently in one tick!
  const runnable = engine.orchestrator.selectRunnableTasks();
  const runnableIdsForMulti = runnable
    .filter((r) => r.task.rootTaskId === multi.task.id)
    .map((r) => r.task.assigneeAgentId);
  assert.equal(runnableIdsForMulti.length, 3);

  // Complete first 2 fanout subtasks -> matter stays running without early synthesis
  for (const sub of fanoutSubs.slice(0, 2)) {
    const answerText = `${sub.title}：独立视角结论`;
    completeTaskWithAnswer(store, sub, sub.assigneeAgentId, multi.task.channelId, answerText);
    engine.orchestrator.onTaskRunFinished(sub.id, "completed", answerText);
  }
  assert.equal(store.listFollowupsForMatter(multi.task.id, false).length, 0);
  assert.equal(store.background.task(multi.task.id).matterPhase, "running");

  // Complete the 3rd fanout subtask -> triggers lead-owner final synthesis followup!
  const lastSub = fanoutSubs[2];
  const lastAnswer = `${lastSub.title}：质量验收风险结论`;
  completeTaskWithAnswer(store, lastSub, lastSub.assigneeAgentId, multi.task.channelId, lastAnswer);
  engine.orchestrator.onTaskRunFinished(lastSub.id, "completed", lastAnswer);

  const synthFollowups = store.listFollowupsForMatter(multi.task.id, false);
  assert.equal(synthFollowups.length, 1, "fanout completion must trigger one lead-owner synthesis followup");
  const synthTask = synthFollowups[0];
  assert.equal(synthTask.assigneeAgentId, pm.id);
  assert.equal(store.background.getTaskRequestId(synthTask.id), `finalize:${multi.task.id}`);
  assert.match(synthTask.title, /^汇总多方意见：/);
  assert.match(synthTask.text, /质量验收风险结论/);
  assert.match(synthTask.text, /提炼各方共识与核心结论/);
  assert.equal(store.background.task(multi.task.id).matterPhase, "finalizing");

  // Complete synthesis followup -> matter completes and delivers back to user
  const finalSummary = "综合三位伙伴意见：先落地 SQLite 版本库，同步补充回归用例。";
  completeTaskWithAnswer(store, synthTask, pm.id, multi.task.channelId, finalSummary);
  engine.orchestrator.onTaskRunFinished(synthTask.id, "completed", finalSummary);

  const finalRoot = store.background.task(multi.task.id);
  assert.equal(finalRoot.matterPhase, "completed");
  assert.equal(finalRoot.disposition, "needs_action");
});

test("matter_instruct @multiple partners fans out directly, isolates multi-wave context, and triggers wave-scoped final synthesis", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};
  t.after(() => {
    engine.close();
    store.close();
  });

  const provider = createMockAvailableProvider(store);
  const org = engine.handle("organization_upsert", { name: "Product Org", mission: "协作" });
  const pm = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "产品经理",
    description: "产品",
    runtimeProviderId: provider.id,
  });
  const arch = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "架构师",
    description: "架构",
    runtimeProviderId: provider.id,
  });
  const qa = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "测试专家",
    description: "测试",
    runtimeProviderId: provider.id,
  });

  // Root matter owned by pm and already completed
  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "重构版本管理",
    text: "先梳理需求",
    ownerAgentId: pm.id,
  });
  completeTaskWithAnswer(store, created.task, pm.id, created.task.channelId, "需求已梳理完成");
  engine.orchestrator.onTaskRunFinished(created.task.id, "completed", "需求已梳理完成");
  assert.equal(store.background.task(created.task.id).matterPhase, "completed");

  // Wave 1 follow-up explicitly mentions pm (returning) and arch (newcomer)
  engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "@产品经理 @架构师 针对上面方案分别评估一下投入产出和风险",
  });

  const wave1Subs = store.listSubtasksForMatter(created.task.id, false);
  assert.equal(wave1Subs.length, 2);
  const pmSub = wave1Subs.find((s) => s.assigneeAgentId === pm.id);
  const archSub = wave1Subs.find((s) => s.assigneeAgentId === arch.id);
  assert.ok(pmSub && archSub);
  const pmReqId = store.background.getTaskRequestId(pmSub.id);
  const archReqId = store.background.getTaskRequestId(archSub.id);
  assert.equal(isFreshContextRequestId(pmReqId), false, "returning partner continues own session");
  assert.equal(isFreshContextRequestId(archReqId), true, "newcomer starts with clean context");

  // Complete Wave 1 subtasks -> spawns Wave 1 final synthesis assigned to owner (pm)
  completeTaskWithAnswer(store, pmSub, pm.id, created.task.channelId, "WAVE1_PM_ROI：投入可控，收益明显。");
  engine.orchestrator.onTaskRunFinished(pmSub.id, "completed", "WAVE1_PM_ROI：投入可控，收益明显。");
  completeTaskWithAnswer(store, archSub, arch.id, created.task.channelId, "WAVE1_ARCH_RISK：注意大文件存储上限。");
  engine.orchestrator.onTaskRunFinished(archSub.id, "completed", "WAVE1_ARCH_RISK：注意大文件存储上限。");

  const wave1State = engine.orchestrator.getMatterRelayWaveState(created.task.id);
  assert.notEqual(wave1State.waveId, created.task.id);
  assert.equal(store.background.task(created.task.id).matterPhase, "finalizing");

  const wave1Synth = store.listFollowupsForMatter(created.task.id, false).at(-1);
  assert.ok(wave1Synth);
  assert.equal(wave1Synth.assigneeAgentId, pm.id);
  assert.equal(store.background.getTaskRequestId(wave1Synth.id), `finalize:${created.task.id}:${wave1State.waveId}`);
  assert.match(wave1Synth.text, /评估一下投入产出和风险/);
  assert.match(wave1Synth.text, /WAVE1_PM_ROI/);
  assert.match(wave1Synth.text, /WAVE1_ARCH_RISK/);

  completeTaskWithAnswer(store, wave1Synth, pm.id, created.task.channelId, "第一轮汇总：ROI 合理，设定 512KB 文本阈值。");
  engine.orchestrator.onTaskRunFinished(wave1Synth.id, "completed", "第一轮汇总：ROI 合理，设定 512KB 文本阈值。");
  assert.equal(store.background.task(created.task.id).matterPhase, "completed");

  // Wave 2 follow-up immediately after Wave 1 (same millisecond window) mentions arch & qa
  engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "@架构师 @测试专家 再确认一下回滚冲突的边界用例",
  });
  const allSubsAfterWave2 = store.listSubtasksForMatter(created.task.id, false);
  assert.equal(allSubsAfterWave2.length, 4);
  const wave2Subs = allSubsAfterWave2.filter((s) => s.id !== pmSub.id && s.id !== archSub.id);
  assert.equal(wave2Subs.length, 2);

  const archSub2 = wave2Subs.find((s) => s.assigneeAgentId === arch.id);
  const qaSub2 = wave2Subs.find((s) => s.assigneeAgentId === qa.id);
  assert.ok(archSub2 && qaSub2);
  assert.equal(isFreshContextRequestId(store.background.getTaskRequestId(archSub2.id)), false, "arch already participated in wave 1");
  assert.equal(isFreshContextRequestId(store.background.getTaskRequestId(qaSub2.id)), true, "qa is a newcomer in wave 2");

  completeTaskWithAnswer(store, archSub2, arch.id, created.task.channelId, "WAVE2_ARCH_EDGE：并发写入用乐观锁拦截。");
  engine.orchestrator.onTaskRunFinished(archSub2.id, "completed", "WAVE2_ARCH_EDGE：并发写入用乐观锁拦截。");
  completeTaskWithAnswer(store, qaSub2, qa.id, created.task.channelId, "WAVE2_QA_EDGE：补齐跨任务回滚冲突用例。");
  engine.orchestrator.onTaskRunFinished(qaSub2.id, "completed", "WAVE2_QA_EDGE：补齐跨任务回滚冲突用例。");

  const wave2State = engine.orchestrator.getMatterRelayWaveState(created.task.id);
  assert.notEqual(wave2State.waveId, wave1State.waveId);
  assert.equal(store.background.task(created.task.id).matterPhase, "finalizing");

  const wave2Synth = store.listFollowupsForMatter(created.task.id, false).at(-1);
  assert.ok(wave2Synth);
  assert.equal(wave2Synth.assigneeAgentId, pm.id);
  assert.equal(store.background.getTaskRequestId(wave2Synth.id), `finalize:${created.task.id}:${wave2State.waveId}`);
  assert.match(wave2Synth.text, /回滚冲突的边界用例/);
  assert.match(wave2Synth.text, /WAVE2_ARCH_EDGE/);
  assert.match(wave2Synth.text, /WAVE2_QA_EDGE/);
  assert.doesNotMatch(wave2Synth.text, /WAVE1_PM_ROI/, "Wave 2 synthesis must strictly scope to Wave 2 fanout replies");

  completeTaskWithAnswer(store, wave2Synth, pm.id, created.task.channelId, "第二轮汇总：采用乐观锁 + 跨任务回滚冲突单测。");
  engine.orchestrator.onTaskRunFinished(wave2Synth.id, "completed", "第二轮汇总：采用乐观锁 + 跨任务回滚冲突单测。");
  assert.equal(store.background.task(created.task.id).matterPhase, "completed");
});
