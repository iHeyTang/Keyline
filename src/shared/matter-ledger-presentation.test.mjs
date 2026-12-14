import assert from "node:assert/strict";
import test from "node:test";
import {
  LEDGER_DELIVERABLE_STATUS_META,
  LEDGER_ITEM_STATUS_META,
  buildContinueItemPrompt,
  buildSyncLedgerPrompt,
  buildVerifyDeliverablesPrompt,
  resolveDefaultOverviewTab,
  summarizeLedgerPresentation,
} from "./matter-ledger-presentation.ts";

test("summarizeLedgerPresentation computes accurate counts, progress, open-loop warning, and turn delta map", () => {
  const ledger = {
    version: 3,
    activeFocusItemId: "item-2",
    items: [
      { id: "item-1", title: "1. 应用预览", status: "done", deliverableIds: ["d1"], sourceTaskId: "t1", updatedAt: 10, source: "agent" },
      { id: "item-2", title: "2. AI 隐私", status: "partial", deliverableIds: ["d2"], sourceTaskId: "t2", updatedAt: 20, source: "agent" },
      { id: "item-3", title: "3. 兑换码", status: "done", deliverableIds: ["d1", "d3"], sourceTaskId: "t1", updatedAt: 10, source: "agent" },
      { id: "item-4", title: "4. 测试版", status: "deferred", sourceTaskId: "t1", updatedAt: 10, source: "agent" },
      { id: "item-5", title: "5. 内购", status: "deferred", sourceTaskId: "t1", updatedAt: 10, source: "agent" },
    ],
    deliverables: [
      { id: "d1", kind: "mr", label: "Glow !2613", status: "open", updatedAt: 10, source: "agent" },
      { id: "d2", kind: "mr", label: "iOS 草稿 !30", status: "draft", updatedAt: 20, source: "agent" },
      { id: "d3", kind: "mr", label: "iOS !28", status: "open", updatedAt: 10, source: "agent" },
    ],
    decisions: [
      { id: "dec-1", title: "暂缓 4/5 项", kind: "deferred", recordedAt: 10, source: "agent" },
    ],
    turnDeltas: [
      { taskId: "t2", at: 20, summary: "推进「2. AI 隐私」· 新增 iOS 草稿 !30", touchedItemIds: ["item-2"], touchedDeliverableIds: ["d2"] },
    ],
    updatedAt: 20,
  };

  const stats = summarizeLedgerPresentation(ledger);
  assert.equal(stats.hasContent, true);
  assert.equal(stats.totalItems, 5);
  assert.equal(stats.doneCount, 2);
  assert.equal(stats.partialCount, 1);
  assert.equal(stats.deferredCount, 2);
  assert.equal(stats.unfinishedCount, 1);
  assert.equal(stats.openDeliverableCount, 3);
  assert.equal(stats.activeFocusItem?.id, "item-2");
  assert.equal(stats.headerChipLabel, "进度 2/5");
  assert.equal(stats.progressPct, 83); // (2 + 0.5) / (5 - 2) = 83%
  assert.match(stats.openLoopWarning ?? "", /3 个外部产出尚未合入/);
  assert.match(stats.openLoopWarning ?? "", /1 项待补全/);
  assert.equal(stats.deltaByTaskId.get("t2")?.summary, "推进「2. AI 隐私」· 新增 iOS 草稿 !30");

  const delMap = new Map(ledger.deliverables.map((d) => [d.id, d]));
  assert.match(buildContinueItemPrompt(ledger.items[1], delMap), /2\. AI 隐私/);
  assert.match(buildContinueItemPrompt(ledger.items[1], delMap), /iOS 草稿 !30/);
  assert.match(buildContinueItemPrompt(ledger.items[3], delMap), /解除暂缓/);
  assert.match(buildVerifyDeliverablesPrompt(ledger.deliverables), /Glow !2613/);
  assert.match(buildSyncLedgerPrompt(), /matter_ledger_update/);
});

test("summarizeLedgerPresentation handles empty or missing ledger cleanly", () => {
  const empty = summarizeLedgerPresentation(undefined);
  assert.equal(empty.hasContent, false);
  assert.equal(empty.headerChipLabel, "");
  assert.equal(empty.openLoopWarning, null);
});

test("resolveDefaultOverviewTab lands on the most actionable secondary tab", () => {
  assert.equal(resolveDefaultOverviewTab({
    itemCount: 1,
    unfinishedItemCount: 1,
    deliverableCount: 12,
    openDeliverableCount: 5,
    subtaskCount: 2,
    decisionCount: 0,
  }), "items");

  assert.equal(resolveDefaultOverviewTab({
    itemCount: 0,
    unfinishedItemCount: 0,
    deliverableCount: 12,
    openDeliverableCount: 5,
    subtaskCount: 0,
    decisionCount: 0,
  }), "deliverables");

  assert.equal(resolveDefaultOverviewTab({
    itemCount: 0,
    unfinishedItemCount: 0,
    deliverableCount: 0,
    openDeliverableCount: 0,
    subtaskCount: 3,
    decisionCount: 0,
  }), "subtasks");

  assert.equal(resolveDefaultOverviewTab({
    itemCount: 0,
    unfinishedItemCount: 0,
    deliverableCount: 0,
    openDeliverableCount: 0,
    subtaskCount: 0,
    decisionCount: 6,
  }), "info");

  const decisionsOnly = summarizeLedgerPresentation({
    version: 1,
    items: [],
    deliverables: [],
    decisions: [{ id: "d1", title: "重试", kind: "decided", recordedAt: 1, source: "auto" }],
    turnDeltas: [],
    updatedAt: 1,
  });
  assert.equal(decisionsOnly.hasContent, false);
  assert.equal(decisionsOnly.headerChipLabel, "");
});

test("ledger status tones separate active blue from neutral gray completed states", () => {
  assert.equal(LEDGER_ITEM_STATUS_META.in_progress.tone, "busy");
  assert.equal(LEDGER_ITEM_STATUS_META.done.tone, "done");
  assert.equal(LEDGER_DELIVERABLE_STATUS_META.open.tone, "busy");
  assert.equal(LEDGER_DELIVERABLE_STATUS_META.merged.tone, "done");
  assert.equal(LEDGER_DELIVERABLE_STATUS_META.ready.tone, "done");
});
