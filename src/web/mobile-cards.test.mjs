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
const { MobileMarkdown, MobileCardInteraction, mobileCardSummary, MobileTasksTab } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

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
  assert.equal(html.match(/class="task-project-label"/g)?.length, 1);
  assert.match(html, /class="m-task-owner"><span class="task-project-label"[^>]*--task-project-color:#0f766e[^>]*>春季活动<\/span>/);
  assert.equal(html.match(/<p class="m-task-summary">图册\.html<\/p>/g)?.length, 2);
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
