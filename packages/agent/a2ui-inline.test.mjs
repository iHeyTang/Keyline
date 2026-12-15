import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  isA2UIFenceLanguage,
  isCloseMatterA2UIAction,
  isMutatingInlineA2UIAction,
  isReadOnlyInlineA2UIAction,
  isSafeA2UIHref,
  parseInlineA2UIBlock,
} from "./a2ui.ts";

test("isA2UIFenceLanguage accepts a2ui and keyline-a2ui case-insensitively", () => {
  assert.equal(isA2UIFenceLanguage("a2ui"), true);
  assert.equal(isA2UIFenceLanguage("A2UI"), true);
  assert.equal(isA2UIFenceLanguage("keyline-a2ui"), true);
  assert.equal(isA2UIFenceLanguage("json"), false);
  assert.equal(isA2UIFenceLanguage("keyline-card"), false);
});

test("parseInlineA2UIBlock compiles nested component tree with ergonomic button shortcuts", () => {
  const source = JSON.stringify({
    type: "Card",
    padding: "md",
    children: [
      {
        type: "Row",
        justify: "between",
        children: [
          { type: "Text", variant: "subtitle", text: "插件已升级到 v1.8.1，待保存 GitHub 令牌后验收" },
          { type: "Badge", text: "待补充凭据", tone: "warn" },
        ],
      },
      {
        type: "Row",
        gap: "sm",
        children: [
          { type: "Button", label: "创建 GitHub 只读令牌", variant: "primary", href: "https://github.com/settings/tokens/new" },
          { type: "Button", label: "保存令牌并验收认证刷新", prompt: "请弹出机密卡让我保存令牌" },
          { type: "Button", label: "打开下载统计卡片", variant: "secondary", href: "keyline://tool/mofli-downloads" },
          { type: "Button", label: "补充说明", variant: "ghost", prefill: "我想调整参数：" },
          { type: "Button", label: "复制命令", copy: "npm run dev" },
          { type: "Button", label: "恶意脚本", href: "javascript:alert(1)" },
        ],
      },
    ],
  });

  const surface = parseInlineA2UIBlock(source, "receipt-1");
  assert.ok(surface);
  assert.equal(surface.surfaceId, "receipt-1");
  assert.equal(surface.layout, "compact");

  const root = surface.components[surface.rootId];
  assert.equal(root?.type, "Card");
  assert.equal(root.children.length, 2);

  const headerRow = surface.components[root.children[0]];
  assert.equal(headerRow?.type, "Row");
  assert.equal(headerRow.wrap, true);
  const badge = surface.components[headerRow.children[1]];
  assert.equal(badge?.type, "Badge");
  assert.equal(badge.label, "待补充凭据");

  const actionRow = surface.components[root.children[1]];
  assert.equal(actionRow?.type, "Row");
  // javascript: button dropped because unsafe href yields no valid action
  assert.equal(actionRow.children.length, 5);

  const buttons = actionRow.children.map((id) => surface.components[id]);
  assert.equal(buttons[0]?.variant, "filled");
  assert.deepEqual(buttons[0]?.action, {
    name: "open_link",
    context: { href: "https://github.com/settings/tokens/new" },
  });
  assert.equal(buttons[1]?.variant, "glass");
  assert.deepEqual(buttons[1]?.action, {
    name: "send_prompt",
    context: { prompt: "请弹出机密卡让我保存令牌" },
  });
  assert.equal(buttons[2]?.variant, "glass");
  assert.deepEqual(buttons[2]?.action, {
    name: "open_link",
    context: { href: "keyline://tool/mofli-downloads" },
  });
  assert.equal(buttons[3]?.variant, "text");
  assert.deepEqual(buttons[3]?.action, {
    name: "prefill_prompt",
    context: { prompt: "我想调整参数：" },
  });
  assert.deepEqual(buttons[4]?.action, {
    name: "copy_text",
    context: { text: "npm run dev" },
  });
});

test("parseInlineA2UIBlock supports wrapped root+dataModel, flat components, standard messages, and array shorthand", () => {
  const wrapped = parseInlineA2UIBlock(JSON.stringify({
    root: {
      type: "Card",
      title: "部署确认",
      children: [
        { type: "Select", label: "目标环境", value: { path: "/env" }, options: [{ value: "staging", label: "预发" }, { value: "prod", label: "生产" }] },
        { type: "Button", label: "按所选部署", variant: "filled", action: { name: "send_prompt", context: { prompt: "请部署到 {{env}}" } } },
      ],
    },
    dataModel: { env: "staging" },
  }));
  assert.ok(wrapped);
  assert.equal(wrapped.dataModel.env, "staging");

  const standard = parseInlineA2UIBlock(JSON.stringify({
    messages: [
      { createSurface: { surfaceId: "s1", rootId: "c1" } },
      {
        updateComponents: {
          surfaceId: "s1",
          components: [
            { id: "c1", type: "Callout", tone: "ok", message: "全部检查通过" },
          ],
        },
      },
    ],
  }));
  assert.ok(standard);
  assert.equal(standard.surfaceId, "s1");
  assert.equal(standard.components.c1?.type, "Callout");

  const arr = parseInlineA2UIBlock(JSON.stringify([
    { type: "Callout", tone: "info", message: "已完成" },
    { type: "Timeline", items: [{ title: "步骤 1", status: "ok" }] },
  ]));
  assert.ok(arr);
  assert.equal(arr.components[arr.rootId]?.type, "Column");
  const tlId = arr.components[arr.rootId].children[1];
  assert.equal(arr.components[tlId]?.type, "Timeline");
  assert.ok(arr.components[tlId].items[0].id);

  assert.equal(parseInlineA2UIBlock("{invalid json"), null);
  assert.equal(parseInlineA2UIBlock(JSON.stringify({ type: "UnknownWidget" })), null);
  assert.equal(isSafeA2UIHref("javascript:alert(1)"), undefined);
  assert.equal(isSafeA2UIHref("file:///etc/passwd"), undefined);
  assert.equal(isSafeA2UIHref("keyline://tool/mofli"), "keyline://tool/mofli");
});

test("inline A2UI action classification separates read-only navigation from mutating actions and supports close_matter", () => {
  assert.equal(isReadOnlyInlineA2UIAction("open_link"), true);
  assert.equal(isReadOnlyInlineA2UIAction("copy_text"), true);
  assert.equal(isReadOnlyInlineA2UIAction("open_overview"), true);
  assert.equal(isMutatingInlineA2UIAction("open_link"), false);
  assert.equal(isMutatingInlineA2UIAction("send_prompt"), true);
  assert.equal(isMutatingInlineA2UIAction("prefill_prompt"), true);
  assert.equal(isMutatingInlineA2UIAction("close_matter"), true);
  assert.equal(isCloseMatterA2UIAction("close_matter"), true);
  assert.equal(isCloseMatterA2UIAction("mark_complete"), true);
  assert.equal(isCloseMatterA2UIAction("send_prompt"), false);

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Card",
    children: [
      {
        type: "Row",
        children: [
          { type: "Button", variant: "filled", closeMatter: true },
          { type: "Button", label: "结案", variant: "glass", action: "close_matter" },
        ],
      },
    ],
  }));
  assert.ok(surface);
  const rowId = surface.components[surface.rootId].children[0];
  const [btn1Id, btn2Id] = surface.components[rowId].children;
  assert.equal(surface.components[btn1Id]?.label, "确认完成");
  assert.deepEqual(surface.components[btn1Id]?.action, { name: "close_matter" });
  assert.equal(surface.components[btn2Id]?.label, "结案");
  assert.deepEqual(surface.components[btn2Id]?.action, { name: "close_matter" });
});

test("inline A2UI wiring & retired handoff guards hold across frontend and backend", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const catalogSrc = fs.readFileSync(path.join(repoRoot, "packages/agent/mcp/tool-catalog.ts"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const chatTurnSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ChatTurnRow.tsx"), "utf8");
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");
  const a2uiCss = fs.readFileSync(path.join(repoRoot, "src/a2ui/a2ui.css"), "utf8");

  assert.equal(catalogSrc.includes("matter_report_handoff"), false, "matter_report_handoff MCP tool is retired");
  assert.match(workspaceSrc, /MatterReplyInteractionProvider[\s\S]*?<ChatTurnRow/, "direct partner chat supports inline A2UI actions");
  assert.match(xraySrc, /onCloseMatter=\{/, "MatterXrayView wires optional close_matter handler to inline A2UI");
  assert.match(xraySrc, /superseded=\{hasSubsequentConversation\}/, "MatterXrayView marks historical followup replies as superseded");
  assert.match(chatTurnSrc, /superseded=\{!isLatestRun \|\| replyIdx < visibleReplies\.length - 1\}/, "ChatTurnRow marks historical direct-chat replies as superseded");
  assert.match(inlineCardSrc, /isReadOnlyInlineA2UIAction/, "InlineA2UICard preserves read-only links/copy when superseded");
  assert.match(inlineCardSrc, /isCloseMatterA2UIAction/, "InlineA2UICard supports optional close_matter action");
  assert.match(a2uiCss, /\.a2ui-root\.a2ui-inline-host \.keyline-button:not\(\[data-icon-only\]\)[\s\S]*?height:\s*28px;/, "inline A2UI buttons enforce uniform height across variants");
});
