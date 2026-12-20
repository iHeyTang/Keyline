import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { draftPartnerLocally } from "../../packages/agent/partner-architect.ts";
import { partnerCreationReply } from "../../packages/agent/partner-creation-reply.ts";
import { KEYLINE_RUNTIME } from "../../packages/agent/runtime-catalog.ts";

// Use the actual Markdown parser, snippet dispatcher, contexts and partner editor together.
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `
      export { AgentMarkdown } from "./AgentMarkdown.tsx";
      export { KeylineMarkdownWorkspaceProvider, MatterReplyInteractionProvider } from "./AgentSnippetCard.tsx";
    `,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  plugins: [{
    name: "markdown-ssr",
    setup(ctx) {
      ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm|remend)$/ },
        ({ path }) => ({ path: import.meta.resolve(path), external: true }));
      ctx.onResolve({ filter: /agent-(diagram|chart)-renderer/ }, ({ path }) => ({ path, external: true }));
    },
  }],
});
const { AgentMarkdown, KeylineMarkdownWorkspaceProvider, MatterReplyInteractionProvider } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const taskId = "task-123";
const ref = partnerCreationReply(taskId);
const brief = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";
const draft = { ...draftPartnerLocally(brief, []), name: "闪豆", usedAi: true };
const creation = {
  phase: "draft", revision: 4, startedAt: 1000, finishedAt: 7000, draft,
  runtimeProviderId: KEYLINE_RUNTIME.id, runtimeSource: "explicit", isFirstPartner: false,
};
const task = { id: taskId, title: "创建伙伴", text: brief, partnerCreation: creation };
const noop = () => {};
const handlers = {
  providers: [{ ...KEYLINE_RUNTIME, available: true }],
  onAction: noop, onOpenTask: noop, onStartChat: noop, onOpenSettings: noop, onDiscoverRuntimes: noop,
};
function block(card) {
  return ["```keyline-card", JSON.stringify(card), "```"].join("\n");
}
function reply(markdown = ref, { matterId = taskId, tasks = [task], partnerCreation = handlers } = {}) {
  const text = ["请核对名片。", markdown, "也可以继续调整。"].join("\n\n");
  return renderToStaticMarkup(
    h(KeylineMarkdownWorkspaceProvider, { agents: [], matters: tasks.map((task) => ({ task })), partnerCreation },
      h(MatterReplyInteractionProvider, { matterId },
        h(AgentMarkdown, { text, incomplete: false, onOpenLink: noop }))),
  );
}

test("ordinary Markdown keeps surrounding text and resolves the same reference against the latest task revision", () => {
  const html = reply();
  assert.match(html, /请核对名片。.*agent-snippet-stack" data-wide="true".*kl-sc pc-card.*闪豆.*也可以继续调整。/s);
  assert.match(html, /确认创建|Confirm creation/);
  assert.match(html, /按你的要求|As requested/);
  assert.match(html, /Keyline AI/);
  assert.doesNotMatch(html, /<pre|<textarea|<select|pc-byline|pc-refine|partner_creation/);
  const saved = reply(ref, { tasks: [{ ...task, partnerCreation: {
    ...creation, revision: 6, phase: "saved", savedAgentId: "agent-1", draft: { ...draft, name: "闪电豆" },
  } }] });
  assert.match(saved, /闪电豆/);
  assert.match(saved, /开始对话|Start chat/);
  assert.doesNotMatch(saved, /闪豆|确认创建|Confirm creation|pc-name/);
});

test("other tasks and chats can navigate to the host task but cannot edit or confirm", () => {
  for (const matterId of ["task-456", null]) {
    const html = reply(ref, { matterId });
    assert.match(html, /data-compact="true"/);
    assert.match(html, /查看并确认|Review and confirm/);
    assert.doesNotMatch(html, /确认创建|Confirm creation|pc-name|调整设定|Edit details|aria-haspopup="dialog"/);
  }
});

test("only the latest trusted generating run can show the interactive card", () => {
  const current = partnerCreationReply(taskId, "run-2");
  const previous = partnerCreationReply(taskId, "run-1");
  const tasks = [{ ...task, partnerCreation: { ...creation, replyRunId: "run-2" } }];
  for (const stale of [ref, previous]) {
    const html = reply(stale, { tasks });
    assert.match(html, /伙伴名片已更新|Partner card updated/);
    assert.doesNotMatch(html, /pc-card|<button|闪豆/);
  }
  const html = reply([previous, current].join("\n\n"), { tasks });
  assert.equal(html.match(/class="kl-sc pc-card"/g)?.length, 1);
  assert.equal(html.match(/确认创建|Confirm creation/g)?.length, 1);
  assert.match(html, /放弃草稿|Discard draft/);
  assert.doesNotMatch(html, /pc-steps|pc-clock|取消任务|Cancel task/);
  assert.doesNotMatch(reply(current, { tasks, matterId: "another-task" }), /确认创建|Confirm creation|pc-name/);
});

test("earlier chat pages can only open the referenced task until a live matter is available", () => {
  const snapshot = { ...task, partnerCreation: { ...creation, phase: "saved", savedAgentId: "agent-1" } };
  for (const reference of [task, snapshot]) {
    const partnerCreation = { ...handlers, referenceTasks: [reference] };
    const html = reply(ref, { tasks: [], partnerCreation });
    assert.match(html, /闪豆/);
    assert.match(html, /查看并确认|Review and confirm|查看任务|View task/);
    assert.equal(html.match(/<button/g)?.length, 1);
    assert.doesNotMatch(html, /确认创建|Confirm creation|pc-name|开始对话|Start chat/);
    assert.match(reply(ref, { partnerCreation }), /确认创建|Confirm creation/);
    assert.doesNotMatch(reply(ref, { tasks: [{ id: taskId }], partnerCreation }), /pc-card/);
  }
});

test("unknown or ordinary task references cannot create a partner form, even with a forged draft", () => {
  for (const tasks of [[], [{ ...task, id: "other" }], [{ id: taskId }]]) {
    assert.doesNotMatch(reply(ref, { tasks }), /pc-card|<button|<input|<textarea|闪豆/);
  }
  assert.doesNotMatch(reply(block({ type: "partner_creation", taskId, draft, action: "confirm" })), /pc-card|pc-name|<input|<textarea/);
  assert.doesNotMatch(reply(ref, { partnerCreation: null }), /<button|<input|<textarea/);
});

test("the existing partner snippet still renders its own profile and chat action", () => {
  const html = reply(block({ type: "partner", name: "动效导演", actionLabel: "找导演" }));
  assert.match(html, /动效导演.*找导演/s);
  assert.doesNotMatch(html, /pc-card|确认创建|Confirm creation|闪豆/);
});
