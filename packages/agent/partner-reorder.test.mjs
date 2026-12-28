import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  applyAgentOrder,
  clampDragOffsetY,
  computePartnerDropIndex,
  computePartnerShiftY,
  computeSlotTops,
  moveItemInArray,
} from "../../src/panels/partner-reorder.ts";

test("v32 single-partner invariant: agents_reorder is a safe single-item no-op and rejects creating extra partners", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-reorder-retired-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = engine.handle("organization_upsert", { name: "研发工作区", activate: true });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一总伙伴" });
  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "第二个伙伴" }),
    /唯一一位总伙伴/,
  );

  const reordered = engine.handle("agents_reorder", {
    orgId: org.id,
    agentIds: [partner.id, "agent:nonexistent"],
  });
  assert.deepEqual(reordered.map((a) => a.id), [partner.id]);
});

test("partner drag reorder math handles equal-height and variable-height rows monotonically", () => {
  const equalMetrics = [
    { id: "a", top: 0, height: 50, bottom: 50 },
    { id: "b", top: 51, height: 50, bottom: 101 },
    { id: "c", top: 102, height: 50, bottom: 152 },
    { id: "d", top: 153, height: 50, bottom: 203 },
  ];
  assert.deepEqual(computeSlotTops(equalMetrics, 0, 1), [0, 51, 102, 153]);
  assert.equal(computePartnerDropIndex(equalMetrics, 0, 20, 1), 0);
  assert.equal(computePartnerDropIndex(equalMetrics, 0, 26, 1), 1);
  assert.equal(computePartnerDropIndex(equalMetrics, 0, 77, 1), 2);
  assert.equal(computePartnerDropIndex(equalMetrics, 0, 153, 1), 3);
  assert.equal(computePartnerDropIndex(equalMetrics, 3, -26, 1), 2);
  assert.equal(computePartnerDropIndex(equalMetrics, 3, -153, 1), 0);

  assert.equal(computePartnerShiftY(0, 0, 2, 51), 0);
  assert.equal(computePartnerShiftY(1, 0, 2, 51), -51);
  assert.equal(computePartnerShiftY(2, 0, 2, 51), -51);
  assert.equal(computePartnerShiftY(3, 0, 2, 51), 0);

  const varMetrics = [
    { id: "a", top: 0, height: 50, bottom: 50 },
    { id: "b", top: 51, height: 150, bottom: 201 },
    { id: "c", top: 202, height: 50, bottom: 252 },
  ];
  assert.deepEqual(computeSlotTops(varMetrics, 1, 1), [0, 51, 102]);
  assert.equal(computePartnerDropIndex(varMetrics, 1, 26, 1), 2);
  assert.equal(computePartnerDropIndex(varMetrics, 1, -26, 1), 0);
  assert.equal(clampDragOffsetY(varMetrics, 1, -999, 1, 4), -55);
  assert.equal(clampDragOffsetY(varMetrics, 1, 999, 1, 4), 55);

  assert.deepEqual(moveItemInArray(["a", "b", "c", "d"], 3, 1), ["a", "d", "b", "c"]);
  const optimistic = applyAgentOrder(
    [
      { id: "a", archived: false },
      { id: "b", archived: false },
      { id: "c", archived: false },
      { id: "z", archived: true },
    ],
    ["c", "a"],
  );
  assert.deepEqual(optimistic.map((x) => [x.id, x.sortOrder, x.archived]), [
    ["c", 0, false],
    ["a", 1, false],
    ["b", 2, false],
    ["z", undefined, true],
  ]);
});
