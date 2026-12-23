import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement as h } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";

// Exercise react-markdown, the lazy mobile host and the real shared card renderer together.
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `
      export { MobileCardInteraction } from "./mobile/mobile-card-context.ts";
      export { MobileMarkdown } from "./mobile/MobilePrimitives.tsx";
      export { MobileApprovalCard } from "./mobile/MobileApprovalCard.tsx";
      export { MobileTasksTab } from "./mobile/MobileTasksTab.tsx";
      export { mobileCardSummary } from "./mobile/mobile-helpers.ts";
    `,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  plugins: [{
    name: "mobile-markdown-ssr",
    setup(ctx) {
      ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm|remend)$/ },
        ({ path }) => ({ path: import.meta.resolve(path), external: true }));
      ctx.onResolve({ filter: /agent-(diagram|chart)-renderer/ }, ({ path }) => ({ path, external: true }));
    },
  }],
});
const { MobileApprovalCard, MobileMarkdown, MobileCardInteraction, mobileCardSummary, MobileTasksTab } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

test("mobile approvals default to one send and show the actual message and attachments without a comment field", () => {
  const store = { agentsById: new Map(), bridge: { devices: [] }, workstationOnline: true };
  const approval = {
    id: "a", title: "供应商回复", actionKind: "external_send", createdAt: 100,
    summary: "已截短的摘要",
    options: [
      { id: "approve_send", label: "批准发送", tone: "primary" },
      { id: "approve_and_auto_send", label: "以后自动发送", recommended: true },
      { id: "reject", label: "取消发送", tone: "destructive" },
    ],
    detail: { endpointId: "ep", externalChatId: "chat", text: "完整正文见附件", attachments: [{ name: "报价.pdf" }, { name: "清单.csv" }] },
  };
  const html = renderToStaticMarkup(h(MobileApprovalCard, { store, approval }));
  assert.match(html, /完整正文见附件/);
  assert.match(html, /<ul[^>]*aria-label="(?:附件|Attachments)"[^>]*><li>.*报价\.pdf.*<\/li><li>.*清单\.csv.*<\/li><\/ul>/s);
  assert.doesNotMatch(html, /已截短的摘要|添加说明/);
  const choices = [...html.matchAll(/role="radio" aria-checked="(true|false)"[^>]*>(.*?)<\/button>/gs)];
  assert.equal(choices.length, 2);
  assert.equal(choices[0][1], "true");
  assert.match(choices[0][2], /批准发送/);
  assert.equal(choices[1][1], "false");
  assert.match(choices[1][2], /以后自动发送/);
  assert.match(html, /仅发送这次/);
  const standard = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: {
    ...approval, actionKind: "owner_escalation", options: [], detail: {},
  } }));
  assert.match(standard, /添加说明/);

  // Structured owner_escalation choice card shows recommendation + custom fallback radio choice
  const decisionChoice = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: {
    id: "ap-m-choice",
    title: "是否隔离预发环境？",
    actionKind: "owner_escalation",
    createdAt: 100,
    summary: "确认隔离变更范围",
    options: [
      { id: "iso", label: "仅允许隔离预发", description: "限原项目实测", tone: "primary", recommended: true },
      { id: "reject", label: "暂不采用", tone: "destructive" },
    ],
    detail: { questionKind: "judgment", recommendation: "建议先在隔离预发验证。" },
  } }));
  assert.match(decisionChoice, /推荐建议/);
  assert.match(decisionChoice, /建议先在隔离预发验证/);
  assert.match(decisionChoice, /其他 · 自行填写指示/);

  // Freeform input-only owner_escalation renders input immediately with submit/dismiss actions
  const freeformInput = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: {
    id: "ap-m-input",
    title: "补充压测账号",
    actionKind: "owner_escalation",
    createdAt: 100,
    summary: "请填写测试账号",
    options: [],
    detail: { questionKind: "input" },
  } }));
  assert.match(freeformInput, /class="m-approval-note-input"/);
  assert.match(freeformInput, /提交回复/);
  assert.match(freeformInput, /暂不处理/);
  assert.doesNotMatch(freeformInput, /role="radio"/);
});

test("mobile task rows show the project independently of plain file summaries", () => {
  const project = { id: "campaign", name: "春季活动", color: "#0f766e" };
  const store = {
    workstationOnline: true, agentsById: new Map(), pendingApprovals: [], projects: [project],
    matters: [project.id, undefined].map((projectId, i) => ({
      task: { id: String(i), title: "准备素材", projectId, status: "completed", updatedAt: 10 },
      disposition: "needs_action", matterPhase: "completed", pendingDecisionCount: 0,
      latestDeliverable: { kind: "artifact", id: "file", name: "图册.html" },
    })),
  };
  const html = renderToStaticMarkup(h(MobileTasksTab, { store }));
  // Project opens a dialog, independently of which task status is selected.
  assert.match(html, /aria-haspopup="dialog"[^>]*>.*role="tablist"/);
  assert.doesNotMatch(html.split('role="tablist"')[1].split('</div>')[0], /aria-haspopup="dialog"/);
  assert.equal(html.match(/class="task-project-label"/g)?.length, 1);
  assert.match(html, /class="m-task-owner"><span class="task-project-label"[^>]*--task-project-color:#0f766e[^>]*>春季活动<\/span>/);
  assert.equal(html.match(/<p class="m-task-summary">图册\.html<\/p>/g)?.length, 2);
});

test("task rows keep a distinct summary while avoiding a repeated request", () => {
  const store = {
    workstationOnline: true, agentsById: new Map(), pendingApprovals: [], projects: [],
    matters: ["核对报价", "整理名单"].map((title, i) => ({
      task: { id: String(i), title, text: i ? "分地区整理" : title, status: "completed", updatedAt: 1 },
      disposition: "needs_action", matterPhase: "completed", pendingDecisionCount: 0,
    })),
  };
  const html = renderToStaticMarkup(h(MobileTasksTab, { store }));
  assert.equal(html.match(/核对报价/g)?.length, 1);
  assert.match(html, /<p class="m-task-summary">分地区整理<\/p>/);
});

async function render(text, props = {}) {
  const errors = [];
  const stream = await renderToReadableStream(
    h(MobileCardInteraction.Provider, { value: { onPrefillPrompt: () => {} } },
      h(MobileMarkdown, { text, ...props })),
    { onError: error => errors.push(String(error)) },
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  assert.deepEqual(errors, []);
  return html;
}

const fence = (value, lang = "a2ui") => ["```" + lang, JSON.stringify(value), "```"].join("\n");
const list = { type: "KeyValue", layout: "list", title: "三仓 MR 远端回读状态",
  items: [{ label: "superun-fde-ios", value: "MR !1 → main", tone: "success" }, { label: "uxa-center", value: "MR !71178" }] };
const column = { type: "Column", children: [
  list,
  { type: "TextField", autoFocus: true, value: { path: "/note" }, placeholder: "复核备注" },
  { type: "Button", label: "预填追问", action: { name: "prefill_prompt", context: { prompt: "检查 {{note}}" } } },
  { type: "Button", label: "复制", action: { name: "copy_text", context: { text: "摘要" } } },
] };

test("mobile reports render both A2UI fence names, KeyValue and nested Column without taking keyboard focus", async () => {
  const html = await render(["## MR 汇总", fence(list), fence(column, "keyline-a2ui")].join("\n\n"));
  assert.equal(html.match(/class="a2ui-kv"/g)?.length, 2);
  assert.match(html, /三仓 MR 远端回读状态/);
  assert.match(html, /MR !71178/);
  assert.match(html, /placeholder="复核备注"/);
  assert.match(html, /data-action-kind="prefill"/);
  assert.doesNotMatch(html, /autoFocus|m-md-code-card|&quot;type&quot;/i);
  assert.match(mobileCardSummary(fence(list)), /MR !71178/);
  assert.doesNotMatch(mobileCardSummary(fence(list)), /a2ui|KeyValue/);
});

test("mobile checks streaming fences before automatic Markdown completion and locks earlier actions", async () => {
  const open = fence(column).split("\n").slice(0, -1).join("\n");
  for (const text of [open, open.slice(0, -12)]) {
    const partial = await render(text, { streaming: true });
    assert.match(partial, /role="status"/);
    assert.doesNotMatch(partial, /m-md-code-card|a2ui-root|Column/);
  }
  for (const props of [{ streaming: true }, { superseded: true }]) {
    const old = await render(fence(column), props);
    assert.match(old, /data-superseded="true"/);
    const buttons = old.match(/<button[^>]*>/g);
    assert.match(buttons[0], /disabled/);
    assert.doesNotMatch(buttons[1], /disabled/);
    assert.match(buttons[1], /data-action-kind="copy"/);
  }
});

test("malformed cards and ordinary code stay copyable while adjacent cards still render", async () => {
  const html = await render(["```a2ui\n{broken\n```", fence(list, "json"), fence(list)].join("\n\n"));
  assert.equal(html.match(/m-md-code-copy/g)?.length, 2);
  assert.match(html, /\{broken/);
  assert.equal(html.match(/class="a2ui-kv"/g)?.length, 1);
  assert.equal(mobileCardSummary(fence(list, "json")), fence(list, "json"));
});

test("mobile renders structured summary snippets and presents a readable tool handoff", async () => {
  const html = await render([fence({ type: "summary", title: "概况", metrics: list.items }, "keyline-card"),
    fence({ type: "Tool", toolId: "example", title: "核对工具", summary: "两项待核对" }, "a2ui-tool")].join("\n\n"));
  assert.match(html, /概况/);
  assert.match(html, /两项待核对/);
  assert.doesNotMatch(html, /m-md-code-card/);
});

test("mobile strips private suggestions in completed and streaming messages, including summaries", async () => {
  const suggestion = fence({ type: "proactive", title: "internal suggestion" }, "keyline-card");
  assert.equal(mobileCardSummary(suggestion), "");
  assert.doesNotMatch(await render(suggestion), /internal suggestion|m-md-code-card/);
  assert.doesNotMatch(await render('```keyline-card\n{"type":"proac', { streaming: true }), /proac|m-md-code-card/);
});
