import test from "node:test";
import assert from "node:assert/strict";
import { isTimedNotice, NOTICE_DURATION_MS, updateNotices } from "./notices.ts";

const saved = { owner: "security", id: 1, text: "已更新动态策略", tone: "success" };
const failed = { owner: "workspace", id: 2, text: "刷新失败", tone: "error" };
const show = (entries, notice) => updateNotices(entries, { type: "show", notice });

test("ordinary confirmations count down for three seconds, errors and warnings stay open", () => {
  assert.equal(NOTICE_DURATION_MS, 3000);
  assert.equal(isTimedNotice(saved), true);
  assert.equal(isTimedNotice({ ...saved, tone: "info" }), true);
  assert.equal(isTimedNotice(failed), false);
  assert.equal(isTimedNotice({ ...failed, tone: "warn" }), false);
});

test("an old countdown cannot dismiss a repeated operation with identical text", () => {
  const repeated = { ...saved, id: 3 };
  const entries = show(show([], saved), repeated);
  assert.deepEqual(entries, [repeated]);
  assert.equal(updateNotices(entries, { type: "dismiss", id: saved.id }), entries);
  assert.deepEqual(updateNotices(entries, { type: "dismiss", id: repeated.id }), []);
});

test("transient results share one slot and do not hide another source's error", () => {
  const imported = { owner: "plugins", id: 4, text: "已导入", tone: "info" };
  const entries = show(show(show([], failed), saved), imported);
  assert.deepEqual(entries, [failed, imported]);
  assert.deepEqual(updateNotices(entries, { type: "dismiss", id: failed.id }), [imported]);
});

test("an update notice stays visible alongside ordinary confirmations", () => {
  const update = { owner: "updates", id: 3, text: "Keyline v0.5.0 已可下载", tone: "info", persistent: true };
  assert.equal(isTimedNotice(update), false);
  assert.deepEqual(show(show([], update), saved), [update, saved]);
});

test("leaving the audit page removes its action without clearing the workspace error", () => {
  const action = { label: "查看动态策略", onClick() {} };
  const entries = show([failed], { ...saved, action });
  assert.deepEqual(updateNotices(entries, { type: "clear", owner: saved.owner }), [failed]);
  assert.equal(updateNotices(entries, { type: "clear", owner: "plugins" }), entries);
});
