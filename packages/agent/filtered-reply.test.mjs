import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";

const filter = "Provider finish_reason: content_filter";

test("a content-filter finish withdraws the streamed body and saved quote previews, including on reload", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "keyline-filtered-reply-"));
  let store = new AgentStore(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

  const run = store.begin({ requestId: "original" }, "用户原消息");
  store.saveAssistant(run.id, run.assistantId, "已流出的部分正文");
  assert.equal(store.messageReference(run.assistantId).text, "已流出的部分正文");
  const quote = store.begin({ requestId: "quote", replyTo: run.assistantId }, "引用之前的回答");
  store.finish(quote.id, "completed");
  store.finish(run.id, "failed", filter);

  const topic = store.begin({ requestId: "topic", topicAnchorId: run.userId }, "话题里的问题");
  store.saveAssistant(topic.id, topic.assistantId, "话题部分正文");
  store.finish(topic.id, "failed", filter);
  const task = store.createBackgroundTask({ requestId: "task", title: "后台任务", text: "后台任务" });
  const first = store.begin({ requestId: "first-attempt" }, task.text, task.id);
  store.saveAssistant(first.id, first.assistantId, "后台部分正文");
  store.finish(first.id, "failed", filter);
  assert.equal(store.backgroundDetail(task.id).task.result, undefined);
  store.retryBackgroundTask(task.id);
  const retry = store.begin({ requestId: "retry" }, task.text, task.id);
  store.saveAssistant(retry.id, retry.assistantId, "网络中断前的正文");
  store.finish(retry.id, "failed", "Provider finish_reason: network_error");

  store.close();
  store = new AgentStore(directory);
  const page = store.historyAnchor(run.assistantId);
  assert.equal(page.runs.find(({ id }) => id === run.id).filteredReplyId, run.assistantId);
  assert.equal(page.messages.find(({ id }) => id === run.assistantId).text, "");
  assert.equal(page.messages.find(({ id }) => id === run.userId).text, "用户原消息");
  assert.equal(store.messageReference(quote.userId).replyTo.excerpt, "此回答已被模型服务过滤");
  assert.equal(store.backgroundDetail(topic.topicId).discussion.messages.find(({ id }) => id === topic.assistantId).text, "");
  const { task: latest } = store.backgroundDetail(task.id);
  assert.equal(latest.previousAttempts[0].result, undefined);
  assert.equal(latest.result.text, "网络中断前的正文");
});
