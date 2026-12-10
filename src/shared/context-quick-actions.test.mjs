import test from "node:test";
import assert from "node:assert/strict";
import { selectInlineContextActions } from "./context-quick-actions.ts";

test("selectInlineContextActions tailors actions for code/errors vs prose vs empty", () => {
  assert.deepEqual(selectInlineContextActions(["text"], "   "), []);

  const codeActions = selectInlineContextActions(["code"], "TypeError: Cannot read properties of undefined");
  assert.deepEqual(codeActions.map((a) => a.id), ["explain_error", "improve_code", "summarize", "to_task"]);

  const proseActions = selectInlineContextActions(["text"], "请帮忙确认下周上线计划并同步团队");
  assert.deepEqual(proseActions.map((a) => a.id), ["translate", "polish", "summarize", "draft_reply", "to_task"]);

  const urlActions = selectInlineContextActions(["url"], "https://example.com/blog/release");
  assert.deepEqual(urlActions.map((a) => a.id), ["summarize", "translate", "to_task"]);
});
