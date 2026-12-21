import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function recoveryFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-abnormal-exit-"));
  const openResources = new Set();
  const track = (resource) => {
    openResources.add(resource);
    return resource;
  };
  t.after(() => {
    const errors = [];
    // Close each engine before its store. On Windows, deleting an open
    // SQLite database can fail and prevent subsequent hooks from running.
    for (const resource of [...openResources].reverse()) {
      try {
        resource.close();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw new AggregateError(errors, "Failed to clean up the recovery fixture");
  });
  return {
    dir,
    openStore: (options) => track(new AgentStore(dir, options)),
    closeStore: (store) => {
      store.close();
      openResources.delete(store);
    },
    openEngine: (store) => track(new AgentEngine(store, async () => ({}), () => {})),
  };
}

function attachMockCliRuntime(dir, store, scriptBody) {
  const cliScript = join(dir, "mock-cli-runtime.mjs");
  writeFileSync(cliScript, scriptBody, "utf8");
  store.workspace.upsertProvider({
    id: "rt:mock-crash-cli",
    name: "Mock Crash CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: {
      argsTemplate: [cliScript],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
    available: true,
    enabled: true,
  });
  for (const agent of store.workspace.listAgents(false)) {
    store.workspace.upsertAgent({
      ...agent,
      runtimeProviderId: "rt:mock-crash-cli",
    });
  }
}

test("normal exit recovery marks running tasks interrupted without creating an abnormal-exit prompt", (t) => {
  const { openStore, closeStore } = recoveryFixture(t);
  const store1 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-1" });
  seedTestTeam(store1.workspace);

  const matter = store1.createBackgroundTask({
    requestId: "req-clean-exit-matter",
    title: "正常退出期间运行中的任务",
    text: "整理季度数据",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store1.begin({
    requestId: "run-clean-exit-matter",
    text: "整理季度数据",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "整理季度数据", matter.id);
  closeStore(store1);

  const store2 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-2" });

  const xray = store2.getMatterXray(matter.id);
  assert.equal(xray.matter.task.status, "interrupted");
  assert.equal(xray.matter.matterPhase, "interrupted");
  assert.equal(store2.getPendingAbnormalExitRecovery(), null);
});

test("abnormal exit with zero running tasks does not create an empty recovery prompt", (t) => {
  const { openStore, closeStore } = recoveryFixture(t);
  const store1 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-1" });
  seedTestTeam(store1.workspace);
  closeStore(store1);

  const store2 = openStore({
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-2",
    previousSessionId: "sess-1",
    previousSessionStartedAt: Date.now() - 60_000,
  });

  assert.equal(store2.getPendingAbnormalExitRecovery(), null);
});

test("abnormal exit captures matters, grouped parallel subtasks, followups, and direct chats and resumes all in one click", (t) => {
  const { dir, openStore, closeStore, openEngine } = recoveryFixture(t);
  const store1 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-1" });
  seedTestTeam(store1.workspace);
  attachMockCliRuntime(dir, store1, `
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "已继续完成" } }) + "\\n");
`);

  // 1. Root matter running at crash time.
  const rootMatter = store1.createBackgroundTask({
    requestId: "req-root-matter",
    title: "重构部署流水线",
    text: "重构部署流水线并验证",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store1.begin({
    requestId: "run-root-matter",
    text: "重构部署流水线并验证",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "重构部署流水线并验证", rootMatter.id);

  // 2. Completed matter with an active follow-up running at crash time.
  const followupMatter = store1.createBackgroundTask({
    requestId: "req-followup-matter",
    title: "编写发布说明",
    text: "编写 v0.5 发布说明",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  const firstRun = store1.begin({
    requestId: "run-followup-root",
    text: "编写 v0.5 发布说明",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "编写 v0.5 发布说明", followupMatter.id);
  store1.finish(firstRun.id, "completed", "初稿已完成");
  store1.updateMatterMeta(followupMatter.id, { matterPhase: "completed" });
  const followupChild = store1.createBackgroundTask({
    requestId: "boss-instruct:followup-1",
    title: "补充升级注意事项",
    text: "补充升级注意事项",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    parentTaskId: followupMatter.id,
    rootTaskId: followupMatter.id,
    taskKind: "followup",
  });
  store1.begin({
    requestId: "run-followup-child",
    text: "补充升级注意事项",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "补充升级注意事项", followupChild.id);

  // 3. Matter with TWO parallel running subtasks at crash time (must group under 1 Matter item).
  const multiSubtaskMatter = store1.createBackgroundTask({
    requestId: "req-parallel-matter",
    title: "端到端联调",
    text: "端到端联调前后端",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  const subA = store1.createBackgroundTask({
    requestId: "req-sub-a",
    title: "后端 API 联调",
    text: "后端 API 联调",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    parentTaskId: multiSubtaskMatter.id,
    rootTaskId: multiSubtaskMatter.id,
    taskKind: "subtask",
  });
  const subB = store1.createBackgroundTask({
    requestId: "req-sub-b",
    title: "前端页面联调",
    text: "前端页面联调",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    parentTaskId: multiSubtaskMatter.id,
    rootTaskId: multiSubtaskMatter.id,
    taskKind: "subtask",
  });
  store1.begin({
    requestId: "run-sub-a",
    text: "后端 API 联调",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "后端 API 联调", subA.id);
  store1.begin({
    requestId: "run-sub-b",
    text: "前端页面联调",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "前端页面联调", subB.id);

  // 4. Direct-chat foreground run running at crash time.
  const directRun = store1.begin({
    requestId: "run-direct-chat",
    text: "帮我总结本周重点事项",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "帮我总结本周重点事项");

  // Simulate abrupt crash (no graceful engine close, raw store close).
  closeStore(store1);

  // Launch 2 detects abnormal exit from previous session.
  const store2 = openStore({
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-2",
    previousSessionId: "sess-1",
    previousSessionStartedAt: Date.now() - 120_000,
  });
  const engine2 = openEngine(store2);

  const bundle = engine2.handle("channel_workspace_bundle", { channelId: DEFAULT_SECRETARY_CHANNEL_ID });
  const recovery = bundle.abnormalExitRecovery;
  assert.ok(recovery, "expected abnormalExitRecovery on workspace bundle after crash");
  assert.equal(recovery.reason, "app_crash");
  assert.equal(recovery.launchSessionId, "sess-2");
  assert.equal(recovery.previousSessionId, "sess-1");
  assert.equal(recovery.items.length, 4);

  const rootItem = recovery.items.find((i) => i.id === `matter:${rootMatter.id}`);
  assert.ok(rootItem);
  assert.equal(rootItem.title, "重构部署流水线");
  assert.equal(rootItem.detail, "主任务执行中中断");
  assert.deepEqual(rootItem.interruptedTaskIds, [rootMatter.id]);

  const followupItem = recovery.items.find((i) => i.id === `matter:${followupMatter.id}`);
  assert.ok(followupItem);
  assert.equal(followupItem.detail, "跟进执行中中断");
  assert.deepEqual(followupItem.interruptedTaskIds, [followupChild.id]);

  const parallelItem = recovery.items.find((i) => i.id === `matter:${multiSubtaskMatter.id}`);
  assert.ok(parallelItem);
  assert.equal(parallelItem.interruptedTaskIds.length, 2);
  assert.match(parallelItem.detail, /2 个步骤执行中中断/);

  const directItem = recovery.items.find((i) => i.id === `direct_chat:${directRun.id}`);
  assert.ok(directItem);
  assert.equal(directItem.kind, "direct_chat");
  assert.equal(directItem.title, "帮我总结本周重点事项");

  // One-click resume all!
  const result = engine2.handle("abnormal_exit_recovery_resume", {
    recoveryId: recovery.recoveryId,
  });
  assert.equal(result.failed.length, 0);
  assert.equal(result.resumedIds.length, 4);
  assert.equal(result.remainingRecovery, null);
  assert.equal(engine2.handle("abnormal_exit_recovery_get", {}), null);

  // Verify all background tasks were re-queued or started, and matters moved out of interrupted.
  for (const tid of [rootMatter.id, followupChild.id, subA.id, subB.id]) {
    const task = store2.background.findTask(tid);
    assert.ok(task);
    assert.ok(
      task.status === "queued" || task.status === "running" || task.status === "completed",
      `expected task ${tid} to resume, got ${task.status}`,
    );
  }
  for (const mid of [rootMatter.id, followupMatter.id, multiSubtaskMatter.id]) {
    const xray = store2.getMatterXray(mid);
    assert.notEqual(xray.matter.matterPhase, "interrupted");
    const resumeNotice = xray.timeline.find(
      (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.systemNotice === "abnormal_exit_resumed",
    );
    assert.ok(resumeNotice, `expected abnormal_exit_resumed notice for matter ${mid}`);
    assert.equal(resumeNotice.title, "已从异常中断恢复，已继续运行");
  }
  const subMatterXray = store2.getMatterXray(multiSubtaskMatter.id);
  const subResumeNotice = subMatterXray.timeline.find(
    (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.systemNotice === "abnormal_exit_resumed",
  );
  for (const sid of [subA.id, subB.id]) {
    const subEv = subMatterXray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === sid);
    assert.ok(subEv);
    assert.ok(subResumeNotice.at < subEv.at, "abnormal-exit resume notice must sort before resumed subtasks");
  }
  const followupXray = store2.getMatterXray(followupMatter.id);
  const followupResumeNotice = followupXray.timeline.find(
    (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.systemNotice === "abnormal_exit_resumed",
  );
  const followupEv = followupXray.timeline.find((ev) => ev.kind === "followup" && ev.taskId === followupChild.id);
  assert.ok(followupEv);
  assert.ok(followupResumeNotice.at <= followupEv.at, "abnormal-exit resume notice must sort before resumed followup");
});

test("live filtering prunes manually resumed tasks, dismiss clears batch, and clean relaunch clears stale records", (t) => {
  const { openStore, closeStore, openEngine } = recoveryFixture(t);
  const store1 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-1" });
  seedTestTeam(store1.workspace);

  const taskA = store1.createBackgroundTask({
    requestId: "req-filter-a",
    title: "任务 A",
    text: "执行任务 A",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  const taskB = store1.createBackgroundTask({
    requestId: "req-filter-b",
    title: "任务 B",
    text: "执行任务 B",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store1.begin({
    requestId: "run-filter-a",
    text: "执行任务 A",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "执行任务 A", taskA.id);
  store1.begin({
    requestId: "run-filter-b",
    text: "执行任务 B",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "执行任务 B", taskB.id);
  closeStore(store1);

  // Launch 2 after crash.
  const store2 = openStore({
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-2",
    previousSessionId: "sess-1",
  });
  const initial = store2.getPendingAbnormalExitRecovery();
  assert.ok(initial);
  assert.equal(initial.items.length, 2);

  // User manually retries Task A outside the modal -> live filter drops Task A immediately.
  store2.retryBackgroundTask(taskA.id);
  const filtered = store2.getPendingAbnormalExitRecovery();
  assert.ok(filtered);
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].id, `matter:${taskB.id}`);

  // Close cleanly without dismissing Task B -> next clean launch (sess-3) must NOT falsely report abnormal exit.
  closeStore(store2);
  const store3 = openStore({
    abnormalExitReason: "none",
    launchSessionId: "sess-3",
    previousSessionId: "sess-2",
  });
  assert.equal(store3.getPendingAbnormalExitRecovery(), null);
  closeStore(store3);

  // Verify worker_crash reason and explicit dismiss RPC.
  const store4 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-4" });
  const taskC = store4.createBackgroundTask({
    requestId: "req-worker-crash",
    title: "任务 C",
    text: "执行任务 C",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store4.begin({
    requestId: "run-worker-crash",
    text: "执行任务 C",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "执行任务 C", taskC.id);
  closeStore(store4);

  const store5 = openStore({
    abnormalExitReason: "worker_crash",
    launchSessionId: "sess-4",
  });
  const engine5 = openEngine(store5);

  const workerRec = engine5.handle("abnormal_exit_recovery_get", {});
  assert.ok(workerRec);
  assert.equal(workerRec.reason, "worker_crash");
  assert.equal(workerRec.items.length, 1);

  const dismissed = engine5.handle("abnormal_exit_recovery_dismiss", {
    recoveryId: workerRec.recoveryId,
  });
  assert.equal(dismissed.dismissed, true);
  assert.equal(engine5.handle("abnormal_exit_recovery_get", {}), null);
});

test("partial selection resumes chosen tasks and redacts secret-bearing direct-chat prompts", (t) => {
  const { openStore, closeStore, openEngine } = recoveryFixture(t);
  const store1 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-1" });
  seedTestTeam(store1.workspace);

  const task1 = store1.createBackgroundTask({
    requestId: "req-partial-1",
    title: "保留不恢复的任务",
    text: "任务一",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  const task2 = store1.createBackgroundTask({
    requestId: "req-partial-2",
    title: "勾选恢复的任务",
    text: "任务二",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store1.begin({
    requestId: "run-partial-1",
    text: "任务一",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "任务一", task1.id);
  store1.begin({
    requestId: "run-partial-2",
    text: "任务二",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "任务二", task2.id);
  const secretRun = store1.begin({
    requestId: "run-secret-chat",
    text: "请帮我配置密钥 sk-1234567890abcdefghijklmnop",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "请帮我配置密钥 sk-1234567890abcdefghijklmnop");
  closeStore(store1);

  const store2 = openStore({
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-2",
  });
  const engine2 = openEngine(store2);

  const rec = engine2.handle("abnormal_exit_recovery_get", {});
  assert.ok(rec);
  const secretItem = rec.items.find((i) => i.id === `direct_chat:${secretRun.id}`);
  assert.ok(secretItem);
  assert.doesNotMatch(secretItem.title, /sk-1234567890/);
  assert.equal(secretItem.originalUserText, undefined);

  // Resume only task2.
  const res = engine2.handle("abnormal_exit_recovery_resume", {
    recoveryId: rec.recoveryId,
    itemIds: [`matter:${task2.id}`],
  });
  assert.deepEqual(res.resumedIds, [`matter:${task2.id}`]);
  assert.equal(res.failed.length, 0);
  assert.equal(res.remainingRecovery, null);

  assert.equal(store2.background.findTask(task1.id).status, "interrupted");
  const t2Status = store2.background.findTask(task2.id).status;
  assert.ok(t2Status === "queued" || t2Status === "running");
});

test("retains failed items in remainingRecovery when partial batch resume fails", (t) => {
  const { openStore, closeStore, openEngine } = recoveryFixture(t);
  const store1 = openStore({ abnormalExitReason: "none", launchSessionId: "sess-1" });
  seedTestTeam(store1.workspace);

  const matter = store1.createBackgroundTask({
    requestId: "req-partial-fail-matter",
    title: "可正常恢复的任务",
    text: "继续执行任务",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store1.begin({
    requestId: "run-partial-fail-matter",
    text: "继续执行任务",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "继续执行任务", matter.id);

  // Direct chat turn whose agent has no external runtime provider -> send() will throw when resumed.
  const chatRun = store1.begin({
    requestId: "run-partial-fail-chat",
    text: "继续分析日志",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "继续分析日志");
  closeStore(store1);

  const store2 = openStore({
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-2",
  });
  const engine2 = openEngine(store2);

  const rec = engine2.handle("abnormal_exit_recovery_get", {});
  assert.ok(rec);
  assert.equal(rec.items.length, 2);

  const result = engine2.handle("abnormal_exit_recovery_resume", {
    recoveryId: rec.recoveryId,
  });
  assert.deepEqual(result.resumedIds, [`matter:${matter.id}`]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].id, `direct_chat:${chatRun.id}`);
  assert.ok(result.failed[0].error.length > 0);
  assert.ok(result.remainingRecovery);
  assert.equal(result.remainingRecovery.items.length, 1);
  assert.equal(result.remainingRecovery.items[0].id, `direct_chat:${chatRun.id}`);
});

