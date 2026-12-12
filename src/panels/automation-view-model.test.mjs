import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAutomationStarterScenarios,
  formatWatcherExtensionsLabel,
  formatWatcherFolderLabel,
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
