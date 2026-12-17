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

test("matter_create parses @1 partner as direct owner and @2+ partners as zero-hop parallel fan-out", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "Product Org", mission: "产品协作" });
  const pm = engine.handle("agent_upsert", { orgId: org.id, name: "产品经理", description: "需求与定价" });
  const arch = engine.handle("agent_upsert", { orgId: org.id, name: "架构师", description: "技术架构" });
  const qa = engine.handle("agent_upsert", { orgId: org.id, name: "测试专家", description: "质量验收" });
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
  }

  // Verify selectRunnableTasks selects ALL 3 mentioned partners concurrently in one tick!
  const runnable = engine.orchestrator.selectRunnableTasks();
  const runnableIdsForMulti = runnable
    .filter((r) => r.task.rootTaskId === multi.task.id)
    .map((r) => r.task.assigneeAgentId);
  assert.equal(runnableIdsForMulti.length, 3);

  // Complete all 3 fanout subtasks -> matter delivers directly to user with ZERO extra synthesis followup
  for (const sub of fanoutSubs) {
    const answerText = `${sub.title}：独立视角结论`;
    completeTaskWithAnswer(store, sub, sub.assigneeAgentId, multi.task.channelId, answerText);
    engine.orchestrator.onTaskRunFinished(sub.id, "completed", answerText);
  }

  const finalFollowups = store.listFollowupsForMatter(multi.task.id, false);
  assert.equal(finalFollowups.length, 0, "fanout completion must not spawn a redundant synthesis followup");
  const finalRoot = store.background.task(multi.task.id);
  assert.equal(finalRoot.matterPhase, "completed");
  assert.equal(finalRoot.disposition, "needs_action");
});

test("matter_instruct @multiple partners fans out directly and uses continue context for prior participants vs clean for newcomers", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "Product Org", mission: "协作" });
  const pm = engine.handle("agent_upsert", { orgId: org.id, name: "产品经理", description: "产品" });
  const arch = engine.handle("agent_upsert", { orgId: org.id, name: "架构师", description: "架构" });

  // Root matter owned by pm and already completed
  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "重构版本管理",
    text: "先梳理需求",
    ownerAgentId: pm.id,
  });
  completeTaskWithAnswer(store, created.task, pm.id, created.task.channelId, "需求已梳理完成");

  // Follow-up explicitly mentions both pm (returning) and arch (newcomer)
  engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "@产品经理 @架构师 针对上面方案分别评估一下投入产出和风险",
  });

  const subs = store.listSubtasksForMatter(created.task.id, false);
  assert.equal(subs.length, 2);
  const pmSub = subs.find((s) => s.assigneeAgentId === pm.id);
  const archSub = subs.find((s) => s.assigneeAgentId === arch.id);
  assert.ok(pmSub && archSub);
  const pmReqId = store.background.getTaskRequestId(pmSub.id);
  const archReqId = store.background.getTaskRequestId(archSub.id);
  assert.equal(isFreshContextRequestId(pmReqId), false, "returning partner continues own session");
  assert.equal(isFreshContextRequestId(archReqId), true, "newcomer starts with clean context");
});
