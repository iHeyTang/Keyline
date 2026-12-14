import assert from "node:assert/strict";
import test from "node:test";
import { reconcileValue } from "./structural-share.ts";

test("reconcileValue preserves object and array references when JSON payload is structurally identical", () => {
  const prev = {
    agents: [
      { id: "a1", name: "总控", avatar: { mofli: { skin: "bloub" } } },
      { id: "a2", name: "研发", avatar: { mofli: { skin: "bean" } } },
    ],
    snapshot: {
      runs: [
        { id: "r1", status: "completed", tools: [{ id: "t1", name: "read" }] },
        { id: "r2", status: "running", tools: [] },
      ],
      messages: [
        { id: "m1", runId: "r1", text: "历史回复" },
        { id: "m2", runId: "r2", text: "流式回复中" },
      ],
    },
  };
  const next = structuredClone(prev);

  const reconciled = reconcileValue(prev, next);
  assert.equal(reconciled, prev);
  assert.equal(reconciled.agents, prev.agents);
  assert.equal(reconciled.snapshot, prev.snapshot);
});

test("reconcileValue updates only changed run/message while preserving all untouched references", () => {
  const prev = {
    agents: [{ id: "a1", name: "总控" }],
    matters: [
      { task: { id: "t1", title: "任务一", status: "completed" }, progressDone: 2 },
      { task: { id: "t2", title: "任务二", status: "running" }, progressDone: 0 },
    ],
    snapshot: {
      runs: [
        { id: "r1", status: "completed", tools: [] },
        { id: "r2", status: "running", tools: [] },
      ],
      messages: [
        { id: "m1", runId: "r1", text: "历史回复" },
        { id: "m2", runId: "r2", text: "第一段" },
      ],
    },
  };
  const next = structuredClone(prev);
  next.snapshot.messages[1].text = "第一段，追加内容";
  next.matters.unshift({ task: { id: "t3", title: "新任务", status: "running" }, progressDone: 0 });

  const reconciled = reconcileValue(prev, next);
  assert.notEqual(reconciled, prev);
  // Untouched slices keep exact previous identity
  assert.equal(reconciled.agents, prev.agents);
  assert.equal(reconciled.snapshot.runs, prev.snapshot.runs);
  assert.equal(reconciled.snapshot.messages[0], prev.snapshot.messages[0]);
  assert.notEqual(reconciled.snapshot.messages[1], prev.snapshot.messages[1]);
  assert.equal(reconciled.snapshot.messages[1].text, "第一段，追加内容");
  // Keyed array shift preserves untouched matter objects at new indices!
  assert.equal(reconciled.matters.length, 3);
  assert.equal(reconciled.matters[1], prev.matters[0]);
  assert.equal(reconciled.matters[2], prev.matters[1]);
});
