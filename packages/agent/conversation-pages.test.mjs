import assert from "node:assert/strict";
import test from "node:test";
import { CONTENT_FILTER_REASON, DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { mergeMatterThreadPage, mergeMatterThreadRefresh } from "../../src/shared/matter-thread-page.ts";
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

test("matter pages preserve user turns, live instructions and uploads across a busy mailbox", (t) => {
  const store = createStore(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const channelId = DEFAULT_CHANNEL_ID;
  const root = store.background.createTask({
    requestId: "busy-thread", title: "长任务", text: "最初的要求", channelId, taskKind: "matter",
  }, Date.now());
  addTurn(store, { taskId: root.id, text: root.text });
  const scope = { channelId, rootTaskId: root.id, taskId: root.id };
  const instructions = [];
  const turns = Array.from({ length: 9 }, (_, index) => {
    // The two sides of the cursor share a timestamp. Only the task IDs disambiguate them.
    if (index !== 1) t.mock.timers.tick(10_000);
    const asyncTurn = index === 4;
    const task = store.background.createTask({
      channelId, rootTaskId: root.id, parentTaskId: root.id, taskKind: "followup",
      requestId: asyncTurn ? "async-cmd:job" : `boss-instruct:${index}`,
      title: "跟进", text: `执行 ${index}`,
    }, Date.now());
    if (!asyncTurn) {
      const uploads = index === 0 || index === 8 ? store.saveInputAttachments([{
        name: `file-${index}.txt`, mimeType: "text/plain", base64: Buffer.from("内容").toString("base64"),
      }]) : [];
      instructions.push(store.workspace.sendMail({
        ...scope, kind: "boss_instruction", subject: "补充指令", body: `继续 ${index}`,
        artifactIds: uploads.map(file => file.id),
        ...(index === 2 ? {} : { metadata: { followupTaskId: task.id } }),
      }));
    }
    if (index === 3) {
      instructions.push(store.workspace.sendMail({
        ...scope, taskId: task.id, kind: "boss_instruction", subject: "即时插话", body: "顺便核对",
        metadata: { deliveryMode: "steer", steeredTaskId: task.id },
      }));
      for (let i = 0; i < 205; i++) {
        store.workspace.sendMail({ ...scope, kind: "status", subject: "进度", body: `进度 ${i}` });
      }
    }
    addTurn(store, { taskId: task.id, text: task.text });
    return task;
  });

  const head = store.getMatterXray(root.id, {});
  assert.equal(head.threadPage.nextCursor, turns[1].id);
  const loadedInstructions = page => page.timeline.filter(item => item.subKind === "boss_instruction");
  assert.deepEqual(loadedInstructions(head).map(item => item.body), instructions.slice(1).map(mail => mail.body));
  const older = store.getMatterXray(root.id, { before: head.threadPage.nextCursor });
  const merged = mergeMatterThreadPage(older, head);
  assert.equal(merged.matter.task.text, root.text);
  assert.deepEqual(loadedInstructions(merged).map(item => [item.id, item.artifactIds ?? []]),
    instructions.map(mail => [`mail:${mail.id}`, mail.artifactIds]));
  assert.deepEqual(merged.inputArtifacts.map(file => file.id), instructions.flatMap(mail => mail.artifactIds));
  assert.deepEqual(merged.timeline.filter(item => item.kind === "followup").map(item => [item.taskId, item.body]),
    turns.map(task => [task.id, `答复 ${task.text}`]));
  const generalMailbox = store.workspace.listMail({ rootTaskId: root.id, limit: 500 });
  assert.equal(generalMailbox.length, 200);
  assert.equal(generalMailbox[0].id, instructions[0].id);

  const index = store.getMatterNavigation(turns.at(-1).id);
  assert.equal(index.task.id, root.id);
  assert.equal(index.task.result.text, merged.matter.task.result.text);
  assert.equal(index.pageSize, 8);
  assert.deepEqual(index.timeline.filter(item => item.kind === "followup")
    .map(item => [item.taskId, item.metadata.createdAt]), turns.map(turn => [turn.id, turn.createdAt]));
  const pairs = page => loadedInstructions(page).map(({ id, body, metadata, artifactIds }) =>
    [id, body, metadata?.followupTaskId, metadata?.steeredTaskId, artifactIds]);
  assert.deepEqual(pairs(index), pairs(merged));
  assert.deepEqual(index.inputArtifacts, merged.inputArtifacts);
  assert.equal(index.timeline.some(item => item.subKind === "status"), false);
});

test("navigation reads bounded previews without prompts, filtered text, tool logs or uploaded files as results", (t) => {
  const store = createStore(t);
  const channelId = DEFAULT_CHANNEL_ID;
  const root = store.background.createTask({
    requestId: "preview", title: "预览", text: "原".repeat(3000), channelId, taskKind: "matter",
  }, 100);
  const start = (task, attachments) => store.begin({
    requestId: crypto.randomUUID(), channelId, text: task.text, attachments,
  }, task.text, task.id);
  const original = start(root, [{ name: "input.txt", mimeType: "text/plain", base64: "YQ==" }]);
  store.saveAssistant(original.id, original.assistantId, "答".repeat(3000) + "隐藏末尾");
  store.putArtifact(original.id, "output.txt", "text/plain", Buffer.from("内容"));
  store.toolStart(original.id, "call", "read_file", "读取", "工具入参");
  store.toolEnd(original.id, "call", "read_file", undefined, "工具输出");
  store.finish(original.id, "completed");
  const followup = store.background.createTask({
    requestId: "boss-instruct:preview", title: "回复", text: "内部执行提示", channelId,
    taskKind: "followup", rootTaskId: root.id, parentTaskId: root.id, attachments: [original.artifacts[0].id],
  }, 200);
  store.workspace.sendMail({
    channelId, rootTaskId: root.id, taskId: root.id, kind: "boss_instruction",
    subject: "继续", body: "请结合附件继续推进。",
    metadata: { followupTaskId: followup.id, emptyText: true, privateContext: "内部上下文" },
  }, 200);
  const second = start(followup);
  store.saveAssistant(second.id, second.assistantId, "已过滤的片段");
  store.finish(second.id, "failed", CONTENT_FILTER_REASON);
  const automatic = store.background.createTask({
    requestId: "async-cmd:preview", title: "唤醒", text: "内部执行提示", channelId,
    taskKind: "followup", rootTaskId: root.id, parentTaskId: root.id,
  }, Date.now() + 100);
  store.workspace.sendMail({
    channelId, rootTaskId: root.id, taskId: root.id, kind: "boss_instruction",
    subject: "命令完成续跑", body: "内部执行提示", metadata: {
      triggerKind: "async_command_completed", followupTaskId: automatic.id,
    },
  }, automatic.createdAt);
  store.getMatterXray = () => assert.fail("must not hydrate a matter to build the index");
  const index = store.getMatterNavigation(root.id);
  assert.equal(index.task.text, "原".repeat(240));
  assert.equal(index.task.result.text, "答".repeat(240));
  assert.deepEqual(index.artifacts.map(file => file.name), ["output.txt"]);
  assert.deepEqual(index.inputArtifacts.map(file => file.name), ["input.txt"]);
  assert.deepEqual(index.timeline[0].artifactIds, [original.artifacts[0].id]);
  assert.equal(index.timeline[0].metadata.emptyText, true);
  assert.equal(index.timeline[1].body, "");
  assert.equal(index.timeline[2].metadata.triggerKind, "async_command_completed");
  assert.equal(index.timeline[2].metadata.followupTaskId, automatic.id);
  assert.deepEqual(index.runsByTask, {});
  assert.doesNotMatch(JSON.stringify(index), /内部执行提示|内部上下文|已过滤的片段|工具入参|工具输出|隐藏末尾/);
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

test("paged matter RPC keeps a new prompt and expanded history across sends, refreshes and queue actions", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-local-matter-page-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};
  const channelId = DEFAULT_CHANNEL_ID;
  const { id: taskId } = store.background.createTask({
    requestId: "local-thread", title: "长对话", text: "最初要求", channelId, taskKind: "matter",
  }, 1_000);
  addTurn(store, { text: "最初要求", taskId });
  for (let index = 0; index < 210; index++) {
    store.workspace.sendMail({
      taskId, rootTaskId: taskId, channelId, kind: "status", subject: "后台进度", body: String(index),
    }, 1_100 + index);
  }
  const request = { taskId, threadPage: {} };
  const read = () => engine.handle("matter_xray", request);
  const followups = xray => xray.timeline.filter(item => item.kind === "followup");
  const prompts = xray => xray.timeline.filter(item => item.subKind === "boss_instruction").map(item => item.body);
  const send = async index => {
    const instruction = "追问 " + index;
    const sent = await engine.handle("matter_instruct", { ...request, instruction });
    assert.equal(prompts(sent).at(-1), instruction);
    const followup = followups(sent).at(-1);
    assert.equal(followup.subKind, "followup_queued");
    assert.equal(sent.timeline.find(item => item.body === instruction).metadata.followupTaskId, followup.taskId);
    return followup.taskId;
  };
  const complete = async index => {
    const id = await send(index);
    const runId = addTurn(store, { text: "追问 " + index, taskId: id, tool: true });
    store.event(runId, "run_usage", { inputTokens: 123, model: "page-model" });
    return id;
  };
  for (let index = 1; index <= 9; index++) await complete(index);
  const head = read();
  assert.equal(followups(head).length, 8);
  assert.equal(prompts(head)[0], "追问 2");
  const earlier = engine.handle("matter_xray", { taskId, threadPage: { before: head.threadPage.nextCursor } });
  const full = mergeMatterThreadPage(earlier, head);
  assert.equal(full.matter.task.text, "最初要求");
  const newest = await complete(10);
  const refreshed = mergeMatterThreadRefresh(full, read());
  assert.equal(refreshed.threadPage.rootTurnIncluded, true);
  assert.deepEqual(prompts(refreshed), Array.from({ length: 10 }, (_, i) => "追问 " + (i + 1)));
  assert.equal(followups(refreshed).at(-1).body, "答复 追问 10");
  const run = refreshed.runsByTask[newest];
  assert.equal(run.usage.inputTokens, 123);
  assert.equal(run.runtimeModel, "page-model");
  assert.equal(run.tools.length, 0);
  assert.equal(engine.handle("run_trace", { taskId, runId: run.runId }).tools.length, 1);

  const queued = await send(11);
  const navigation = engine.handle("matter_navigation", { taskId });
  assert.deepEqual(prompts(navigation), Array.from({ length: 11 }, (_, i) => "追问 " + (i + 1)));
  assert.equal(followups(navigation).at(-1).taskId, queued);
  assert.equal(followups(navigation).at(-1).metadata.status, "queued");
  for (const method of ["matter_prioritize_followup", "matter_cancel_followup"]) {
    const result = await engine.handle(method, { ...request, taskId: queued });
    assert.ok(result.threadPage.nextCursor);
    assert.equal(followups(result).length, 8);
  }
  const result = await engine.handle("matter_stop_turn", request);
  assert.ok(result.xray.threadPage.nextCursor);
  assert.equal(engine.handle("matter_xray", { taskId }).threadPage, undefined);

  // A task left in the background can advance by an entire page. Keep a
  // reachable cursor instead of joining two non-contiguous chunks of history.
  for (let index = 12; index <= 19; index++) await complete(index);
  const latest = read();
  assert.equal(mergeMatterThreadRefresh(refreshed, latest), latest);
  assert.ok(latest.threadPage.nextCursor);
});
