import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { boundText, DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-xray-perf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("matter_xray and matter summary queries use indexed lookups instead of full table scans", (t) => {
  const store = new AgentStore(tempDir(t));
  t.after(() => store.close());
  const db = store.db;

  const planOf = (sql, params) =>
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail).join(" | ");

  const childArtPlan = planOf(
    `SELECT a.id, a.run_id, u.attachments FROM artifacts a
     JOIN runs r ON r.id = a.run_id
     JOIN messages u ON u.id = r.user_id
     WHERE a.run_id IN (SELECT run_id FROM background_tasks WHERE root_task_id = ? AND id != ? AND run_id IS NOT NULL)`,
    ["m1", "m1"],
  );
  assert.match(childArtPlan, /background_tasks_root_idx/);
  assert.doesNotMatch(childArtPlan, /\bSCAN background_tasks\b/);

  const followupsPlan = planOf(
    `SELECT id FROM background_tasks
     WHERE root_task_id = ? AND id != ?
       AND (task_kind = 'followup' OR substr(request_id, 1, 14) = 'boss-instruct:')
     ORDER BY created_at ASC, rowid ASC`,
    ["m1", "m1"],
  );
  assert.match(followupsPlan, /background_tasks_root_idx/);
  assert.doesNotMatch(followupsPlan, /\bSCAN background_tasks\b/);

  const mailPlan = planOf(
    "SELECT * FROM agent_mailbox WHERE (root_task_id = ? OR task_id = ?) ORDER BY created_at ASC LIMIT 200",
    ["m1", "m1"],
  );
  assert.match(mailPlan, /agent_mailbox_root_idx/);
  assert.match(mailPlan, /agent_mailbox_task_idx/);
  assert.doesNotMatch(mailPlan, /\bSCAN agent_mailbox\b/);

  const approvalPlan = planOf(
    "SELECT * FROM approval_requests WHERE (root_task_id = ? OR task_id = ?) ORDER BY created_at DESC LIMIT 50",
    ["m1", "m1"],
  );
  assert.match(approvalPlan, /approval_requests_root_idx/);
  assert.match(approvalPlan, /approval_requests_task_idx/);
  assert.doesNotMatch(approvalPlan, /\bSCAN approval_requests\b/);
});

test("matter_xray caches completed runs, truncates oversized tool outputs identically, tracks running lastEventAt, and counts child artifacts accurately", (t) => {
  const store = new AgentStore(tempDir(t));
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const matter = engine.handle("matter_create", {
    title: "高日志量事项性能验证",
    text: "验证大量 cli_log 与大工具输出下 matter_xray 的正确性与缓存",
    ownerAgentId: "agent:coder",
  });

  // 1. Completed subtask with 6,000 cli_log events, huge tool I/O, one input attachment and one output artifact
  const subDone = store.createBackgroundTask({
    requestId: "perf-sub-done",
    title: "已完成子任务",
    text: "执行批量扫描",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const runDone = store.begin({
    requestId: "perf-run-done",
    text: subDone.text,
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
    attachments: [{
      name: "input.txt",
      mimeType: "text/plain",
      base64: Buffer.from("input-data", "utf8").toString("base64"),
    }],
    connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, subDone.text, subDone.id);
  const outputArt = store.putArtifact(runDone.id, "result.md", "text/markdown", Buffer.from("# Done", "utf8"));

  const hugeInput = `{"payload":"${"中".repeat(1200)}"}`;
  const hugeOutput = `${"日志输出ABCD".repeat(600)}`;
  store.toolStart(runDone.id, "tool-huge", "read_file", "读取大文件", hugeInput);
  store.toolEnd(runDone.id, "tool-huge", "read_file", undefined, hugeOutput);

  store.transaction(() => {
    const insertEvent = store.db.prepare("INSERT INTO events (run_id, kind, created_at, payload) VALUES (?, 'cli_log', ?, ?)");
    const payload = JSON.stringify({ stream: "stdout", line: "tick" });
    const baseAt = Date.now() - 10_000;
    for (let i = 0; i < 6_000; i += 1) {
      insertEvent.run(runDone.id, baseAt + i, payload);
    }
  });
  store.saveAssistant(runDone.id, runDone.assistantId, "子任务已完成。");
  store.finish(runDone.id, "completed");

  // 2. Active running subtask to verify live latest-event timestamp lookup
  const subRunning = store.createBackgroundTask({
    requestId: "perf-sub-running",
    title: "进行中子任务",
    text: "持续运行中",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  const runRunning = store.begin({
    requestId: "perf-run-running",
    text: subRunning.text,
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
    connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, subRunning.text, subRunning.id);
  const liveEventAt = Date.now() + 5_000;
  store.db.prepare("INSERT INTO events (run_id, kind, created_at, payload) VALUES (?, 'cli_log', ?, ?)")
    .run(runRunning.id, liveEventAt, JSON.stringify({ stream: "stdout", line: "live" }));

  // First call warms completedMatterRunCache
  const xray1 = store.getMatterXray(matter.task.id);
  assert.equal(xray1.matter.artifactCount, 1, "only non-input child output artifact should be counted");
  assert.equal(xray1.runsByTask[subDone.id].cliLogCount, 6_000);
  assert.equal(xray1.runsByTask[subDone.id].tools[0].input, boundText(hugeInput, 1_600));
  assert.equal(xray1.runsByTask[subDone.id].tools[0].output, boundText(hugeOutput, 2_000));
  assert.equal(xray1.runsByTask[subRunning.id].updatedAt, liveEventAt);
  assert.equal(xray1.runsByTask[subRunning.id].cliLogCount, 1);

  // Subsequent calls hit completedMatterRunCache for the 6,000-event completed run and stay fast
  const t0 = Date.now();
  const xray2 = store.getMatterXray(matter.task.id);
  const elapsedMs = Date.now() - t0;
  assert.equal(xray2.runsByTask[subDone.id].cliLogCount, 6_000);
  assert.ok(elapsedMs < 250, `expected cached matter_xray under 250ms, took ${elapsedMs}ms`);

  // Appending an event to the completed run invalidates its cache entry
  store.event(runDone.id, "cli_log", { stream: "stdout", line: "post-log" });
  const xray3 = store.getMatterXray(matter.task.id);
  assert.equal(xray3.runsByTask[subDone.id].cliLogCount, 6_001);

  // listInboxItems with precomputedMatters matches uncached listInboxItems
  store.finish(runRunning.id, "completed");
  store.updateMatterMeta(matter.task.id, { matterPhase: "completed", disposition: "needs_action", bossSummary: "已交付" });
  const precomputed = store.listMatters({ limit: 80 });
  const inboxDirect = store.listInboxItems(false);
  const inboxReused = store.listInboxItems(false, undefined, precomputed);
  assert.deepEqual(inboxReused, inboxDirect);
  assert.equal(outputArt.name, "result.md");

  // The list exposes only navigation metadata for outputs of this turn.
  const rootTaskId = matter.task.id;
  const latest = () => store.getMatterXray(rootTaskId).matter.latestDeliverable;
  assert.deepEqual(precomputed.find((item) => item.task.id === rootTaskId)?.latestDeliverable, {
    kind: "artifact", id: outputArt.id, name: outputArt.name,
  });
  const at = Date.now() + 100;
  const doc = store.workspace.upsertDocument({
    rootTaskId, docKey: "draft", title: "新方案", content: "正文", authorType: "agent",
  }, at);
  store.workspace.upsertDocument({
    rootTaskId, docKey: "reference", title: "参考资料", content: "由我提供", authorType: "user",
  }, at + 1);
  assert.deepEqual(latest(), { kind: "document", id: doc.id, title: doc.title, revision: 1 });
  store.workspace.sendMail({
    channelId: matter.task.channelId, rootTaskId, taskId: rootTaskId,
    kind: "boss_instruction", subject: "继续", body: "只回答问题",
  }, at + 2);
  assert.equal(latest(), undefined, "a follow-up must not surface a previous turn's document or artifact");
});
