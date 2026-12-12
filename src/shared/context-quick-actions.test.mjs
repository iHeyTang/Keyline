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

test("selectInlineContextActions reflects unified built-in renames, context visibility, deletions, and custom image/file actions", () => {
  const makeBuiltin = (key, title, overrides = {}) => ({
    id: `qa:${key}`,
    title,
    description: "",
    kind: "agent_prompt",
    promptTemplate: `Prompt for ${key}`,
    autoSend: true,
    openInWindow: false,
    showInLauncher: true,
    showInContext: true,
    acceptsInput: "text",
    pinned: true,
    sortOrder: 10,
    isBuiltin: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });

  const unifiedList = [
    makeBuiltin("translate", "地道中译", { agentId: "agent:translator" }),
    makeBuiltin("polish", "润色表达", { showInContext: false }),
    makeBuiltin("summarize", "3 句总结"),
    // draft_reply intentionally omitted (simulating user deletion)
    makeBuiltin("ocr_image", "极速识字", { acceptsInput: "image" }),
    makeBuiltin("explain_image", "看图答疑", { acceptsInput: "image" }),
    {
      id: "qa:custom-palette",
      title: "提取配色",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "分析图片中的主色调色值",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "image",
      pinned: true,
      sortOrder: 100,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
    {
      id: "qa:custom-contract",
      title: "审合同风险",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "逐条排查合同风险点",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "file",
      pinned: true,
      sortOrder: 101,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
  ];

  const prose = selectInlineContextActions(["text"], "Hello world", {
    playbooks: unifiedList,
    strictBuiltins: true,
  });
  assert.deepEqual(prose.map((a) => `${a.id}:${a.label}`), [
    "translate:地道中译",
    "summarize:3 句总结",
    "to_task:后台任务",
  ]);
  assert.equal(prose[0].playbook?.agentId, "agent:translator");

  const image = selectInlineContextActions(["image"], "", {
    hasImage: true,
    playbooks: unifiedList,
    strictBuiltins: true,
  });
  assert.deepEqual(image.map((a) => `${a.id}:${a.label}`), [
    "ocr_image:极速识字",
    "explain_image:看图答疑",
    "playbook:qa:custom-palette:提取配色",
    "to_task:后台任务",
  ]);

  const file = selectInlineContextActions(["file"], "", {
    hasFiles: true,
    playbooks: unifiedList,
    strictBuiltins: true,
  });
  assert.equal(file.some((a) => a.id === "playbook:qa:custom-contract" && a.label === "审合同风险"), true);
  assert.equal(file.some((a) => a.id === "playbook:qa:custom-palette"), false);

  // Image file selected in Finder carries both ["file", "image"]: surfaces both image and file shortcuts.
  const imageFile = selectInlineContextActions(["file", "image"], "", {
    hasFiles: true,
    playbooks: [
      ...unifiedList,
      makeBuiltin("translate_image", "翻译图文", { acceptsInput: "image" }),
      makeBuiltin("summarize_file", "总结文件", { acceptsInput: "file" }),
    ],
    strictBuiltins: true,
  });
  assert.deepEqual(imageFile.map((a) => a.id), [
    "ocr_image",
    "translate_image",
    "explain_image",
    "summarize_file",
    "playbook:qa:custom-palette",
    "playbook:qa:custom-contract",
    "to_task",
  ]);

  const emptyStrict = selectInlineContextActions(["text"], "Hello", {
    playbooks: [],
    strictBuiltins: true,
  });
  assert.deepEqual(emptyStrict.map((a) => a.id), ["to_task"]);
});
