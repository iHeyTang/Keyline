import assert from "node:assert/strict";
import test from "node:test";
import { loadedDeliveryKey, matterAttention, pendingByMatter } from "./matter-attention.ts";
import { computeTasksNavBadgeSummary, formatTasksAttentionCounts } from "./matter-disposition.ts";

function matter(id, overrides = {}) {
  return {
    task: { id, title: "采购清单", status: "completed", updatedAt: 10, finishedAt: 10 },
    matterPhase: "completed", disposition: "needs_action", lastDeliveredAt: 10,
    bossSummary: "比上次少 12 箱", pendingDecisionCount: 0, ...overrides,
  };
}

test("task navigation separates new replies from decisions and counts each task once", () => {
  const counts = computeTasksNavBadgeSummary([
    matter("reply"), matter("seen", { lastViewedAt: 11 }),
    matter("paused", { pendingDecisionCount: 2 }), matter("blocked", { matterPhase: "needs_boss", lastViewedAt: 11 }),
    matter("waiting", { disposition: "waiting" }), matter("closed", { disposition: "closed", closedAt: 11 }),
  ], [
    { kind: "decision", status: "pending", rootTaskId: "paused" },
    { kind: "decision", status: "pending" },
  ]);
  assert.equal(counts.total, 5);
  assert.equal(counts.newReplyCount, 1);
  assert.equal(counts.decisionCount, 3);
  assert.equal(formatTasksAttentionCounts(counts), "3 待确认 · 1 新回复 · 1 待处理");
  assert.equal(formatTasksAttentionCounts(counts, true), "3 待确认 · 1 新回复");
});

test("the first pending decision links to its card and omits redundant task context", () => {
  const request = { rootTaskId: "root", taskId: "sub", status: "pending", title: "「采购清单」确认发给供应商" };
  const byMatter = pendingByMatter([
    { ...request, id: "later", createdAt: 12 }, { ...request, id: "first", createdAt: 10 },
    { ...request, id: "old", createdAt: 5, status: "rejected" },
  ]);
  assert.equal(byMatter.size, 1);
  assert.deepEqual(matterAttention(matter("root"), byMatter.get("root")), {
    text: "确认发给供应商", target: { kind: "approval", id: "first" },
  });
  assert.deepEqual(matterAttention(matter("other"), byMatter.get("root")), { text: "比上次少 12 箱" });
});

test("delivery links distinguish documents from files and never override waiting or closed states", () => {
  const file = { kind: "artifact", id: "out", name: "发货清单.xlsx" };
  const doc = { kind: "document", id: "draft", title: "报价单", revision: 3 };
  assert.deepEqual(matterAttention(matter("a", { latestDeliverable: file })), {
    text: file.name, target: { kind: file.kind, id: file.id },
  });
  assert.deepEqual(matterAttention(matter("b", { latestDeliverable: doc })), {
    text: "报价单 · v3", target: { kind: doc.kind, id: doc.id },
  });
  for (const disposition of ["waiting", "closed"]) {
    assert.equal(matterAttention(matter("x", { latestDeliverable: file, disposition })), undefined);
  }
  assert.equal(matterAttention(matter("c", { bossSummary: "采购清单" })), undefined);
});

test("a list fallback, stale detail or previously viewed delivery cannot mark a new result as viewed", () => {
  const listed = matter("task");
  assert.equal(loadedDeliveryKey(null, listed), undefined);
  assert.equal(loadedDeliveryKey(matter("other"), listed), undefined);
  assert.equal(loadedDeliveryKey(matter("task", { lastDeliveredAt: 5 }), listed), undefined);
  assert.equal(loadedDeliveryKey(matter("task", { lastViewedAt: 11 }), listed), undefined);
  assert.equal(loadedDeliveryKey(matter("task", { pendingDecisionCount: 1 }), listed), undefined);
  assert.equal(loadedDeliveryKey(matter("task"), listed), "task:10");
});
