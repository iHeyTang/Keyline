import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pendingInlineBlockLabel } from "./agent-markdown-pending.ts";

const SRC_DIR = join(import.meta.dirname, "..");

test("pendingInlineBlockLabel returns plain non-technical copy for streaming inline blocks", () => {
  assert.equal(pendingInlineBlockLabel("a2ui", ""), "正在整理内容…");
  assert.equal(pendingInlineBlockLabel("a2ui", "{\n  \"type\": \"Card\", \"title\": \"已完成\""), "正在整理内容…");
  assert.equal(pendingInlineBlockLabel("a2ui", "{\n  \"type\": \"KeyValue\", \"layout\": \"list\""), "正在整理内容…");
  assert.equal(
    pendingInlineBlockLabel("a2ui", "{\n  \"type\": \"Column\", \"children\": [{ \"type\": \"Table\" }]"),
    "正在整理内容…",
    "Nested child types inside Column must not override the top-level block label",
  );
  assert.equal(pendingInlineBlockLabel("a2ui", "{\"type\":\"Tool\",\"toolId\":\"keyline.json-viewer\""), "正在准备工具…");
  assert.equal(pendingInlineBlockLabel("a2ui", "{\"id\":\"c1\",\"type\":\"Chart\",\"kind\":\"vega-lite\""), "正在生成图表…");
  assert.equal(pendingInlineBlockLabel("a2ui", "{\n  \"type\": \"Table\", \"columns\": ["), "正在整理表格…");

  assert.equal(pendingInlineBlockLabel("tool", ""), "正在准备工具…");
  assert.equal(pendingInlineBlockLabel("visual", ""), "正在生成图表…");

  assert.equal(pendingInlineBlockLabel("card", ""), "正在整理内容…");
  assert.equal(pendingInlineBlockLabel("card", "{\"type\":\"summary\",\"title\":\"复核结果\""), "正在整理内容…");
  assert.equal(pendingInlineBlockLabel("card", "[{\"type\":\"connector_qr\",\"qrId\":\"123\""), "正在生成二维码…");
  assert.equal(pendingInlineBlockLabel("card", "{\"type\":\"table\",\"columns\":["), "正在整理表格…");
  assert.equal(pendingInlineBlockLabel("card", "{\"type\":\"micro_tool\",\"toolId\":\"foo\""), "正在准备工具…");
});

test("inline markdown and card/tool surfaces avoid developer rendering/receipt jargon", () => {
  const checkedFiles = [
    "panels/AgentMarkdown.tsx",
    "a2ui/A2UIErrorBoundary.tsx",
    "a2ui/InlineA2UIToolWindow.tsx",
    "a2ui/ToolPanelHost.tsx",
    "a2ui/PinnedToolWindow.tsx",
    "a2ui/KeylineA2UIRenderer.tsx",
    "app/WindowErrorBoundary.tsx",
    "panels/AgentArtifactPreview.tsx",
    "panels/RichFileViewers.tsx",
  ];
  const forbiddenPhrases = [
    "正在渲染交互回执",
    "正在渲染交互卡片",
    "交互卡片渲染异常，已安全降级",
    "不兼容的数据结构",
    "正在启动 0-Token 微工具面板",
    "微工具界面渲染异常",
    "正在初始化工具",
    "界面渲染遇到异常",
    "重试渲染",
    "图表渲染失败",
    "持久化的工具小窗数据",
    "暂不支持内置渲染",
    "暂不支持渲染的复杂排版对象",
  ];

  for (const rel of checkedFiles) {
    const content = readFileSync(join(SRC_DIR, rel), "utf8");
    for (const phrase of forbiddenPhrases) {
      assert.equal(
        content.includes(phrase),
        false,
        `Found non-friendly technical phrase "${phrase}" in src/${rel}`,
      );
    }
  }
});
