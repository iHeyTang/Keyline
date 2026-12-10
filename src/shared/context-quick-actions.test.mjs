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

test("selectInlineContextActions supports image, file, and user playbooks", () => {
  const imageActions = selectInlineContextActions(["image"], "", { hasImage: true });
  assert.deepEqual(imageActions.map((a) => a.id), ["ocr_image", "translate_image", "explain_image", "to_task"]);

  const fileActions = selectInlineContextActions(["file", "code"], "", { hasFiles: true });
  assert.deepEqual(fileActions.map((a) => a.id), ["summarize_file", "explain_error", "improve_code", "to_task"]);

  const playbook = {
    id: "pb-1",
    title: "改写为周报",
    description: "转成周报条目",
    kind: "agent_prompt",
    slashSlug: "weekly",
    promptTemplate: "把以下内容整理为周报：{{input}}",
    autoSend: true,
    openInWindow: false,
    showInLauncher: true,
    showInContext: true,
    acceptsInput: "any",
    pinned: true,
    sortOrder: 0,
    isBuiltin: false,
    createdAt: 1,
    updatedAt: 1,
  };

  const withPlaybook = selectInlineContextActions(["text"], "今天完成了流式接口改造", {
    playbooks: [playbook],
  });
  assert.equal(withPlaybook.some((a) => a.id === "playbook:pb-1" && a.kind === "playbook_ai"), true);
});
