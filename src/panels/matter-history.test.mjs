import assert from "node:assert/strict";
import test from "node:test";
import { beforeForTurn, historyGap, mergeNavigationTurns, prepareMatterNavigation, selectMatterHistory } from "./matter-history.ts";

function fixture(count, pageSize = 8) {
  const task = { id: "root", text: "原始任务", status: "completed", createdAt: 0, updatedAt: 1 };
  const timeline = [];
  for (let i = 0; i < count; i++) {
    const taskId = "f" + i;
    const at = (i + 1) * 10;
    timeline.push(
      { id: "m" + i, kind: "mail", subKind: "boss_instruction", body: "问题" + i, title: "要求",
        at, metadata: { followupTaskId: taskId } },
      { id: "reply" + i, kind: "followup", subKind: "followup_completed", body: "回复" + i, title: "回答",
        taskId, at: at + 1, metadata: { createdAt: at } },
    );
  }
  return { task, timeline, runsByTask: {}, inputArtifacts: [], artifacts: [], pageSize };
}

test("every historical prompt goes directly to its own page, including a root-only page", () => {
  for (const total of [8, 9, 16, 17, 23, 24, 159, 160, 161]) {
    const data = fixture(total);
    const index = prepareMatterNavigation(data, data);
    assert.equal(index.turns.length, total + 1);
    const head = "f" + (total - 8);
    for (let i = -1; i < total; ++i) {
      const before = beforeForTurn(index, i === -1 ? "root" : "m" + i, head);
      if (i >= total - 8) assert.equal(before, undefined);
      else {
        const end = index.ids.indexOf(before);
        assert.ok(end > i && i >= end - 8);
        assert.equal((total - end) % 8, 0);
      }
    }
    assert.equal(beforeForTurn(index, "old-task", head), undefined);
    assert.equal(beforeForTurn(index, "root", "invalid"), undefined);
  }
});

test("the rail filters non-bubbles without shifting page boundaries or losing steering and files", () => {
  const data = fixture(18);
  data.timeline[0].metadata.triggerKind = "retry_with_runtime";
  data.timeline[2].metadata.emptyText = true;
  data.timeline[2].artifactIds = ["file"];
  data.inputArtifacts.push({ id: "file", name: "需求.pdf" });
  data.timeline[2].body = "请结合附件继续推进。";
  data.timeline[5].subKind = "followup_queued";
  data.timeline.push({
    kind: "mail", id: "steer", subKind: "boss_instruction", at: 100, body: "别忘了附表", title: "插话",
    metadata: { deliveryMode: "steer", steeredTaskId: "f1" },
  });
  const index = prepareMatterNavigation(data, data);
  assert.equal(index.ids.length, 18);
  assert.equal(index.turns.some(t => t.id === "m0" || t.id === "m2"), false);
  assert.equal(index.turns.find(t => t.id === "m1").prompt, "需求.pdf");
  assert.equal(index.turns.find(t => t.id === "steer").reply, "回复1");
  assert.equal(beforeForTurn(index, "steer", "f10"), "f2");
  assert.equal(beforeForTurn(index, "m3", "f10"), "f10");
});

test("a moving live boundary can close the gap by overlapping the last historical page", () => {
  const data = fixture(35);
  const index = prepareMatterNavigation(data, data);
  let before = beforeForTurn(index, "root", "f24");
  assert.equal(before, "f0");
  const steps = [];
  for (let gap; (gap = historyGap(index, before, "f27")); ) {
    assert.ok(steps.length < 5);
    assert.equal(gap.until, 280);
    steps.push(before = gap.next);
  }
  assert.deepEqual(steps, ["f8", "f16", "f24", "f27"]);
  assert.equal(historyGap(index, "f27", "f24"), undefined);
  assert.equal(beforeForTurn(index, "m23", "f24"), "f24");
});

test("an in-flight index never replaces live replies or duplicates new messages", () => {
  const data = fixture(12);
  const index = prepareMatterNavigation(data, data);
  const latest = [
    { id: "m11", prompt: "未截断的正文", reply: "最新回复", at: 121 },
    { id: "m12", prompt: "新问题", at: 131 },
  ];
  const merged = mergeNavigationTurns(index, latest, new Set(["m7"]));
  assert.deepEqual(merged.slice(-2), latest);
  assert.equal(merged[0].id, "root");
  assert.equal(merged.length, 13);
  assert.equal(new Set(merged.map(turn => turn.id)).size, merged.length);
  assert.equal(merged.some(t => t.id === "m7"), false);
  assert.equal(mergeNavigationTurns(undefined, latest, new Set()), latest);
});

test("unknown cursors keep the tail pageable until a fresh index can reconnect history", () => {
  const data = fixture(16);
  const stale = prepareMatterNavigation(data, data);
  const matter = { task: data.task };
  const root = { before: "f0", page: { matter, threadPage: { rootTurnIncluded: true } } };
  // Nine new turns move the eight-turn live window completely beyond the stale index.
  const live = { matter, threadPage: { nextCursor: "f17", rootTurnIncluded: false } };
  const pending = selectMatterHistory(live, stale, root);
  assert.equal(pending.index, undefined);
  assert.equal(pending.segment, undefined);
  const fresh = prepareMatterNavigation(fixture(25), matter);
  const restored = selectMatterHistory(live, fresh, root);
  assert.equal(restored.segment, root);
  assert.equal(restored.gap.next, "f8");
  const missing = selectMatterHistory(live, fresh, { ...root, before: "deleted" });
  assert.equal(missing.index, fresh);
  assert.equal(missing.segment, undefined);
  const adjacent = selectMatterHistory(live, fresh, { ...root, before: "f17" });
  assert.equal(adjacent.segment.before, "f17");
  assert.equal(adjacent.gap, undefined);
});
