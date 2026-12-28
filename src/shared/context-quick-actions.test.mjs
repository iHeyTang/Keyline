import test from "node:test";
import assert from "node:assert/strict";
import { isQuickActionVisibleInFlash, selectInlineContextActions } from "./context-quick-actions.ts";
import { detectContextResources, matchContextAgents } from "./agent-context-routing.ts";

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

test("selectInlineContextActions filters file shortcuts by acceptExtensions and supports folder shortcuts", () => {
  const playbooks = [
    {
      id: "qa:summarize_file",
      title: "总结文件",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "总结文件",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "file",
      pinned: true,
      sortOrder: 100,
      isBuiltin: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "qa:summarize_folder",
      title: "梳理目录概览",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "梳理目录",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "folder",
      pinned: true,
      sortOrder: 105,
      isBuiltin: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "qa:invoice-pdf",
      title: "提取发票金额",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "提取 PDF 发票金额",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "file",
      acceptExtensions: [".pdf"],
      pinned: true,
      sortOrder: 110,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
    {
      id: "qa:folder-audit",
      title: "盘点目录归档建议",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "给出归档方案",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "folder",
      pinned: true,
      sortOrder: 111,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
  ];

  // Selecting a .pdf file hits both generic file shortcut and .pdf-scoped shortcut.
  const pdfActions = selectInlineContextActions(["file"], "", {
    hasFiles: true,
    fileExtensions: [".pdf"],
    playbooks,
    strictBuiltins: true,
  });
  assert.deepEqual(pdfActions.map((a) => a.id), ["summarize_file", "playbook:qa:invoice-pdf", "to_task"]);

  // Selecting a .png image file does NOT trigger the .pdf-only shortcut.
  const pngActions = selectInlineContextActions(["file", "image"], "", {
    hasFiles: true,
    fileExtensions: [".png"],
    playbooks,
    strictBuiltins: true,
  });
  assert.equal(pngActions.some((a) => a.id === "playbook:qa:invoice-pdf"), false);
  assert.equal(pngActions.some((a) => a.id === "summarize_file"), true);

  // Selecting a folder detects "folder" resource and surfaces folder shortcuts cleanly.
  const detectedFolder = detectContextResources({
    selectedFolders: [{ id: "f1", name: "Keyline", path: "/Users/demo/Keyline", entryCount: 12 }],
  });
  assert.deepEqual(detectedFolder.resources, ["folder"]);
  assert.equal(detectedFolder.summary, "文件夹：Keyline");

  const folderActions = selectInlineContextActions(detectedFolder.resources, "", {
    hasFolders: true,
    playbooks,
    strictBuiltins: true,
  });
  assert.deepEqual(folderActions.map((a) => a.id), ["summarize_folder", "playbook:qa:folder-audit", "to_task"]);

  // Existing partners with legacy ["text", "image", "file", "url"] rules also match selected folders.
  const routed = matchContextAgents(
    { selectedFolders: [{ id: "f1", name: "Keyline", path: "/Users/demo/Keyline", entryCount: 12 }] },
    [{
      id: "agent:default",
      name: "幕僚长",
      description: "默认伙伴",
      archived: false,
      contextRules: { enabled: true, resources: ["text", "image", "file", "url"] },
    }],
  );
  assert.equal(routed.matches.length, 1);
  assert.equal(routed.matches[0].agent.id, "agent:default");
});

test("isQuickActionVisibleInFlash unifies showInContext and showInLauncher across Flash Dispatch surfaces", () => {
  assert.equal(isQuickActionVisibleInFlash({ showInContext: true, showInLauncher: true }), true);
  assert.equal(isQuickActionVisibleInFlash({ showInContext: false, showInLauncher: true }), false);
  assert.equal(isQuickActionVisibleInFlash({ showInContext: true, showInLauncher: false }), false);
  assert.equal(isQuickActionVisibleInFlash({}), true);

  const playbooks = [
    {
      id: "qa:translate",
      title: "译为中文",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "翻译：{{input}}",
      autoSend: true,
      openInWindow: false,
      showInLauncher: false,
      showInContext: true,
      acceptsInput: "text",
      pinned: true,
      sortOrder: 100,
      isBuiltin: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "qa:custom-hidden",
      title: "隐藏的指令",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "执行：{{input}}",
      autoSend: true,
      openInWindow: false,
      showInLauncher: false,
      showInContext: true,
      acceptsInput: "text",
      pinned: true,
      sortOrder: 110,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
  ];

  const actions = selectInlineContextActions(["text"], "hello world", {
    playbooks,
    strictBuiltins: true,
  });
  assert.equal(actions.some((a) => a.id === "translate"), false);
  assert.equal(actions.some((a) => a.id === "playbook:qa:custom-hidden"), false);
});

test("selectInlineContextActions respects matchApps/matchUrlPatterns and prioritizes matched project shortcuts", () => {
  const playbooks = [
    {
      id: "qa:feishu-minutes",
      title: "飞书纪要整理",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "整理成飞书纪要：{{input}}",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      matchApps: ["飞书"],
      pinned: true,
      sortOrder: 10,
      isBuiltin: false,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "qa:superun-bug",
      projectId: "proj:superun",
      title: "superun 归类缺陷",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "按 superun 模板归类：{{input}}",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      pinned: true,
      sortOrder: 20,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
    {
      id: "qa:global-bullet",
      title: "转成要点",
      description: "",
      kind: "agent_prompt",
      promptTemplate: "列出要点：{{input}}",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      pinned: true,
      sortOrder: 30,
      isBuiltin: false,
      createdAt: 3,
      updatedAt: 3,
    },
  ];

  // In Feishu without superun matched -> Feishu shortcut + global shortcut appear, superun does not
  const inFeishu = selectInlineContextActions(["text"], "讨论下周发布", {
    playbooks,
    strictBuiltins: true,
    appName: "Lark",
    appId: "com.electron.lark",
  });
  assert.deepEqual(
    inFeishu.map((a) => a.id),
    ["playbook:qa:feishu-minutes", "playbook:qa:global-bullet", "to_task"],
  );

  // In Cursor inside superun -> superun shortcut appears FIRST, Feishu shortcut is filtered out
  const inSuperunCursor = selectInlineContextActions(["text"], "讨论下周发布", {
    playbooks,
    strictBuiltins: true,
    activeProjectId: "proj:superun",
    appName: "Cursor",
    appId: "com.todesktop.230313mzl4w4u92",
  });
  assert.deepEqual(
    inSuperunCursor.map((a) => a.id),
    ["playbook:qa:superun-bug", "playbook:qa:global-bullet", "to_task"],
  );
});

test("selectInlineContextActions surfaces 0-token transform_copy only when relevant and marks task-mode playbooks non-replaceable", () => {
  const playbooks = [
    {
      id: "qa:json-format-copy",
      title: "格式化 JSON 并复制",
      description: "",
      kind: "transform_copy",
      transform: "json_format",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      pinned: true,
      sortOrder: 110,
      isBuiltin: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "qa:plain-text-copy",
      title: "去格式纯文本复制",
      description: "",
      kind: "transform_copy",
      transform: "strip_formatting",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      pinned: false,
      sortOrder: 120,
      isBuiltin: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "qa:create-issue",
      title: "提个 GitHub Issue",
      description: "",
      kind: "agent_prompt",
      defaultMode: "task",
      promptTemplate: "根据选中反馈创建 Issue：{{input}}",
      autoSend: true,
      openInWindow: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      pinned: true,
      sortOrder: 10,
      isBuiltin: false,
      createdAt: 2,
      updatedAt: 2,
    },
  ];

  // Plain prose: json_format and strip_formatting stay out of the way; task-mode playbook is non-replaceable
  const prose = selectInlineContextActions(["text"], "请跟进这个线上问题", {
    playbooks,
    strictBuiltins: true,
  });
  assert.equal(prose.some((a) => a.kind === "local_transform"), false);
  const issueAction = prose.find((a) => a.id === "playbook:qa:create-issue");
  assert.ok(issueAction);
  assert.equal(issueAction.replaceable, false);
  assert.equal(issueAction.playbook?.defaultMode, "task");

  // Valid JSON input: surfaces json_format as 0-token local_transform
  const jsonActions = selectInlineContextActions(["text"], '{"ok":true,"count":3}', {
    playbooks,
    strictBuiltins: true,
  });
  assert.equal(
    jsonActions.some((a) => a.id === "transform:qa:json-format-copy" && a.kind === "local_transform"),
    true,
  );

  // Messy whitespace text: surfaces strip_formatting as 0-token local_transform
  const messyActions = selectInlineContextActions(["text"], "line1   \n\n\n\nline2\u200B", {
    playbooks,
    strictBuiltins: true,
  });
  assert.equal(
    messyActions.some((a) => a.id === "transform:qa:plain-text-copy" && a.kind === "local_transform"),
    true,
  );
});
