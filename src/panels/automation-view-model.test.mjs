import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAutomationStarterScenarios,
  classifyShortcutCategory,
  countScheduleAdvancedOptions,
  countWatcherAdvancedOptions,
  deriveScheduleTitle,
  deriveWatcherTitle,
  formatShortcutAcceptsLabel,
  formatShortcutExtensionsChip,
  formatWatcherExtensionsLabel,
  formatWatcherFolderLabel,
  isDirectRunnableShortcut,
  isPresetWatcherExtensions,
  parseShortcutExtensions,
  sortUnifiedAutomationRules,
  summarizePlaybookCopy,
} from "./automation-view-model.ts";

test("buildAutomationStarterScenarios returns friendly global and project-scoped scenarios without raw shell paths", () => {
  const globalScenarios = buildAutomationStarterScenarios();
  assert.equal(globalScenarios.length, 3);
  for (const s of globalScenarios) {
    assert.ok(!s.description.includes("~/"), `description should not expose raw ~/ path: ${s.description}`);
    assert.ok(!s.prompt.includes("~/"), `prompt should use friendly folder alias: ${s.prompt}`);
  }

  const projectScenarios = buildAutomationStarterScenarios("Keyline");
  assert.equal(projectScenarios.length, 3);
  assert.match(projectScenarios[0].description, /Keyline/);
  assert.match(projectScenarios[0].prompt, /Keyline/);
});

test("formatWatcherFolderLabel and formatWatcherExtensionsLabel produce readable labels", () => {
  assert.equal(formatWatcherFolderLabel("~/Downloads"), "下载文件夹");
  assert.equal(formatWatcherFolderLabel("/Users/alice/Downloads/"), "下载文件夹");
  assert.equal(formatWatcherFolderLabel("~/Desktop"), "桌面");
  assert.equal(formatWatcherFolderLabel("/Users/alice/Documents/Invoices"), "Invoices");
  assert.equal(formatWatcherExtensionsLabel([]), "全部文件");
  assert.equal(formatWatcherExtensionsLabel([".pdf"]), "PDF");
  assert.equal(formatWatcherExtensionsLabel([".pdf", ".png"]), "PDF / PNG");
  assert.equal(formatWatcherExtensionsLabel([".pdf", ".png", ".jpg"]), "PDF / PNG 等 3 类");
});

test("sortUnifiedAutomationRules prioritizes enabled rules ahead of paused rules across schedules and watchers", () => {
  const rules = sortUnifiedAutomationRules(
    [
      { id: "s1", title: "已暂停日报", enabled: false, createdAt: 100, updatedAt: 500 },
      { id: "s2", title: "早报", enabled: true, createdAt: 100, updatedAt: 200 },
    ],
    [
      { id: "w1", title: "发票监听", enabled: true, createdAt: 100, updatedAt: 300 },
    ],
  );
  assert.deepEqual(
    rules.map((r) => r.id),
    ["watcher:w1", "schedule:s2", "schedule:s1"],
  );
});

test("summarizePlaybookCopy prefers human description and strips template variable placeholders", () => {
  assert.equal(
    summarizePlaybookCopy({
      description: "将剪贴板或选中内容提炼为 3 条结论与行动项",
      promptTemplate: "请提炼：{{input}}",
    }),
    "将剪贴板或选中内容提炼为 3 条结论与行动项",
  );
  assert.equal(
    summarizePlaybookCopy({
      description: "",
      promptTemplate: "请把以下内容翻译成自然中文：{{input}}",
    }),
    "请把以下内容翻译成自然中文：",
  );
});

test("deriveScheduleTitle and deriveWatcherTitle fill sensible defaults when optional titles are blank", () => {
  assert.equal(deriveScheduleTitle("工作日晨报", "汇总昨日进展"), "工作日晨报");
  assert.equal(deriveScheduleTitle("", "汇总昨日重要消息和代码进展。补充细节"), "汇总昨日重要消息和代码进展");
  assert.equal(deriveScheduleTitle("", "", "发票提取器"), "定时运行 发票提取器");
  assert.equal(deriveWatcherTitle("发票归档", "~/Downloads"), "发票归档");
  assert.equal(deriveWatcherTitle("", "~/Downloads"), "监听 下载文件夹");
  assert.equal(deriveWatcherTitle("", "/Users/alice/Documents/Contracts"), "监听 Contracts");
  assert.equal(deriveWatcherTitle("", ""), "");
});

test("preset extension matching and advanced option counts stay accurate", () => {
  assert.equal(isPresetWatcherExtensions(""), true);
  assert.equal(isPresetWatcherExtensions(".pdf, .docx, .md, .txt"), true);
  assert.equal(isPresetWatcherExtensions("pdf docx md txt"), true);
  assert.equal(isPresetWatcherExtensions(".json, .yaml"), false);

  assert.equal(countScheduleAdvancedOptions({}), 0);
  assert.equal(
    countScheduleAdvancedOptions({
      notifyConnectorBindingId: "b1",
      onlyNotifyOnChange: true,
      playbookId: "pb1",
    }),
    3,
  );

  assert.equal(countWatcherAdvancedOptions({ extensionsText: ".pdf, .docx, .md, .txt" }), 0);
  assert.equal(
    countWatcherAdvancedOptions({
      extensionsText: ".json",
      globPattern: "invoice-*.json",
      recursive: true,
    }),
    3,
  );
});

test("unified shortcut category classification, labels, file extensions, and direct-run checks", () => {
  assert.equal(classifyShortcutCategory({ acceptsInput: "text" }), "text");
  assert.equal(classifyShortcutCategory({ acceptsInput: "image" }), "image");
  assert.equal(classifyShortcutCategory({ acceptsInput: "file" }), "file");
  assert.equal(classifyShortcutCategory({ acceptsInput: "folder" }), "folder");
  assert.equal(classifyShortcutCategory({ acceptsInput: "any" }), "text");

  assert.equal(isDirectRunnableShortcut({ acceptsInput: "text" }), true);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "any" }), true);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "image" }), false);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "file" }), false);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "folder" }), false);

  assert.equal(formatShortcutAcceptsLabel("any"), "任意内容");
  assert.equal(formatShortcutAcceptsLabel("text"), "文本");
  assert.equal(formatShortcutAcceptsLabel("image"), "图片");
  assert.equal(formatShortcutAcceptsLabel("file"), "文件");
  assert.equal(formatShortcutAcceptsLabel("folder"), "文件夹");

  assert.deepEqual(parseShortcutExtensions(".pdf, docx  *.CSV, PDF"), [".pdf", ".docx", ".csv"]);
  assert.equal(formatShortcutExtensionsChip([".pdf", ".docx", ".doc", ".md", ".txt"]), "文档");
  assert.equal(formatShortcutExtensionsChip([".pdf", ".csv"]), "PDF / CSV");
  assert.equal(formatShortcutExtensionsChip([]), "");
});
