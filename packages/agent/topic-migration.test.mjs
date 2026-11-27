import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentStore } from "./store.ts";

test("restore a misrouted main turn and preserve an intentionally opened discussion on upgrade", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "keyline-topic-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AgentStore(directory);
  const title = "给我最近一年的黄金价格走势图";
  const original = store.begin({ requestId: "original" }, title);
  const tracked = store.trackForegroundTask(original.id, title);
  store.finish(original.id, "completed");
  const repeat = store.begin({ requestId: "repeat" }, title);
  store.saveAssistant(repeat.id, repeat.assistantId, "第二次回答");
  store.finish(repeat.id, "completed");
  const other = store.begin({ requestId: "other" }, "审批流程");
  store.finish(other.id, "completed");
  const explicit = store.begin({ requestId: "explicit", topicAnchorId: other.userId }, "增加一个审批步骤");
  store.finish(explicit.id, "completed");
  store.close();

  const old = new DatabaseSync(join(directory, "agent.sqlite"));
  // Reproduce the old router linking only the later run to a task already finished.
  old.prepare("UPDATE runs SET topic_id=?, foreground_task_id=?, created_at=? WHERE id=?")
    .run(tracked.id, tracked.id, tracked.updatedAt + 60_000, repeat.id);
  old.exec("PRAGMA user_version = 0");
  old.close();

  const upgraded = new AgentStore(directory);
  try {
    assert.equal(upgraded.topicForRun(repeat.id), undefined);
    assert.equal(upgraded.topicForRun(explicit.id), explicit.topicId);
    const page = upgraded.snapshot();
    const restored = page.runs.find(({ id }) => id === repeat.id);
    assert.ok(restored);
    assert.equal(restored.taskId, undefined);
    assert.ok(page.runs.some(({ id, taskId }) => id === original.id && taskId === tracked.id));
    assert.ok(page.messages.some(({ id, text }) => id === repeat.assistantId && text === "第二次回答"));
    assert.ok(!page.runs.some(({ id }) => id === explicit.id));
  } finally {
    upgraded.close();
  }
});
