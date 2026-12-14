import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCuratedOverviewSnapshot,
  buildOverviewCuratorUserPrompt,
  curateMatterOverviewWithCompleter,
  parseCuratedOverviewOutput,
  shouldAutoCurateMatterOverview,
} from "./matter-overview-curator.ts";

function makeTask(overrides = {}) {
  return {
    id: "task-root",
    title: "简单问答",
    text: "什么是 Promise？",
    status: "completed",
    taskKind: "matter",
    createdAt: 100,
    updatedAt: 200,
    result: { text: "Promise 是 JavaScript 用来表示异步操作最终完成或失败的对象。" },
    ...overrides,
  };
}

test("shouldAutoCurateMatterOverview skips trivial single-turn Q&As and triggers for multi-turn or structured work", () => {
  assert.equal(
    shouldAutoCurateMatterOverview({
      rootTask: makeTask(),
      followups: [],
      subtasks: [],
      documents: [],
      artifacts: [],
    }),
    false,
  );

  // Multi-turn triggers curation
  assert.equal(
    shouldAutoCurateMatterOverview({
      rootTask: makeTask(),
      followups: [makeTask({ id: "task-f1", taskKind: "followup" })],
    }),
    true,
  );

  // Active document triggers curation
  assert.equal(
    shouldAutoCurateMatterOverview({
      rootTask: makeTask(),
      followups: [],
      documents: [{ id: "doc-1", title: "方案", status: "draft", currentRevision: 1 }],
    }),
    true,
  );

  // Existing ledger always triggers update curation
  assert.equal(
    shouldAutoCurateMatterOverview({
      existingLedger: { version: 1, items: [], deliverables: [], decisions: [], turnDeltas: [], updatedAt: 1 },
      rootTask: makeTask(),
      followups: [],
    }),
    true,
  );
});

test("parseCuratedOverviewOutput extracts JSON cleanly from fenced or prose-wrapped responses and sanitizes hrefs", () => {
  const raw = [
    "以下是整理后的概览：",
    "```json",
    `{
      "goalSummary": "推进 App Store 拒审 3 项整改并跟踪 MR 合入",
      "activeFocusItemId": "ai-privacy",
      "items": [
        { "id": "ai-privacy", "title": "AI 隐私授权弹窗", "status": "partial", "summary": "畅聊已完成，聊天与附件待补", "deliverableIds": ["del-ios-30"], },
      ],
      "deliverables": [
        { "id": "del-ios-30", "kind": "mr", "label": "iOS !30", "status": "draft", "href": "https://gitlab.example.com/team/ios/-/merge_requests/30" },
        { "id": "bad-link", "kind": "link", "label": "恶意链接", "status": "open", "href": "javascript:alert(1)" },
      ],
      "deltaSummary": "收敛为 1 项核心推进并关联 iOS !30",
    }`,
    "```",
  ].join("\n");

  const parsed = parseCuratedOverviewOutput(raw);
  assert.ok(parsed);
  assert.equal(parsed.goalSummary, "推进 App Store 拒审 3 项整改并跟踪 MR 合入");
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]?.status, "partial");
  assert.equal(parsed.deliverables.length, 2);
  assert.equal(parsed.deliverables[0]?.href, "https://gitlab.example.com/team/ios/-/merge_requests/30");
  assert.equal(parsed.deliverables[1]?.href, undefined, "javascript: URL must be stripped");
});

test("applyCuratedOverviewSnapshot converges duplicates, drops noisy auto items, and strictly preserves user-locked items", () => {
  const existing = {
    version: 2,
    items: [
      { id: "noise-table-1", title: "对比维度：延迟", status: "in_progress", updatedAt: 100, source: "auto" },
      { id: "dup-1", title: "登录弹窗修复", status: "in_progress", updatedAt: 100, source: "auto" },
      { id: "dup-2", title: "修复登录弹窗空会话", status: "in_progress", updatedAt: 120, source: "auto" },
      { id: "user-item", title: "上线前人工回归检查", status: "todo", updatedAt: 150, source: "user" },
    ],
    deliverables: [
      { id: "d-old", kind: "mr", label: "iOS 草稿 !30", status: "draft", href: "https://gitlab.example.com/ios/-/merge_requests/30", updatedAt: 100, source: "auto" },
      { id: "d-user", kind: "link", label: "产品验收单", status: "open", href: "https://docs.example.com/spec", updatedAt: 150, source: "user" },
    ],
    decisions: [],
    turnDeltas: [],
    updatedAt: 150,
  };

  const snapshot = {
    goalSummary: "修复登录弹窗空会话问题并合入 iOS !30",
    activeFocusItemId: "dup-1",
    items: [
      {
        id: "dup-1",
        title: "修复登录弹窗空会话",
        status: "done",
        summary: "已合并重复项并完成代码修改",
        deliverableIds: ["d-new-alias"],
      },
      // Curator attempts to change user-locked item's status — must be protected
      {
        id: "user-item",
        title: "被改写的标题",
        status: "done",
      },
    ],
    deliverables: [
      {
        id: "d-new-alias",
        kind: "mr",
        label: "iOS !30",
        status: "merged",
        href: "https://gitlab.example.com/ios/-/merge_requests/30",
      },
      // Note: d-user omitted by curator — must still be preserved!
    ],
    deltaSummary: "合并重复登录修复事项并将 iOS !30 更新为已合入",
  };

  const converged = applyCuratedOverviewSnapshot(existing, snapshot, {
    sourceTaskId: "turn-5",
    now: 500,
    curatorMeta: { providerId: "gemini-cli", providerName: "Gemini CLI", model: "gemini-2.5-flash" },
  });

  assert.ok(converged);
  assert.equal(converged.version, 3);
  assert.equal(converged.items.length, 2, "noisy table row and duplicate item must be purged");
  assert.equal(converged.items[0]?.id, "dup-1");
  assert.equal(converged.items[0]?.status, "done");
  assert.deepEqual(converged.items[0]?.deliverableIds, ["d-old"], "deliverable alias must map to canonical existing ID");

  // User-locked item retains user title and status
  const preservedUserItem = converged.items.find((it) => it.id === "user-item");
  assert.ok(preservedUserItem);
  assert.equal(preservedUserItem.title, "上线前人工回归检查");
  assert.equal(preservedUserItem.status, "todo");
  assert.equal(preservedUserItem.source, "user");

  // Deliverables: iOS !30 merged by canonical URL, user-locked deliverable preserved
  assert.equal(converged.deliverables.length, 2);
  const mr30 = converged.deliverables.find((d) => d.id === "d-old");
  assert.equal(mr30?.status, "merged");
  assert.deepEqual(mr30?.itemIds, ["dup-1"]);
  assert.ok(converged.deliverables.some((d) => d.id === "d-user" && d.source === "user"));

  assert.equal(converged.curatedBy?.model, "gemini-2.5-flash");
  assert.equal(converged.turnDeltas.length, 1);
});

test("curateMatterOverviewWithCompleter runs end-to-end and handles skip or invalid responses gracefully", async () => {
  const ctx = {
    matterTitle: "普通闲聊",
    matterBrief: "帮我解释下 HTTP 304",
    turns: [{ taskId: "t1", kind: "matter", at: 100, userPrompt: "解释 HTTP 304", assistantText: "304 Not Modified 表示资源未变更。" }],
  };

  const userPrompt = buildOverviewCuratorUserPrompt(ctx);
  assert.match(userPrompt, /任务基本信息/);
  assert.match(userPrompt, /HTTP 304/);

  const skipped = await curateMatterOverviewWithCompleter(
    async () => JSON.stringify({ skip: true, items: [], deliverables: [] }),
    ctx,
    { sourceTaskId: "t1", now: 200 },
  );
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.ledger, undefined);

  const invalid = await curateMatterOverviewWithCompleter(
    async () => "sorry I cannot output json",
    ctx,
    { sourceTaskId: "t1", now: 200 },
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.ledger, undefined);
});
