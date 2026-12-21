import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyInlineA2UIAction,
  coerceA2UIBadge,
  coerceA2UIText,
  estimateA2UITextVisualWidth,
  formatA2UIActionPreview,
  formatInlineA2UIToolEmbedSnippet,
  isA2UIFenceLanguage,
  isA2UIToolFenceLanguage,
  isCloseMatterA2UIAction,
  isMutatingInlineA2UIAction,
  isReadOnlyInlineA2UIAction,
  isSafeA2UIHref,
  isWaitMatterA2UIAction,
  normalizeA2UIKeyValueLayout,
  parseInlineA2UIBlock,
  parseInlineA2UIToolEmbed,
  resolveEffectiveKeyValueLayout,
  resolveKeyValueListPresentation,
} from "./a2ui.ts";
import { renderInlineBlocksForExternalText } from "./text-sanitize.ts";

const { renderFeishuPayloads } = providerExports("feishu");
const { renderWeChatPayloads } = providerExports("wechat");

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
  assert.equal(isMutatingInlineA2UIAction("wait_matter"), true);
  assert.equal(isWaitMatterA2UIAction("wait_matter"), true);
  assert.equal(isWaitMatterA2UIAction("shelve_matter"), true);
  assert.equal(isWaitMatterA2UIAction("snooze_matter"), true);
  assert.equal(isWaitMatterA2UIAction("close_matter"), false);

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Card",
    children: [
      {
        type: "Row",
        children: [
          { type: "Button", variant: "filled", closeMatter: true },
          { type: "Button", label: "结案", variant: "glass", action: "close_matter" },
          { type: "Button", variant: "glass", waitMatter: true },
          { type: "Button", label: "等苹果审核，先搁置", variant: "glass", waitMatter: "等苹果审核结果" },
          { type: "Button", label: "暂缓", variant: "glass", action: "shelve_matter", reason: "等对方确认" },
        ],
      },
    ],
  }));
  assert.ok(surface);
  const rowId = surface.components[surface.rootId].children[0];
  const [btn1Id, btn2Id, btn3Id, btn4Id, btn5Id] = surface.components[rowId].children;
  assert.equal(surface.components[btn1Id]?.label, "确认完成");
  assert.deepEqual(surface.components[btn1Id]?.action, { name: "close_matter" });
  assert.equal(surface.components[btn2Id]?.label, "结案");
  assert.deepEqual(surface.components[btn2Id]?.action, { name: "close_matter" });
  assert.equal(surface.components[btn3Id]?.label, "先搁置");
  assert.deepEqual(surface.components[btn3Id]?.action, { name: "wait_matter" });
  assert.equal(surface.components[btn4Id]?.label, "等苹果审核，先搁置");
  assert.deepEqual(surface.components[btn4Id]?.action, { name: "wait_matter", context: { reason: "等苹果审核结果" } });
  assert.equal(surface.components[btn5Id]?.label, "暂缓");
  assert.deepEqual(surface.components[btn5Id]?.action, { name: "shelve_matter", context: { reason: "等对方确认" } });
});

test("inline A2UI wiring & retired handoff guards hold across frontend and backend", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const catalogSrc = fs.readFileSync(path.join(repoRoot, "packages/agent/mcp/tool-catalog.ts"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const chatTurnSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ChatTurnRow.tsx"), "utf8");
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  const markdownSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentMarkdown.tsx"), "utf8");
  const a2uiCss = fs.readFileSync(path.join(repoRoot, "src/a2ui/a2ui.css"), "utf8");

  assert.equal(catalogSrc.includes("matter_report_handoff"), false, "matter_report_handoff MCP tool is retired");
  assert.match(workspaceSrc, /MatterReplyInteractionProvider[\s\S]*?<ChatTurnRow/, "direct partner chat supports inline A2UI actions");
  assert.match(xraySrc, /onCloseMatter=\{/, "MatterXrayView wires optional close_matter handler to inline A2UI");
  assert.match(xraySrc, /onWaitMatter=\{/, "MatterXrayView wires optional wait_matter handler to inline A2UI");
  assert.match(xraySrc, /matterWaiting=\{interactionState === "waiting"\}/, "MatterXrayView passes matterWaiting state to inline A2UI");
  assert.match(xraySrc, /superseded=\{hasSubsequentConversation\}/, "MatterXrayView marks historical followup replies as superseded");
  assert.match(chatTurnSrc, /superseded=\{!isLatestRun \|\| replyIdx < visibleReplies\.length - 1\}/, "ChatTurnRow marks historical direct-chat replies as superseded");
  assert.match(inlineCardSrc, /isReadOnlyInlineA2UIAction/, "InlineA2UICard preserves read-only links/copy when superseded");
  assert.match(inlineCardSrc, /isCloseMatterA2UIAction/, "InlineA2UICard supports optional close_matter action");
  assert.match(inlineCardSrc, /isWaitMatterA2UIAction/, "InlineA2UICard supports optional wait_matter action");
  assert.match(rendererSrc, /case "Collapsible":/, "KeylineA2UIRenderer supports Collapsible component");
  assert.match(rendererSrc, /a2ui-card-head-row/, "KeylineA2UIRenderer renders Card header badges");
  assert.match(rendererSrc, /a2ui-kv-note/, "KeylineA2UIRenderer renders KeyValue metric notes");
  assert.match(markdownSrc, /splitMarkdownDisclosures/, "AgentMarkdown safely renders <details><summary> blocks");
  assert.match(a2uiCss, /\.a2ui-root\.a2ui-inline-host \.keyline-button:not\(\[data-icon-only\]\)[\s\S]*?height:\s*28px;/, "inline A2UI buttons enforce uniform height across variants");
  assert.match(a2uiCss, /\.a2ui-collapsible-trigger/, "a2ui.css styles Collapsible disclosure controls");
});

test("parseInlineA2UIBlock supports Collapsible, Card badge + actions shorthand, and KeyValue semantic tones", () => {
  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Column",
    gap: "sm",
    children: [
      {
        type: "KeyValue",
        layout: "grid",
        items: [
          { label: "uxarts-glow", value: "11,948 全过", tone: "success", detail: "788 文件" },
          { label: "superun-ios", value: "48/48", status: "ok", note: "8 套件" },
        ],
      },
      {
        type: "Details",
        summary: "展开查看验收步骤",
        badge: "2 步",
        badgeTone: "info",
        markdown: "1. 切预发版\n2. 测英文支付",
      },
      {
        type: "Card",
        title: "双仓验证全部通过，可装真机验收",
        badge: "验证通过",
        badgeTone: "success",
        actions: [
          { label: "装到手机上看效果", variant: "primary", prompt: "帮我装到手机上" },
          { label: "有需要微调", variant: "secondary", prefill: "需要调整：" },
        ],
      },
    ],
  }), "scannable-1");

  assert.ok(surface);
  const root = surface.components[surface.rootId];
  assert.equal(root?.type, "Column");
  assert.equal(root.children.length, 3);

  const kv = surface.components[root.children[0]];
  assert.equal(kv?.type, "KeyValue");
  assert.equal(kv.items[0]?.tone, "ok");
  assert.equal(kv.items[0]?.note, "788 文件");
  assert.equal(kv.items[1]?.tone, "ok");
  assert.equal(kv.items[1]?.note, "8 套件");

  const collapsible = surface.components[root.children[1]];
  assert.equal(collapsible?.type, "Collapsible");
  assert.equal(collapsible.title, "展开查看验收步骤");
  assert.equal(collapsible.badge, "2 步");
  assert.equal(collapsible.badgeTone, "accent");
  assert.equal(collapsible.content, "1. 切预发版\n2. 测英文支付");

  const card = surface.components[root.children[2]];
  assert.equal(card?.type, "Card");
  assert.equal(card.badge, "验证通过");
  assert.equal(card.badgeTone, "ok");
  assert.equal(card.children.length, 1);
  const actionRow = surface.components[card.children[0]];
  assert.equal(actionRow?.type, "Row");
  assert.equal(actionRow.children.length, 2);
  const primaryBtn = surface.components[actionRow.children[0]];
  const secondaryBtn = surface.components[actionRow.children[1]];
  assert.equal(primaryBtn?.variant, "filled");
  assert.deepEqual(primaryBtn?.action, { name: "send_prompt", context: { prompt: "帮我装到手机上" } });
  assert.equal(secondaryBtn?.variant, "glass");
  assert.deepEqual(secondaryBtn?.action, { name: "prefill_prompt", context: { prompt: "需要调整：" } });
});

test("external outbound renderers degrade inline a2ui and <details> blocks to readable text without leaking JSON", () => {
  const reply = [
    "两个仓单测**全部通过**。",
    "",
    "```a2ui",
    JSON.stringify({
      type: "Column",
      children: [
        {
          type: "KeyValue",
          layout: "grid",
          items: [{ label: "单测", value: "全过", tone: "ok", note: "11,948 用例" }],
        },
        {
          type: "Card",
          title: "可进入真机验收",
          badge: "验证通过",
          badgeTone: "ok",
          actions: [
            { label: "装到手机上看效果", variant: "filled", prompt: "装手机" },
            { label: "查看 MR", variant: "glass", href: "https://gitlab.example.com/mr/2613" },
          ],
        },
      ],
    }),
    "```",
    "",
    "<details><summary>展开明细</summary>\n\n- 文件 A\n\n</details>",
  ].join("\n");

  const degraded = renderInlineBlocksForExternalText(reply);
  assert.equal(degraded.includes("```a2ui"), false);
  assert.equal(degraded.includes("<details>"), false);
  assert.match(degraded, /\*\*单测\*\*：全过（11,948 用例）/);
  assert.match(degraded, /可进入真机验收 \[验证通过\]/);
  assert.match(degraded, /\[查看 MR\]\(https:\/\/gitlab\.example\.com\/mr\/2613\)/);
  assert.match(degraded, /\*\*建议下一步\*\*：装到手机上看效果/);
  assert.match(degraded, /\*\*展开明细\*\*/);

  const feishu = renderFeishuPayloads({ text: reply, format: "markdown" });
  assert.equal(feishu[0]?.content.includes("badgeTone"), false);
  const wechat = renderWeChatPayloads({ text: reply, format: "markdown" });
  assert.equal(wechat[0]?.includes("badgeTone"), false);
  assert.ok(wechat[0]?.includes("建议下一步：装到手机上看效果"));
});

test("A2UI coercion and inline parser unwrap { label, tone } badge objects and malformed fields safely", () => {
  assert.deepEqual(coerceA2UIBadge({ label: "验证通过", tone: "ok" }), { label: "验证通过", tone: "ok" });
  assert.deepEqual(coerceA2UIBadge({ text: "待确认", status: "warning" }), { label: "待确认", tone: "warn" });
  assert.deepEqual(coerceA2UIBadge({ label: "已阻塞", tone: "warn" }, "danger"), { label: "已阻塞", tone: "danger" });
  assert.deepEqual(coerceA2UIBadge({ unknownKey: 123 }), {});
  assert.equal(coerceA2UIText({ label: "标题文本", tone: "accent" }), "标题文本");
  assert.equal(coerceA2UIText(["项 A", { label: "项 B", tone: "ok" }]), "项 A · 项 B");
  assert.equal(coerceA2UIText({ unrelated: true }), undefined);

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Column",
    children: [
      {
        type: "Card",
        title: { label: "构建与单测完成", tone: "ok" },
        subtitle: { text: "全部通过", tone: "neutral" },
        badge: { label: "验证通过", tone: "success" },
        actions: [
          { label: { label: "装到手机", tone: "primary" }, variant: "filled", prompt: "装到手机" },
        ],
      },
      {
        type: "Collapsible",
        title: { label: "展开查看验收步骤" },
        badge: { label: "2 步", tone: "info" },
        content: { text: "1. 打开应用\n2. 验证效果" },
      },
      {
        type: "List",
        items: [
          {
            title: { label: "Keyline 本体" },
            subtitle: { text: "dev 分支" },
            badge: { label: "已合入", tone: "ok" },
          },
        ],
      },
      {
        type: "KeyValue",
        layout: "grid",
        items: [
          { label: "状态", value: { label: "全部通过", tone: "success" }, note: { text: "0 失败" } },
        ],
      },
      {
        type: "Badge",
        label: { label: "高风险", tone: "destructive" },
      },
    ],
  }), "hardened-1");

  assert.ok(surface);
  const root = surface.components[surface.rootId];
  assert.equal(root?.type, "Column");
  assert.equal(root.children.length, 5);

  const card = surface.components[root.children[0]];
  assert.equal(card?.type, "Card");
  assert.equal(card.title, "构建与单测完成");
  assert.equal(card.subtitle, "全部通过");
  assert.equal(card.badge, "验证通过");
  assert.equal(card.badgeTone, "ok");

  const actionRow = surface.components[card.children[0]];
  const btn = surface.components[actionRow.children[0]];
  assert.equal(btn?.label, "装到手机");

  const collapsible = surface.components[root.children[1]];
  assert.equal(collapsible?.type, "Collapsible");
  assert.equal(collapsible.title, "展开查看验收步骤");
  assert.equal(collapsible.badge, "2 步");
  assert.equal(collapsible.badgeTone, "accent");
  assert.equal(collapsible.content, "1. 打开应用\n2. 验证效果");

  const list = surface.components[root.children[2]];
  assert.equal(list?.type, "List");
  assert.equal(list.items[0]?.title, "Keyline 本体");
  assert.equal(list.items[0]?.subtitle, "dev 分支");
  assert.equal(list.items[0]?.badge, "已合入");
  assert.equal(list.items[0]?.badgeTone, "ok");

  const kv = surface.components[root.children[3]];
  assert.equal(kv?.type, "KeyValue");
  assert.equal(kv.items[0]?.value, "全部通过");
  assert.equal(kv.items[0]?.tone, "ok");
  assert.equal(kv.items[0]?.note, "0 失败");

  const badgeComp = surface.components[root.children[4]];
  assert.equal(badgeComp?.type, "Badge");
  assert.equal(badgeComp.label, "高风险");
  assert.equal(badgeComp.tone, "danger");

  // Standard messages with path-bound { label, tone } badge degrade cleanly without [object Object]
  const pathBoundReply = [
    "结论如下：",
    "```a2ui",
    JSON.stringify({
      root: {
        type: "Card",
        title: "状态汇总",
        badge: { path: "/statusBadge" },
      },
      dataModel: {
        statusBadge: { label: "已同步", tone: "ok" },
      },
    }),
    "```",
  ].join("\n");
  const degraded = renderInlineBlocksForExternalText(pathBoundReply);
  assert.equal(degraded.includes("[object Object]"), false);
  assert.match(degraded, /状态汇总 \[已同步\]/);

  // Guard renderer & error boundary isolation wiring across all A2UI host surfaces
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  const toolHostSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/ToolPanelHost.tsx"), "utf8");
  const schemaFormSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ToolSchemaForm.tsx"), "utf8");
  const markdownSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentMarkdown.tsx"), "utf8");

  assert.match(inlineCardSrc, /A2UIErrorBoundary/, "InlineA2UICard isolates render errors locally");
  assert.match(toolHostSrc, /A2UIErrorBoundary/, "ToolPanelHost isolates micro-tool A2UI render errors");
  assert.match(schemaFormSrc, /A2UIErrorBoundary/, "ToolSchemaForm isolates A2UI preview render errors");
  assert.match(markdownSrc, /A2UIErrorBoundary/, "AgentMarkdown isolates inline cards and visuals");
  assert.match(rendererSrc, /resolveA2UIBadge\(/, "KeylineA2UIRenderer normalizes badge objects at render time");
  assert.match(rendererSrc, /resolveA2UIText\(/, "KeylineA2UIRenderer coerces text fields safely at render time");
});

test("inline A2UI prefill preserves multiline line breaks and composer allows comfortable multiline expansion", () => {
  const multilinePrefill = "提审前这几项我拍板一下：\r\n1. 版本号（维持 0.2.1 / 升到 1.0.0）：\n2. 非语音 AI 入口（按现状提审 / 先补授权）：\n3. 审核账号团队名与登录方式：";
  const expectedNormalized = "提审前这几项我拍板一下：\n1. 版本号（维持 0.2.1 / 升到 1.0.0）：\n2. 非语音 AI 入口（按现状提审 / 先补授权）：\n3. 审核账号团队名与登录方式：";

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Card",
    title: "生产已上线，待确认提审边界",
    badge: "待确认",
    badgeTone: "accent",
    actions: [
      { label: "确认提审边界", variant: "filled", prefill: multilinePrefill },
      { label: "补充备注", variant: "glass", action: { name: "prefill_prompt", context: { prompt: "备注：\n1. 第一项：" } } },
    ],
  }), "multiline-prefill-1");

  assert.ok(surface);
  const card = surface.components[surface.rootId];
  assert.equal(card?.type, "Card");
  const actionRow = surface.components[card.children[0]];
  assert.equal(actionRow?.type, "Row");
  const btn1 = surface.components[actionRow.children[0]];
  const btn2 = surface.components[actionRow.children[1]];
  assert.deepEqual(btn1?.action, {
    name: "prefill_prompt",
    context: { prompt: expectedNormalized },
  });
  assert.deepEqual(btn2?.action, {
    name: "prefill_prompt",
    context: { prompt: "备注：\n1. 第一项：" },
  });

  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const skillMd = fs.readFileSync(path.join(repoRoot, "packages/agent/skills/keyline-ui-cards/SKILL.md"), "utf8");
  const agentCss = fs.readFileSync(path.join(repoRoot, "src/panels/agent.css"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");

  assert.match(skillMd, /`prefill` 按钮文案自解释 \+ 多项模板逐项换行/);
  assert.match(skillMd, /"prefill":\s*"[^"]*\\n1\./);
  assert.match(agentCss, /\.agent-composer textarea\s*\{[\s\S]*?max-height:\s*min\(220px,\s*34vh\);/);
  assert.match(agentCss, /agent-composer-prefill-pulse/);
  assert.match(workspaceSrc, /onPrefillPrompt=\{prefillChatPrompt\}/);
  assert.match(workspaceSrc, /className="pp-starter-chip"\s+onClick=\{\(\) => prefillChatPrompt\(prompt\)\}/);
  const sharedPrefill = workspaceSrc.match(/const prefillChatPrompt = [\s\S]*?\n  \};/)?.[0] ?? "";
  assert.match(sharedPrefill, /mergePrefillIntoDraft\(\s*chatDraftStore\.getSnapshot\(\)\.text,\s*prompt,/);
  assert.match(sharedPrefill, /applyPrefillFocusToComposer\(composerRef\.current,\s*merged\.cursorOffset\)/);
  assert.match(xraySrc, /handlePrefillComposerPrompt[\s\S]*?mergePrefillIntoDraft\([\s\S]*?applyPrefillFocusToComposer\(/);
});

test("inline A2UI action clarity classifies action kinds, formats hover previews, and wires semantic glyphs & tooltips", () => {
  assert.equal(classifyInlineA2UIAction("prefill_prompt"), "prefill");
  assert.equal(classifyInlineA2UIAction("prefill"), "prefill");
  assert.equal(classifyInlineA2UIAction("send_prompt"), "send");
  assert.equal(classifyInlineA2UIAction("followup"), "send");
  assert.equal(classifyInlineA2UIAction("open_link"), "link");
  assert.equal(classifyInlineA2UIAction("copy_text"), "copy");
  assert.equal(classifyInlineA2UIAction("close_matter"), "close");
  assert.equal(classifyInlineA2UIAction("wait_matter"), "wait");
  assert.equal(classifyInlineA2UIAction("shelve_matter"), "wait");
  assert.equal(classifyInlineA2UIAction("open_overview"), "overview");
  assert.equal(classifyInlineA2UIAction("custom_tool_action"), "other");

  const reviewTemplate = "苹果 1.0.0 (46) 审核结果出来了：\r\n1. 结果（已通过 / 有补充反馈）：\n2. 苹果反馈原文（如有）：";
  assert.equal(
    formatA2UIActionPreview(reviewTemplate, { maxLines: 4, maxChars: 180 }),
    "苹果 1.0.0 (46) 审核结果出来了：\n1. 结果（已通过 / 有补充反馈）：\n2. 苹果反馈原文（如有）：",
  );
  assert.equal(
    formatA2UIActionPreview("第一行\n第二行\n第三行\n第四行\n第五行", { maxLines: 3, maxChars: 180 }),
    "第一行\n第二行\n第三行\n…（共 5 行）",
  );
  assert.equal(
    formatA2UIActionPreview("a".repeat(60), { maxLines: 4, maxChars: 30 }),
    `${"a".repeat(29)}…`,
  );
  assert.equal(formatA2UIActionPreview("   \n  "), "");

  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  const a2uiCss = fs.readFileSync(path.join(repoRoot, "src/a2ui/a2ui.css"), "utf8");
  const skillMd = fs.readFileSync(path.join(repoRoot, "packages/agent/skills/keyline-ui-cards/SKILL.md"), "utf8");

  assert.match(inlineCardSrc, /填入输入框（不会立即发送）/);
  assert.match(inlineCardSrc, /点击后将直接发送给伙伴/);
  assert.match(inlineCardSrc, /已保留原草稿，并在末尾追加模板/);
  assert.equal(inlineCardSrc.includes("模板已在输入框中"), false);
  assert.equal(inlineCardSrc.includes("已填入输入框，编辑后按回车发送"), false);
  assert.match(rendererSrc, /renderActionKindGlyph/);
  assert.match(rendererSrc, /renderActionTooltipContent/);
  assert.match(rendererSrc, /a2ui-action-tooltip-anchor/);
  assert.match(a2uiCss, /\.a2ui-action-tooltip-preview/);
  assert.match(a2uiCss, /\.a2ui-action-tooltip\[data-tone="wait"\]/);
  assert.match(skillMd, /填写 \/ 补充 \/ 回复 \/ 起草/);
  assert.match(skillMd, /waitMatter/);
});

test("KeyValue list layout normalizes aliases, auto-upgrades verbose inline chat grids to full-width rows, and preserves titles externally", () => {
  assert.equal(normalizeA2UIKeyValueLayout("list"), "list");
  assert.equal(normalizeA2UIKeyValueLayout("rows"), "list");
  assert.equal(normalizeA2UIKeyValueLayout("status"), "list");
  assert.equal(normalizeA2UIKeyValueLayout("grid"), "grid");
  assert.equal(normalizeA2UIKeyValueLayout("inline"), "inline");
  assert.equal(normalizeA2UIKeyValueLayout("unknown"), undefined);

  // Micro-tools keep explicit grid untouched even with notes or 4+ entries
  const verboseItems = [
    { label: "主站 BU1 (2830690)", value: "发布完结", tone: "ok", note: "14:37:28 · 4/4 Pod 一致运行 daeafb63" },
    { label: "国际站 BU5 (2830691)", value: "发布完结", tone: "ok", note: "14:49:01 · 2/2 Pod 一致运行 daeafb63" },
  ];
  assert.equal(resolveEffectiveKeyValueLayout("grid", verboseItems, { inline: false }), "grid");
  // Inline chat upgrades grid items with notes, long labels/statuses, or >=4 entries to full-width list rows
  assert.equal(resolveEffectiveKeyValueLayout("grid", verboseItems, { inline: true }), "list");
  assert.equal(
    resolveEffectiveKeyValueLayout(
      "grid",
      [
        { label: "单测", value: "48/48" },
        { label: "失败", value: "0" },
        { label: "耗时", value: "1.2s" },
      ],
      { inline: true },
    ),
    "grid",
  );
  assert.equal(
    resolveEffectiveKeyValueLayout(
      "grid",
      [
        { label: "项 1", value: "通过" },
        { label: "项 2", value: "通过" },
        { label: "项 3", value: "通过" },
        { label: "项 4", value: "待核" },
      ],
      { inline: true },
    ),
    "list",
  );
  assert.equal(
    resolveEffectiveKeyValueLayout(
      "list",
      [{ label: "单测", value: "48/48" }],
      { inline: false },
    ),
    "list",
  );

  // Parser supports KeyValue title, subtitle, rows alias, and layout aliases
  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "KeyValue",
    layout: "rows",
    title: "生产发布状态",
    subtitle: "v3.2.7",
    rows: verboseItems,
  }), "kv-list-1");
  assert.ok(surface);
  const kv = surface.components[surface.rootId];
  assert.equal(kv?.type, "KeyValue");
  assert.equal(kv.layout, "list");
  assert.equal(kv.title, "生产发布状态");
  assert.equal(kv.subtitle, "v3.2.7");
  assert.equal(kv.items.length, 2);

  // External text degradation keeps KeyValue title/subtitle cleanly
  const degraded = renderInlineBlocksForExternalText([
    "```a2ui",
    JSON.stringify({
      type: "KeyValue",
      layout: "list",
      title: "生产发布状态",
      subtitle: "v3.2.7",
      items: verboseItems,
    }),
    "```",
  ].join("\n"));
  assert.match(degraded, /\*\*生产发布状态\*\*（v3\.2\.7）/);
  assert.match(degraded, /- \*\*主站 BU1 \(2830690\)\*\*：发布完结（14:37:28 · 4\/4 Pod 一致运行 daeafb63）/);

  // Wiring guards across renderer, inline host, CSS, and UI cards skill
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  const a2uiCss = fs.readFileSync(path.join(repoRoot, "src/a2ui/a2ui.css"), "utf8");
  const skillMd = fs.readFileSync(path.join(repoRoot, "packages/agent/skills/keyline-ui-cards/SKILL.md"), "utf8");

  assert.match(inlineCardSrc, /<KeylineA2UIRenderer[\s\S]*?\binline\b/, "InlineA2UICard marks renderer as inline");
  assert.match(rendererSrc, /resolveEffectiveKeyValueLayout\(/, "KeylineA2UIRenderer resolves effective KeyValue layout");
  assert.match(rendererSrc, /a2ui-kv-list-rows/, "KeylineA2UIRenderer renders KeyValue list rows");
  assert.match(a2uiCss, /\.a2ui-kv\[data-layout="list"\]/, "a2ui.css styles KeyValue list layout");
  assert.match(a2uiCss, /\.a2ui-kv\[data-layout="list"\] \.a2ui-kv-value\[data-pill="true"\]/, "a2ui.css styles semantic status pills in KeyValue list");
  assert.match(a2uiCss, /\.a2ui-kv\[data-layout="list"\] \.a2ui-kv-value\[data-value-style="tag"\]/, "a2ui.css styles soft wrapping tags for longer toned KeyValue values");
  assert.match(a2uiCss, /@container a2ui-kv-list \(max-width: 540px\)/, "a2ui.css adapts compact KeyValue list rows in narrow panes");
  assert.match(rendererSrc, /resolveKeyValueListPresentation\(/, "KeylineA2UIRenderer computes list density and consistent value styling");
  assert.match(rendererSrc, /a2ui-kv-row-head/, "KeylineA2UIRenderer separates wrapping header row from full-width note in stacked KeyValue lists");
  assert.match(skillMd, /layout:\s*"list"/, "keyline-ui-cards skill documents KeyValue list layout");
  assert.match(skillMd, /一事一段/, "keyline-ui-cards skill guides single-topic paragraphs and sectioned modules");
  assert.match(skillMd, /keyline_render_tool/, "keyline-ui-cards skill documents keyline_render_tool inline tool windows");
});

test("KeyValue list presentation prevents 3-column horizontal squeezing and keeps sibling value styling uniform", () => {
  assert.equal(estimateA2UITextVisualWidth("HTTP 200"), 8);
  assert.equal(estimateA2UITextVisualWidth("发布完结"), 8);
  assert.equal(estimateA2UITextVisualWidth("主站 BU1 (2830690)"), 18);

  // Concise status list stays compact single-line with crisp pills
  assert.deepEqual(
    resolveKeyValueListPresentation([
      { label: "主站 BU1 (2830690)", value: "发布完结", tone: "ok", note: "14:37:28 · 4/4 Pod 一致运行 daeafb63" },
      { label: "国际站 BU5 (2830691)", value: "发布完结", tone: "ok", note: "14:49:01 · 2/2 Pod 一致运行 daeafb63" },
    ]),
    { density: "compact", valueStyle: "pill" },
  );

  // Verbose 3-field matrix (mixed 9-char and 23-char toned values + long notes) promotes to stacked full-width notes and uniform wrapping tags
  assert.deepEqual(
    resolveKeyValueListPresentation([
      {
        label: "第 1 句（最模糊）",
        value: "我想让手机能发通知",
        tone: "accent",
        note: "验分流：Agent 应先用人话问清是「按点定时提醒」还是「别人/后台随时发消息」，不能直接拒做或一上来甩 APNs/个推/CID 术语",
      },
      {
        label: "第 2 句（离线消息场景）",
        value: "有新消息时，就算关掉 App 手机也能弹通知",
        tone: "ok",
        note: "验命中：应自动走国内 GetuiPush（不能误走海外 PushNotifications 或拿本地通知糊弄），并用问卷确认安卓/苹果/鸿蒙与是否已注册个推",
      },
      {
        label: "第 3 句（小白卡壳追问）",
        value: "我啥账号都没有，也不知道怎么配，你教我一步步弄",
        tone: "warn",
        note: "验兜底：应直接给出项目已有包名/Bundle ID，先写完代码且不往 native.json 填假值；密钥弹安全表单，公开参数由 Agent 代写",
      },
    ]),
    { density: "stacked", valueStyle: "tag" },
  );

  // Short status pill + long explanation note stacks note full-width while preserving crisp pill
  assert.deepEqual(
    resolveKeyValueListPresentation([
      {
        label: "国际站公网页面",
        value: "本机未直连",
        tone: "warn",
        note: "本机未配置海外代理导致公网 TLS 探测失败，但 BU5 容器内健康检查与新版静态资源均已核验就绪",
      },
    ]),
    { density: "stacked", valueStyle: "pill" },
  );

  // Paragraph-length or multiline toned value falls back cleanly to plain readable text without oversized tag box
  assert.deepEqual(
    resolveKeyValueListPresentation([
      {
        label: "完整原因",
        value: "当前构建产物在签名阶段由于缺少企业分发描述文件且证书已过期导致中断，请先更新证书后重新触发流水线并核对权限配置",
        tone: "danger",
      },
    ]),
    { density: "stacked", valueStyle: "plain" },
  );

  // Two-field list (no notes) uses wrapping header layout and keeps short toned pills
  assert.deepEqual(
    resolveKeyValueListPresentation([
      { label: "分支", value: "dev" },
      { label: "状态", value: "全部通过", tone: "ok" },
    ]),
    { density: "stacked", valueStyle: "pill" },
  );
});

test("inline A2UI ToolEmbed parsing, formatting, external degradation, and UI wiring", () => {
  assert.equal(isA2UIToolFenceLanguage("keyline-tool"), true);
  assert.equal(isA2UIToolFenceLanguage("a2ui-tool"), true);
  assert.equal(isA2UIToolFenceLanguage("json"), false);

  const snippet = formatInlineA2UIToolEmbedSnippet({
    toolId: "keyline.json-viewer",
    embedId: "te_abc123",
    title: "android_manifest_official",
    subtitle: "JSON · 5 字段 · 128 B",
    height: 360,
  });
  assert.match(snippet, /^```a2ui\n\{"type":"Tool","toolId":"keyline\.json-viewer","embedId":"te_abc123"/);

  const body = snippet.replace(/^```a2ui\n/, "").replace(/\n```$/, "");
  const parsed = parseInlineA2UIToolEmbed(body);
  assert.deepEqual(parsed, {
    toolId: "keyline.json-viewer",
    embedId: "te_abc123",
    title: "android_manifest_official",
    subtitle: "JSON · 5 字段 · 128 B",
    height: 360,
  });

  // Inline direct-input form (without embedId) & shorthand without explicit type
  const inlineDirect = parseInlineA2UIToolEmbed(JSON.stringify({
    type: "ToolWindow",
    toolId: "json-viewer",
    title: "Manifest",
    input: { data: { version: "1.0.0", versionCode: 41 } },
  }));
  assert.ok(inlineDirect);
  assert.equal(inlineDirect.toolId, "json-viewer");
  assert.deepEqual(inlineDirect.input, { data: { version: "1.0.0", versionCode: 41 } });

  const typeless = parseInlineA2UIToolEmbed(JSON.stringify({
    toolId: "keyline.diff",
    input: { before: "a\n", after: "b\n" },
  }));
  assert.ok(typeless);
  assert.equal(typeless.toolId, "keyline.diff");

  // Regular A2UI Card must NOT be misclassified as a tool embed
  assert.equal(parseInlineA2UIToolEmbed(JSON.stringify({ type: "Card", title: "普通卡片" })), null);

  // Nested Tool component inside an A2UI Column compiles to ToolEmbed
  const nested = parseInlineA2UIBlock(JSON.stringify({
    type: "Column",
    children: [
      { type: "Tool", toolId: "keyline.json-viewer", embedId: "te_nested", title: "Nested JSON" },
      { type: "Card", title: "继续", actions: [{ label: "确认", prompt: "ok" }] },
    ],
  }), "nested-tool");
  assert.ok(nested);
  const rootComp = nested.components[nested.rootId];
  assert.equal(rootComp?.type, "Column");
  const toolChild = nested.components[rootComp.children[0]];
  assert.equal(toolChild?.type, "ToolEmbed");
  assert.equal(toolChild.toolId, "keyline.json-viewer");
  assert.equal(toolChild.embedId, "te_nested");

  // External text degradation resolves embedId via callback and formats inline JSON cleanly
  const externalFromEmbed = renderInlineBlocksForExternalText(
    `更新配置如下：\n\n${snippet}\n\n二、收尾`,
    {
      resolveToolEmbed: (id) => (id === "te_abc123"
        ? {
            title: "android_manifest_official",
            fallbackMarkdown: "**android_manifest_official**\n```json\n{\n  \"version\": \"1.0.0\"\n}\n```",
          }
        : undefined),
    },
  );
  assert.ok(!externalFromEmbed.includes("te_abc123"));
  assert.ok(!externalFromEmbed.includes("```a2ui"));
  assert.match(externalFromEmbed, /"version": "1\.0\.0"/);
  assert.match(externalFromEmbed, /二、收尾/);

  const externalInlineDirect = renderInlineBlocksForExternalText([
    "```keyline-tool",
    JSON.stringify({
      type: "Tool",
      toolId: "keyline.json-viewer",
      title: "Payload",
      input: { data: { ok: true, count: 2 } },
    }),
    "```",
  ].join("\n"));
  assert.ok(!externalInlineDirect.includes("keyline-tool"));
  assert.match(externalInlineDirect, /\*\*Payload\*\*/);
  assert.match(externalInlineDirect, /"ok": true/);

  // UI wiring guards: AgentMarkdown renders InlineA2UIToolWindow and drops legacy code-block popout buttons
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const mdSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentMarkdown.tsx"), "utf8");
  const toolWinSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UIToolWindow.tsx"), "utf8");
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");

  assert.match(mdSrc, /parseInlineA2UIToolEmbed/, "AgentMarkdown parses inline A2UI tool embeds");
  assert.match(mdSrc, /<InlineA2UIToolWindow/, "AgentMarkdown renders InlineA2UIToolWindow");
  assert.doesNotMatch(mdSrc, /JSON 工具 ↗/, "AgentMarkdown no longer glues pop-out JSON button onto raw code fences");
  assert.doesNotMatch(mdSrc, /并排对比 ↗/, "AgentMarkdown no longer glues pop-out Diff button onto raw code fences");
  assert.match(toolWinSrc, /presentation="inline"/, "InlineA2UIToolWindow mounts ToolPanelHost in inline presentation");
  assert.match(inlineCardSrc, /renderToolEmbed=/, "InlineA2UICard supports nested ToolEmbed components");
});

test("Collapsible and CodeBlock support multi-language syntax, SQL shorthand, rich Markdown, and external fenced fallback", () => {
  const compactSql = "CREATE TABLE support_user_traffic_attribution (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键', user_id BIGINT NOT NULL DEFAULT 0, PRIMARY KEY (id)) ENGINE=InnoDB;";

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Column",
    gap: "sm",
    children: [
      {
        type: "Collapsible",
        title: "展开查看完整建表 SQL",
        badge: "23 列 · 4 索引",
        lang: "SQL",
        code: compactSql,
      },
      {
        type: "Collapsible",
        title: "展开查看嵌套 CodeBlock",
        children: [
          {
            type: "CodeBlock",
            lang: "TypeScript",
            title: "schema.ts",
            code: "export const tableName = 'support_user_traffic_attribution';",
          },
        ],
      },
    ],
  }), "rich-collapsible-1");

  assert.ok(surface);
  const root = surface.components[surface.rootId];
  assert.equal(root?.type, "Column");
  const sqlCollapsible = surface.components[root.children[0]];
  assert.equal(sqlCollapsible?.type, "Collapsible");
  assert.equal(sqlCollapsible.language, "sql");
  assert.equal(sqlCollapsible.code, compactSql);

  const nestedCollapsible = surface.components[root.children[1]];
  assert.equal(nestedCollapsible?.type, "Collapsible");
  const codeBlock = surface.components[nestedCollapsible.children[0]];
  assert.equal(codeBlock?.type, "CodeBlock");
  assert.equal(codeBlock.language, "typescript");
  assert.equal(codeBlock.title, "schema.ts");

  // External text degradation wraps both Collapsible raw SQL and CodeBlock into fenced Markdown
  const externalReply = [
    "表结构如下：",
    "```a2ui",
    JSON.stringify({
      type: "Column",
      children: [
        {
          type: "Collapsible",
          title: "展开查看完整建表 SQL",
          badge: "23 列 · 4 索引",
          content: compactSql,
        },
        {
          type: "CodeBlock",
          title: "校验脚本",
          language: "bash",
          code: "mysql -e 'SHOW CREATE TABLE support_user_traffic_attribution;'",
        },
      ],
    }),
    "```",
  ].join("\n");

  const degraded = renderInlineBlocksForExternalText(externalReply);
  assert.equal(degraded.includes("```a2ui"), false);
  assert.match(degraded, /\*\*展开查看完整建表 SQL（23 列 · 4 索引）\*\*/);
  assert.match(degraded, /```sql\nCREATE TABLE support_user_traffic_attribution \(\n  id BIGINT UNSIGNED/);
  assert.match(degraded, /\*\*校验脚本\*\*\n```bash\nmysql -e/);

  // Wiring guards across renderer, AgentMarkdown, CSS, and skills
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const rendererSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  const mdSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentMarkdown.tsx"), "utf8");
  const a2uiCss = fs.readFileSync(path.join(repoRoot, "src/a2ui/a2ui.css"), "utf8");
  const agentCss = fs.readFileSync(path.join(repoRoot, "src/panels/agent.css"), "utf8");
  const skillMd = fs.readFileSync(path.join(repoRoot, "packages/agent/skills/keyline-ui-cards/SKILL.md"), "utf8");

  assert.match(rendererSrc, /function A2UIMarkdownView\(/, "KeylineA2UIRenderer provides rich A2UIMarkdownView");
  assert.match(rendererSrc, /const A2UIMarkdownPre:/, "A2UIMarkdownView renders fenced code blocks and charts");
  assert.match(rendererSrc, /const A2UIMarkdownTable:/, "A2UIMarkdownView wraps GFM tables cleanly");
  assert.match(rendererSrc, /detectUnfencedCodeBlock\(/, "A2UICollapsibleView rescues unfenced SQL/JSON/Diff blocks");
  assert.match(rendererSrc, /renderHighlightedCode\(/, "A2UICodeBlockView highlights all supported languages");
  assert.match(rendererSrc, /formatCode\(/, "A2UICodeBlockView supports SQL/JSON formatting");
  assert.match(mdSrc, /renderHighlightedCode\(/, "AgentMarkdown highlights fenced code blocks");
  assert.match(mdSrc, /detectUnfencedCodeBlock\(/, "MarkdownDisclosure rescues unfenced SQL/JSON/Diff blocks");
  assert.match(a2uiCss, /\.a2ui-markdown-table\b/, "a2ui.css styles Markdown tables inside A2UI surfaces");
  assert.match(a2uiCss, /\.a2ui-collapsible-body \.a2ui-codeblock/, "a2ui.css elevates code blocks inside Collapsible");
  assert.match(agentCss, /\.agent-view,\s*\n\.agent-markdown\s*\{[\s\S]*?--agent-code-fill:/, "agent.css scopes code surface fill onto .agent-markdown so MatterXrayView/docs/wiki always get tinted code blocks");
  assert.match(agentCss, /\.agent-code-block\s*\{[\s\S]*?border:\s*1px solid var\(--agent-code-border\);[\s\S]*?background:\s*var\(--agent-code-fill\);/, "agent.css gives every code block a distinct surface fill and border");
  assert.match(agentCss, /\.agent-code-header\b/, "agent.css styles Markdown code block headers");
  const highlightCss = fs.readFileSync(path.join(repoRoot, "src/shared/code-highlight.css"), "utf8");
  assert.match(highlightCss, /\.kl-tok-kw\b/, "code-highlight.css defines shared syntax highlight palette");
  assert.match(skillMd, /"language":\s*"sql"/, "keyline-ui-cards skill documents SQL folding syntax");
});
