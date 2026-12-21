import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { mergeMatterThreadPage } from "../../src/shared/matter-thread-page.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function createStore(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-conversation-page-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  return store;
}

function addTurn(store, { text, channelId = DEFAULT_CHANNEL_ID, taskId, tool = false }) {
  const run = store.begin({
    requestId: crypto.randomUUID(),
    text,
    channelId,
    connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, text, taskId);
  if (tool) {
    store.toolStart(run.id, "read", "read_file", "读取记录", "input");
    store.toolEnd(run.id, "read", "read_file", undefined, "output");
    store.event(run.id, "thinking_finished", { ordinal: 1, detail: "检查记录" });
    store.event(run.id, "cli_log", { stream: "stdout", line: "done" });
  }
  store.saveAssistant(run.id, run.assistantId, `答复 ${text}`);
  store.finish(run.id, "completed");
  return run.id;
}

test("remote conversation snapshot pages eight runs and resolves trace only in the originating channel", (t) => {
  const store = createStore(t);
  const ids = Array.from({ length: 17 }, (_, index) =>
    addTurn(store, { text: `第 ${index + 1} 轮`, tool: true }));
  const newest = store.snapshot(undefined, DEFAULT_CHANNEL_ID, true);
  assert.deepEqual(newest.runs.map(({ id }) => id), ids.slice(-8));
  assert.equal(newest.messages.length, 16);
  assert.equal(newest.hasEarlier, true);
  assert.equal(newest.runs[0].traceCount, 2);
  assert.deepEqual(newest.runs[0].tools, []);
  assert.equal(newest.runs[0].thinking, undefined);

  const older = store.snapshot(newest.runs[0].id, DEFAULT_CHANNEL_ID, true);
  assert.deepEqual(older.runs.map(({ id }) => id), ids.slice(1, 9));
  const oldest = store.snapshot(older.runs[0].id, DEFAULT_CHANNEL_ID, true);
  assert.deepEqual(oldest.runs.map(({ id }) => id), ids.slice(0, 1));
  assert.equal(oldest.hasEarlier, false);

  const trace = store.runTrace(ids.at(-1), { channelId: DEFAULT_CHANNEL_ID });
  assert.equal(trace.tools[0].output, "output");
  assert.equal(trace.thinking[0].detail, "检查记录");
  assert.equal(trace.cliLogCount, 1);
  assert.throws(() => store.runTrace(ids.at(-1), { channelId: "other-channel" }), /找不到/);
  assert.equal(store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.at(-1).tools[0].output, "output");
});

test("matter pages pair follow-up instructions with replies and include the root on the final page", (t) => {
  const store = createStore(t);
  const original = store.background.createTask({
    requestId: "paged-matter", text: "原任务说明", title: "工作记录",
    channelId: DEFAULT_CHANNEL_ID, taskKind: "matter",
  }, 1_000);
  addTurn(store, { text: original.text, taskId: original.id });
  const followups = Array.from({ length: 16 }, (_, index) => {
    const at = 5_000 + index * 10_000;
    const followup = store.background.createTask({
      requestId: `boss-instruct:${index}`, text: `继续 ${index}`, title: `第 ${index} 轮`,
      channelId: DEFAULT_CHANNEL_ID, taskKind: "followup", rootTaskId: original.id,
      parentTaskId: original.id,
    }, at);
    store.workspace.sendMail({
      channelId: DEFAULT_CHANNEL_ID, taskId: original.id, rootTaskId: original.id,
      kind: "boss_instruction", subject: "补充指令", body: followup.text,
      ...(index === 8 ? {} : { metadata: { followupTaskId: followup.id } }),
    }, at - 10);
    const runId = addTurn(store, { text: followup.text, taskId: followup.id, tool: true });
    return { ...followup, runId };
  });
  const doc = store.workspace.upsertDocument({
    rootTaskId: original.id, docKey: "result", title: "交付物", content: "全文", authorType: "agent",
  });
  const newest = store.getMatterXray(original.id, {});
  assert.deepEqual(newest.threadPage, { rootTurnIncluded: false, nextCursor: followups[8].id });
  assert.equal(newest.matter.task.text, "");
  assert.equal(newest.matter.task.result.text, "");
  assert.equal(newest.documents[0].id, doc.id);
  assert.equal(newest.documents[0].content, "");
  assert.equal(newest.documents[0].contentDeferred, true);

  const earlier = store.getMatterXray(original.id, { before: newest.threadPage.nextCursor });
  assert.deepEqual(earlier.threadPage, { rootTurnIncluded: false, nextCursor: followups[0].id });
  for (const [page, expected] of [[newest, followups.slice(8)], [earlier, followups.slice(0, 8)]]) {
    assert.deepEqual(page.timeline.filter(({ kind }) => kind === "followup").map(({ taskId }) => taskId),
      expected.map(({ id }) => id));
    assert.deepEqual(page.timeline.filter(({ subKind }) => subKind === "boss_instruction").map(({ body }) => body),
      expected.map(({ text }) => text));
    assert.equal(Object.keys(page.runsByTask).length, 8);
    for (const { id } of expected) {
      assert.equal(page.runsByTask[id].traceCount, 2);
      assert.equal(page.runsByTask[id].cliLogCount, 1);
      assert.deepEqual(page.runsByTask[id].tools, []);
    }
  }

  const root = store.getMatterXray(original.id, { before: earlier.threadPage.nextCursor });
  assert.deepEqual(root.threadPage, { rootTurnIncluded: true });
  assert.equal(root.matter.task.text, original.text);
  assert.equal(root.matter.task.result.text, `答复 ${original.text}`);
  assert.equal(root.timeline.some(({ kind }) => kind === "followup"), false);
  assert.throws(() => store.getMatterXray(original.id, { before: "other-task" }), /分页位置/);
  assert.equal(store.runTrace(followups.at(-1).runId, { taskId: original.id }).tools[0].output, "output");
  assert.throws(() => store.runTrace(followups.at(-1).runId, { taskId: "other-task" }), /找不到/);
  assert.equal(store.getMatterXray(original.id).documents[0].content, "全文");
});

test("the first Matter page includes historical child graph metadata without hydrating their bodies or traces", (t) => {
  const store = createStore(t);
  const root = store.background.createTask({
    requestId: "overview-root", title: "Matter overview", text: "Root instruction",
    channelId: DEFAULT_CHANNEL_ID, taskKind: "matter",
  }, 1_000);
  const child = (id, at) => store.background.createTask({
    requestId: id, title: id, text: `Private body for ${id}`,
    channelId: DEFAULT_CHANNEL_ID, taskKind: "subtask", parentTaskId: root.id, rootTaskId: root.id,
  }, at);
  const olderChild = child("Historical subtask", 2_000);
  addTurn(store, { text: olderChild.text, taskId: olderChild.id, tool: true });
  for (let index = 0; index < 8; index++) {
    store.background.createTask({
      requestId: `overview-followup-${index}`, title: "Follow-up", text: "Updated instruction",
      channelId: DEFAULT_CHANNEL_ID, taskKind: "followup", parentTaskId: root.id, rootTaskId: root.id,
    }, 3_000 + index * 100);
  }
  const recentChild = child("Recent subtask", 4_000);
  addTurn(store, { text: recentChild.text, taskId: recentChild.id, tool: true });
  store.workspace.addDependency(recentChild.id, olderChild.id);

  const head = store.getMatterXray(root.id, {});
  const [historicalEntry, recentEntry] = head.subtasks;
  assert.equal(historicalEntry.id, olderChild.id);
  assert.equal(historicalEntry.title, olderChild.title);
  assert.equal(historicalEntry.status, "completed");
  assert.equal(historicalEntry.parentTaskId, root.id);
  assert.equal(historicalEntry.detailsDeferred, true);
  assert.equal(historicalEntry.text, "");
  assert.equal(historicalEntry.result, undefined);
  assert.equal(historicalEntry.previousAttempts, undefined);
  assert.equal(head.timeline.some((item) => item.taskId === olderChild.id), false);
  assert.equal(head.runsByTask[olderChild.id], undefined);
  assert.equal(recentEntry.id, recentChild.id);
  assert.equal(recentEntry.text, recentChild.text);
  assert.equal(head.runsByTask[recentChild.id].traceCount, 2);
  assert.ok(head.edges.some(({ fromTaskId, toTaskId }) => fromTaskId === olderChild.id && toTaskId === recentChild.id));

  const earlier = store.getMatterXray(root.id, { before: head.threadPage.nextCursor });
  const merged = mergeMatterThreadPage(earlier, head);
  assert.equal(merged.subtasks.find(({ id }) => id === olderChild.id).text, olderChild.text);
  assert.equal(merged.runsByTask[olderChild.id].traceCount, 2);
});
