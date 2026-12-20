import assert from "node:assert/strict";
import test from "node:test";
import {
  backgroundTaskMaterials,
  backgroundTaskSelection,
  buildBackgroundTaskPayload,
  formatBackgroundTaskContextBadge,
  getBackgroundTaskPlaceholder,
  partitionContextPartners,
  shouldAutoSendPartnerHandoff,
} from "./context-panel-model.ts";

test("The visible selection summary includes off-screen folders and text, and counts only attachments against the cap", () => {
  const snapshot = {
    contextId: "ctx",
    selectedFiles: Array.from({ length: 8 }, (_, i) => ({ id: "f" + i, name: "单据" + i })),
    selectedFolders: [{ id: "folder", path: "/synthetic/archive", name: "归档" }],
    selectedText: "内部备注",
  };
  const materials = backgroundTaskMaterials(snapshot);
  assert.deepEqual(backgroundTaskSelection(materials, []), { count: 10, overflow: 2, summary: "8 个附件 · 1 个文件夹 · 文字" });
  const excluded = ["file:f0", "file:f4", "folder:folder", "text"];
  assert.deepEqual(backgroundTaskSelection(materials, excluded), { count: 6, overflow: 0, summary: "6 个附件" });
  const payload = buildBackgroundTaskPayload({ snapshot, excluded, instruction: "核对" });
  assert.equal(payload.attachments.length, 6);
  assert.equal(payload.text, "核对");
  assert.deepEqual(backgroundTaskSelection(materials, materials.map(item => item.key)), { count: 0, overflow: 0, summary: "" });
});

test("partitionContextPartners honors resolvedDefaultAgentId, falls back to secretary/first, and excludes archived agents", () => {
  const agents = [
    { id: "a1", name: "幕僚长", isSecretary: true, archived: false },
    { id: "a2", name: "动效导演", isSecretary: false, archived: false },
    { id: "a3", name: "开发工程师", isSecretary: false, archived: false },
    { id: "a4", name: "已归档", isSecretary: false, archived: true },
  ];

  // Explicit default from Settings wins.
  const explicit = partitionContextPartners(agents, "a2");
  assert.equal(explicit.defaultAgent?.id, "a2");
  assert.deepEqual(explicit.otherAgents.map((a) => a.id), ["a1", "a3"]);

  // Falls back to secretary when no explicit default is provided.
  const fallbackSec = partitionContextPartners(agents, null);
  assert.equal(fallbackSec.defaultAgent?.id, "a1");
  assert.deepEqual(fallbackSec.otherAgents.map((a) => a.id), ["a2", "a3"]);

  // Falls back to first active agent if secretary is archived or absent.
  const noSec = partitionContextPartners(
    [
      { id: "a2", name: "动效导演", isSecretary: false, archived: false },
      { id: "a3", name: "开发工程师", isSecretary: false, archived: false },
    ],
    "missing-id",
  );
  assert.equal(noSec.defaultAgent?.id, "a2");
  assert.deepEqual(noSec.otherAgents.map((a) => a.id), ["a3"]);

  // Empty when no active agents exist.
  const empty = partitionContextPartners([{ id: "a4", name: "已归档", archived: true }], "a4");
  assert.equal(empty.defaultAgent, null);
  assert.deepEqual(empty.otherAgents, []);
});

test("shouldAutoSendPartnerHandoff stages in composer unless partner defines an explicit promptTemplate", () => {
  assert.equal(shouldAutoSendPartnerHandoff({ contextRules: undefined }), false);
  assert.equal(shouldAutoSendPartnerHandoff({ contextRules: { enabled: true, resources: ["file"] } }), false);
  assert.equal(shouldAutoSendPartnerHandoff({ contextRules: { enabled: true, resources: ["file"], promptTemplate: "   " } }), false);
  assert.equal(
    shouldAutoSendPartnerHandoff({ contextRules: { enabled: true, resources: ["file"], promptTemplate: "审阅这份合同：{{input}}" } }),
    true,
  );
  assert.equal(
    shouldAutoSendPartnerHandoff({ contextRules: { enabled: true, resources: ["file"], promptTemplate: "审阅这份合同：{{input}}" } }, true),
    false,
  );
});

test("buildBackgroundTaskPayload requires user instruction, skips Finder icon thumbnails, and formats folders/files/text cleanly", () => {
  // Rejects blank instructions — never blind-fires a generic prompt.
  assert.equal(
    buildBackgroundTaskPayload({
      instruction: "   \n  ",
      snapshot: {
        contextId: "ctx-1",
        selectedFiles: [{ id: "f1", name: "report.pdf" }],
      },
    }),
    null,
  );

  // Finder file selection skips redundant icon thumbnail image and uses user instruction as title + lead.
  const filePayload = buildBackgroundTaskPayload({
    instruction: "把这份报价单里的费用明细整理成 Markdown 表格并标出异常项",
    ownerAgentId: "agent:chief",
    snapshot: {
      contextId: "ctx-2",
      appId: "com.apple.finder",
      appName: "访达",
      selectedImage: { id: "img-icon", name: "icon.png" },
      selectedFiles: [{ id: "file-1", name: "quote.pdf" }],
    },
  });
  assert.ok(filePayload);
  assert.equal(filePayload.ownerAgentId, "agent:chief");
  assert.equal(filePayload.title, "把这份报价单里的费用明细整理成 Markdown 表格并标出异常项");
  assert.deepEqual(filePayload.attachments, [{ contextId: "ctx-2", id: "file-1" }]);
  assert.match(filePayload.text, /^把这份报价单里的费用明细整理成 Markdown 表格并标出异常项/);
  assert.match(filePayload.text, /来源应用：访达/);

  // Folder selection includes folder path block cleanly.
  const folderPayload = buildBackgroundTaskPayload({
    instruction: "梳理这个仓库的模块结构",
    snapshot: {
      contextId: "ctx-3",
      appId: "com.apple.finder",
      selectedFolders: [{ id: "dir-1", name: "Keyline", path: "/Users/demo/Keyline" }],
    },
  });
  assert.ok(folderPayload);
  assert.equal(folderPayload.title, "梳理这个仓库的模块结构");
  assert.match(folderPayload.text, /目标文件夹：\n\/Users\/demo\/Keyline/);
  assert.deepEqual(folderPayload.attachments, []);
});

test("background task composer badge and placeholder adapt to resource kind", () => {
  assert.equal(
    getBackgroundTaskPlaceholder({ selectedFolders: [{ id: "d1", name: "Keyline", path: "/tmp/Keyline" }] }),
    "说说希望后台怎么处理这个文件夹…",
  );
  assert.equal(
    getBackgroundTaskPlaceholder({ selectedFiles: [{ id: "f1", name: "a.pdf" }] }),
    "说说希望后台怎么处理这份文件…",
  );
  assert.equal(
    getBackgroundTaskPlaceholder({ selectedImage: { id: "i1", name: "shot.png" } }),
    "说说希望后台怎么处理这张图片…",
  );
  assert.equal(getBackgroundTaskPlaceholder({}), "说说希望后台怎么处理这段内容…");

  assert.deepEqual(
    formatBackgroundTaskContextBadge({ selectedFiles: [{ id: "f1", name: "quote.pdf" }] }),
    { kind: "file", label: "quote.pdf" },
  );
  assert.deepEqual(
    formatBackgroundTaskContextBadge({
      selectedFolders: [
        { id: "d1", name: "Keyline", path: "/tmp/Keyline" },
        { id: "d2", name: "superun", path: "/tmp/superun" },
      ],
    }),
    { kind: "folder", label: "Keyline 等 2 个文件夹" },
  );
});
