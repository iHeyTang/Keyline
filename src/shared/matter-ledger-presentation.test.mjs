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

test("summarizeLedgerPresentation computes accurate open-loop signals, counts, warning, and turn delta map", () => {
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
  assert.equal(stats.openLoopCount, 4);
  assert.equal(stats.activeFocusItem?.id, "item-2");
  assert.equal(stats.headerChipLabel, "3 个未合入");
  assert.equal(stats.headerChipTone, "busy");
  assert.equal(stats.headerChipTab, "deliverables");
  assert.equal("progressPct" in stats, false);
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

test("summarizeLedgerPresentation prioritizes scope drift, blocked items, open deliverables, todo items, and stays quiet when fully closed", () => {
  const closedLedger = summarizeLedgerPresentation({
    version: 2,
    items: [
      { id: "i1", title: "主功能上线", status: "done", updatedAt: 10, source: "agent" },
      { id: "i2", title: "延后项", status: "deferred", updatedAt: 10, source: "agent" },
    ],
    deliverables: [
      { id: "d1", kind: "pr", label: "#101", status: "merged", updatedAt: 10, source: "agent" },
    ],
    decisions: [],
    turnDeltas: [],
    updatedAt: 10,
  });
  assert.equal(closedLedger.openLoopCount, 0);
  assert.equal(closedLedger.headerChipLabel, "");
  assert.equal(closedLedger.headerChipTone, null);
  assert.equal(closedLedger.openLoopWarning, null);

  const todoOnly = summarizeLedgerPresentation({
    version: 2,
    items: [
      { id: "i1", title: "补齐回归用例", status: "todo", updatedAt: 10, source: "agent" },
      { id: "i2", title: "已完成主改", status: "done", updatedAt: 10, source: "agent" },
    ],
    deliverables: [],
    decisions: [],
    turnDeltas: [],
    updatedAt: 10,
  });
  assert.equal(todoOnly.headerChipLabel, "待办 1");
  assert.equal(todoOnly.headerChipTone, "muted");
  assert.equal(todoOnly.headerChipTab, "items");
  assert.match(todoOnly.openLoopWarning ?? "", /1 项待开始/);

  const blockedWithOpenDel = summarizeLedgerPresentation({
    version: 2,
    items: [
      { id: "i1", title: "等待运维权限", status: "blocked", updatedAt: 10, source: "agent" },
    ],
    deliverables: [
      { id: "d1", kind: "mr", label: "!88", status: "open", updatedAt: 10, source: "agent" },
    ],
    decisions: [],
    turnDeltas: [],
    updatedAt: 10,
  });
  assert.equal(blockedWithOpenDel.headerChipLabel, "1 阻塞 · 1 未合入");
  assert.equal(blockedWithOpenDel.headerChipTone, "error");
  assert.equal(blockedWithOpenDel.headerChipTab, "items");

  const withScopeDrift = summarizeLedgerPresentation({
    version: 3,
    items: [
      { id: "i1", title: "等待运维权限", status: "blocked", updatedAt: 10, source: "agent" },
    ],
    deliverables: [],
    decisions: [],
    turnDeltas: [],
    scopeDrift: {
      id: "drift-1",
      suggestedTitle: "排查新支线问题",
      reason: "已明显偏离当前任务目标",
      suggestedBrief: "独立排查新支线问题",
      detectedAt: 20,
    },
    updatedAt: 20,
  });
  assert.equal(withScopeDrift.hasScopeDrift, true);
  assert.equal(withScopeDrift.headerChipLabel, "偏离主线 · 可拆分");
  assert.equal(withScopeDrift.headerChipTone, "warn");
  assert.equal(withScopeDrift.headerChipTab, "items");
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
