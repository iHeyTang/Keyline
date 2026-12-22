import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KEYLINE_RUNTIME } from "../../packages/agent/runtime-catalog.ts";
import { draftPartnerLocally } from "../../packages/agent/partner-architect.ts";

async function loadCards() {
  const require = createRequire(import.meta.url);
  const result = await build({
    stdin: {
      contents: 'export { PartnerCreationCard } from "./PartnerCreationCard.tsx"; export { QuickCreatePartnerModal } from "./QuickCreatePartnerModal.tsx";',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    plugins: [{
      name: "ssr-ui",
      setup(ctx) {
        ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom)$/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href, external: true,
        }));
      },
    }],
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
}

const { PartnerCreationCard, QuickCreatePartnerModal } = await loadCards();
const text = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";
const draft = { ...draftPartnerLocally(text, []), name: "闪豆", usedAi: true };
const codex = { id: "rt:codex", name: "Codex", kind: "cli_process", available: true };
const noop = () => {};
function render(phase, overrides = {}, props = {}) {
  const partnerCreation = {
    phase, startedAt: 1000, runtimeProviderId: KEYLINE_RUNTIME.id, runtimeSource: "explicit",
    revision: 5, isFirstPartner: false, ...overrides,
  };
  return renderToStaticMarkup(React.createElement(PartnerCreationCard, {
    task: { id: "task", title: "创建伙伴", text, partnerCreation },
    providers: [codex, { ...KEYLINE_RUNTIME, available: true }],
    onAction: noop, onStartChat: noop, onOpenTask: noop, onOpenSettings: noop, ...props,
  }));
}

const noConfirm = /确认创建<|Confirm creation</;

test("brief modal starts a task without presenting a native runtime picker or waiting on generation", () => {
  const html = renderToStaticMarkup(React.createElement(QuickCreatePartnerModal, { open: true, onStart: noop }));
  assert.match(html, /发送并建任务|Start task/);
  assert.match(html, /手动配置|Manual setup/);
  assert.match(html, /<textarea[^>]+aria-label="(?:想让新伙伴帮你做什么？|What should your new partner do\?)"/);
  assert.match(html, /role="group" aria-label="(?:示例|Examples)"/);
  assert.doesNotMatch(html, /<select|智能装配中|确认新伙伴配置/);
});

test("progress and terminal phases never expose an editable card or a confirm action", () => {
  for (const phase of ["analyzing", "checking_engine", "generating", "checking_draft"]) {
    const html = render(phase, { goal: "处理简单任务" });
    assert.equal(html.match(/aria-current="step"/g)?.length, 1);
    assert.match(html, /<details class="pc-history"><summary><span role="status">[^<]+<\/span><span class="pc-clock">/);
    assert.doesNotMatch(html, /pc-byline|pc-refine|<textarea/);
    assert.match(html, /放弃草稿|Discard draft/);
    assert.doesNotMatch(html, /取消任务|Cancel task/);
    assert.doesNotMatch(html, noConfirm);
  }
  for (const phase of ["cancelled", "saving", "saved"]) {
    const html = render(phase, { draft, finishedAt: 7000, savedAgentId: phase === "saved" ? "p" : undefined });
    assert.doesNotMatch(html, noConfirm);
    assert.doesNotMatch(html, /<textarea|<select|pc-name|取消任务|Cancel task|放弃草稿|Discard draft|pc-history/);
    if (phase === "saved") {
      assert.match(html, /开始对话|Start chat/);
      assert.match(html, /查看配置|View settings/);
      assert.match(html, /Keyline AI/);
      assert.doesNotMatch(html, /Codex/);
    }
  }
});

test("only the editable task card confirms, with the explicitly requested runtime and first-agent permission", () => {
  const state = { draft, finishedAt: 7000, generatorName: "测试生成器", isFirstPartner: true };
  const full = render("draft", state);
  assert.match(full, noConfirm);
  assert.match(full, /^<section class="kl-sc pc-card"/);
  assert.match(full, /放弃草稿|Discard draft/);
  assert.doesNotMatch(full, /pc-byline|pc-flow|pc-refine|<textarea/);
  assert.match(full, /编辑伙伴名称|Edit partner name/);
  assert.match(full, /aria-haspopup="dialog"/);
  assert.doesNotMatch(full, /<select|Codex/);
  assert.match(full, /闪豆/);
  assert.match(full, /Keyline AI/);
  assert.match(full, /按你的要求|As requested/);
  assert.match(full, /管理其他伙伴|manage other partners/);
  assert.doesNotMatch(full, /pc-history|pc-steps|pc-clock|测试生成器|取消任务|Cancel task/);
  const compact = render("draft", state, { compact: true });
  assert.match(compact, /查看并确认|Review and confirm/);
  assert.match(compact, /Keyline AI/);
  assert.doesNotMatch(compact, noConfirm);
  assert.doesNotMatch(compact, /<textarea|<select|pc-name|测试生成器/);
});

test("runtime blocks keep the user's selection, and local generation is opt-in only", () => {
  const blocked = render("blocked", { issue: "请登录后重试" }, {
    providers: [codex, { ...KEYLINE_RUNTIME, available: false }],
  });
  assert.match(blocked, /请登录后重试/);
  assert.match(blocked, /Keyline AI/);
  assert.match(blocked, /登录 Keyline|Sign in to Keyline/);
  assert.doesNotMatch(blocked, /重新检查|Check again/);
  assert.doesNotMatch(blocked, /Codex|使用基础草稿|Use local draft/);
  assert.doesNotMatch(blocked, noConfirm);
  const failed = render("failed", { issue: "生成超时", canUseLocal: true });
  assert.match(failed, /生成超时/);
  assert.match(failed, /重新生成|Regenerate/);
  assert.match(failed, /使用基础草稿|Use local draft/);
  assert.doesNotMatch(render("failed", { canUseLocal: false }), /使用基础草稿|Use local draft/);
  assert.match(render("draft", { draft: { ...draft, usedAi: false } }), /本地基础草稿|local draft/);
});

test("an unavailable Keyline connection presents one issue and one retry action", () => {
  const outage = render("blocked", { issue: "暂时无法连接云端" }, {
    providers: [codex, { ...KEYLINE_RUNTIME, available: false }],
  });
  assert.equal(outage.match(/暂时无法连接云端/g)?.length, 1);
  assert.equal(outage.match(/重新检查|Check again/g)?.length, 1);
  assert.doesNotMatch(outage, /登录 Keyline|Sign in to Keyline/);
});

test("ordinary run replies never repeat task progress or present a task cancellation action", () => {
  for (const phase of ["generating", "draft", "saving", "saved", "blocked"]) {
    const html = render(phase, {
      draft: phase === "generating" ? undefined : draft, replyRunId: "run-1",
      generatorName: "测试生成器", finishedAt: 7000, issue: phase === "blocked" ? "暂时无法连接云端" : undefined,
    });
    assert.doesNotMatch(html, /pc-history|pc-steps|pc-clock|测试生成器|取消任务|Cancel task/);
    if (phase === "draft") assert.match(html, /放弃草稿|Discard draft/);
    if (phase === "saved") assert.match(html, /Keyline AI/);
    if (phase === "blocked") assert.match(html, /暂时无法连接云端/);
  }
  assert.doesNotMatch(render("generating", { draft }), /pc-history|pc-steps|pc-clock/);
});

test("directory access is disclosed before confirmation, receipts keep the runtime and collapse the configuration", () => {
  const active = render("generating", { generatorName: "Codex CLI" });
  assert.match(active, /伙伴使用 Keyline AI|Partner uses Keyline AI/);
  assert.match(active, /草稿由 Codex CLI 生成|Draft by Codex CLI/);
  const profile = {
    draft: { ...draft, defaultCwd: "~/Projects/app", workspacePolicy: "shared" },
    model: "assigned-model",
  };
  const preview = render("draft", profile);
  assert.match(preview, /直接修改原目录|Edit original folder directly/);
  assert.match(preview, /~\/Projects\/app/);
  const receipt = render("saved", { ...profile, savedAgentId: "p" });
  assert.doesNotMatch(receipt, /~\/Projects\/app/);
  assert.match(receipt, /Keyline AI/);
  assert.match(receipt, /查看配置|View settings/);
  assert.match(receipt, /assigned-model/);
  const compact = render("saved", { draft, savedAgentId: "p" }, { compact: true });
  assert.match(compact, /Keyline AI/);
  assert.doesNotMatch(compact, /pc-byline|pc-refine|<textarea/);
});
