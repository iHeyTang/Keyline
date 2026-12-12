import assert from "node:assert/strict";
import test from "node:test";
import {
  computeTasksNavBadgeSummary,
  formatWaitingSummary,
  isMatterUnseen,
  isMatterViewedPending,
  partitionMyTurnMatters,
  resolveMatterDisposition,
} from "./matter-disposition.ts";

function makeMatter(id, overrides = {}) {
  return {
    task: {
      id,
      title: `任务 ${id}`,
      text: "body",
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
      finishedAt: 2000,
      ...(overrides.task ?? {}),
    },
    ownerAgentId: "agent:coder",
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    lastDeliveredAt: 2000,
    progressDone: 1,
    progressTotal: 1,
    bossSummary: "已完成",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
    ...overrides,
  };
}

test("partitions unseen vs viewedPending cleanly and includes both in tasks nav badge", () => {
  const unseen = makeMatter("m1", { lastDeliveredAt: 5000 });
  const viewedPending = makeMatter("m2", { lastDeliveredAt: 4000, lastViewedAt: 4500 });
  const running = makeMatter("m3", { matterPhase: "running", disposition: "in_progress" });
  const waiting = makeMatter("m4", { disposition: "waiting" });
  const closed = makeMatter("m5", { disposition: "closed", closedAt: 6000 });

  assert.equal(isMatterUnseen(unseen), true);
  assert.equal(isMatterViewedPending(unseen), false);
  assert.equal(isMatterUnseen(viewedPending), false);
  assert.equal(isMatterViewedPending(viewedPending), true);
  assert.equal(resolveMatterDisposition(running), "in_progress");
  assert.equal(resolveMatterDisposition(waiting), "waiting");
  assert.equal(resolveMatterDisposition(closed), "closed");

  const { unseen: u, viewedPending: v } = partitionMyTurnMatters([unseen, viewedPending, running, waiting, closed]);
  assert.deepEqual(u.map((m) => m.task.id), ["m1"]);
  assert.deepEqual(v.map((m) => m.task.id), ["m2"]);

  const badge = computeTasksNavBadgeSummary([unseen, viewedPending, running, waiting, closed], [
    {
      id: "inbox:decision:ext-1",
      kind: "decision",
      title: "飞书外发审批",
      summary: "待确认",
      status: "pending",
      channelId: "ch:ext",
      createdAt: 5000,
      updatedAt: 5000,
    },
  ]);
  assert.equal(badge.total, 3); // m1 + m2 + ext-1
  assert.equal(badge.unseenCount, 2); // m1 + ext-1
  assert.equal(badge.viewedPendingCount, 1); // m2
  assert.equal(badge.hasUrgent, true);
});

test("formatWaitingSummary formats dependency auto-resume, snooze time, and note", () => {
  const dep = makeMatter("dep-1", { task: { title: "接口文档" } });
  const map = new Map([["dep-1", dep]]);
  const now = new Date(2026, 11, 12, 14, 0, 0).getTime();
  const wakeAt = new Date(2026, 11, 12, 18, 0, 0).getTime();

  const text = formatWaitingSummary({
    waitForMatterIds: ["dep-1"],
    onWakeAction: "auto_resume",
    wakeAt,
    reason: "等接口确认",
    setAt: now,
  }, map, now);

  assert.match(text, /等 「接口文档」 完成后自动续跑/);
  assert.match(text, /今天 18:00 自动续跑/);
  assert.match(text, /等接口确认/);
});
