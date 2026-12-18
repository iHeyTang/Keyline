import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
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

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "keyline-partner-reorder-"));
}

test("agents_reorder persists custom partner order across restarts and respects org isolation", async () => {
  const dir = makeTempDir();
  const publishedSnapshots = [];
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), (snap) => {
    publishedSnapshots.push(snap);
  });

  try {
    const orgA = engine.handle("organization_upsert", {
      name: "研发空间",
      mission: "产品研发",
      activate: true,
    });
    const orgB = engine.handle("organization_upsert", {
      name: "外部项目",
      mission: "客户交付",
      activate: false,
    });

    const chief = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "幕僚长",
      roleTitle: "统筹协调",
      isSecretary: true,
    });
    const motion = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "动效导演",
      roleTitle: "动效设计",
    });
    const reviewer = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "superun 代码审查",
      roleTitle: "代码审查",
    });
    const feishu = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "飞书事务助理",
      roleTitle: "协同联络",
    });
    const dev = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "superun 开发工程师",
      roleTitle: "全栈开发",
    });

    const orgB1 = engine.handle("agent_upsert", {
      orgId: orgB.id,
      name: "B-总管",
      isSecretary: true,
    });
    const orgB2 = engine.handle("agent_upsert", {
      orgId: orgB.id,
      name: "B-专员",
    });

    // Default order prior to drag: secretary first, then creation order
    assert.deepEqual(
      engine.handle("agents_list", { orgId: orgA.id }).map((a) => a.id),
      [chief.id, motion.id, reviewer.id, feishu.id, dev.id],
    );

    const publishCountBefore = publishedSnapshots.length;

    // Move non-secretary partners above the secretary, with duplicate + unknown + foreign-org IDs safely filtered
    const reordered = engine.handle("agents_reorder", {
      orgId: orgA.id,
      agentIds: [dev.id, feishu.id, dev.id, "agent:nonexistent", orgB1.id, chief.id, motion.id],
    });

    // Unmentioned active partner (reviewer) stays cleanly appended in its relative position
    const expectedOrderA = [dev.id, feishu.id, chief.id, motion.id, reviewer.id];
    assert.deepEqual(reordered.map((a) => a.id), expectedOrderA);
    assert.deepEqual(reordered.map((a) => a.sortOrder), [0, 1, 2, 3, 4]);
    assert.ok(publishedSnapshots.length > publishCountBefore, "agents_reorder should publish a snapshot");

    // Org B ordering must remain completely untouched (still null sortOrder, default order)
    const orgBAgents = engine.handle("agents_list", { orgId: orgB.id });
    assert.deepEqual(orgBAgents.map((a) => a.id), [orgB1.id, orgB2.id]);
    assert.equal(orgBAgents[0].sortOrder, undefined);
    assert.equal(orgBAgents[1].sortOrder, undefined);

    // Editing an existing partner via agent_upsert preserves its custom sortOrder
    const editedFeishu = engine.handle("agent_upsert", {
      id: feishu.id,
      orgId: orgA.id,
      name: "飞书事务助理 Pro",
      description: "更新后的简介",
    });
    assert.equal(editedFeishu.sortOrder, 1);

    // Creating a new partner after custom ordering appends it cleanly at the bottom
    const qa = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "质量测试员",
    });
    assert.equal(qa.sortOrder, 5);

    const expectedAfterCreate = [...expectedOrderA, qa.id];
    const bundle = engine.handle("channel_workspace_bundle", { orgId: orgA.id });
    assert.deepEqual(bundle.agents.map((a) => a.id), expectedAfterCreate);

    // Close and reopen SQLite DB to verify persistence across restarts
    await engine.close();
    store.close();
    const reopened = new AgentStore(dir);
    try {
      const persisted = reopened.workspace.listAgents(false, orgA.id);
      assert.deepEqual(persisted.map((a) => a.id), expectedAfterCreate);
      assert.deepEqual(persisted.map((a) => a.sortOrder), [0, 1, 2, 3, 4, 5]);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      await engine.close();
    } catch {
      // already closed above
    }
    try {
      store.close();
    } catch {
      // already closed above
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy SQLite agents table without sort_order column migrates cleanly", () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "agent.sqlite");
  const at = 1_700_000_000_000;

  try {
    // Seed a database using AgentStore, then simulate a pre-sort_order DB by recreating agents without sort_order
    const initial = new AgentStore(dir);
    const org = initial.workspace.upsertOrganization({ name: "旧工作区", activate: true }, at);
    const a1 = initial.workspace.upsertAgent({ orgId: org.id, name: "一号伙伴", isSecretary: true }, at + 1);
    const a2 = initial.workspace.upsertAgent({ orgId: org.id, name: "二号伙伴" }, at + 2);
    initial.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = OFF;");
    raw.exec("ALTER TABLE agents DROP COLUMN sort_order;");
    raw.exec("PRAGMA user_version = 10;");
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.close();

    // Reopening should add sort_order cleanly and support reordering immediately
    const migrated = new AgentStore(dir);
    try {
      const cols = migrated.db.prepare("PRAGMA table_info(agents)").all().map((c) => c.name);
      assert.ok(cols.includes("sort_order"), "sort_order column must be added by migration");
      assert.deepEqual(migrated.workspace.listAgents(false, org.id).map((a) => a.id), [a1.id, a2.id]);

      const reordered = migrated.workspace.reorderAgents([a2.id, a1.id], org.id, at + 100);
      assert.deepEqual(reordered.map((a) => a.id), [a2.id, a1.id]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("partner drag reorder math handles equal-height and variable-height rows monotonically", () => {
  // Equal-height items: 4 items of 50px, gap 1px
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

  // Sibling shifts when moving 0 -> 2 (slot size 51)
  assert.equal(computePartnerShiftY(0, 0, 2, 51), 0);
  assert.equal(computePartnerShiftY(1, 0, 2, 51), -51);
  assert.equal(computePartnerShiftY(2, 0, 2, 51), -51);
  assert.equal(computePartnerShiftY(3, 0, 2, 51), 0);

  // Sibling shifts when moving 3 -> 1 (slot size 51)
  assert.equal(computePartnerShiftY(0, 3, 1, 51), 0);
  assert.equal(computePartnerShiftY(1, 3, 1, 51), 51);
  assert.equal(computePartnerShiftY(2, 3, 1, 51), 51);
  assert.equal(computePartnerShiftY(3, 3, 1, 51), 0);

  // Variable-height items: item 1 has expanded external channels (height 150)
  const varMetrics = [
    { id: "a", top: 0, height: 50, bottom: 50 },
    { id: "b", top: 51, height: 150, bottom: 201 },
    { id: "c", top: 202, height: 50, bottom: 252 },
  ];
  // Dragging tall item 1 down past short item 2 requires moving past midpoint (+25.5px), NOT +150px
  assert.deepEqual(computeSlotTops(varMetrics, 1, 1), [0, 51, 102]);
  assert.equal(computePartnerDropIndex(varMetrics, 1, 20, 1), 1);
  assert.equal(computePartnerDropIndex(varMetrics, 1, 26, 1), 2);
  assert.equal(computePartnerDropIndex(varMetrics, 1, -26, 1), 0);

  // Clamping allows reaching both top (0) and bottom (2) smoothly for tall item 1
  const minOff = clampDragOffsetY(varMetrics, 1, -999, 1, 4);
  const maxOff = clampDragOffsetY(varMetrics, 1, 999, 1, 4);
  assert.equal(minOff, -55);
  assert.equal(maxOff, 55);
  assert.equal(computePartnerDropIndex(varMetrics, 1, minOff, 1), 0);
  assert.equal(computePartnerDropIndex(varMetrics, 1, maxOff, 1), 2);

  // Dragging short item 0 down over tall item 1
  assert.deepEqual(computeSlotTops(varMetrics, 0, 1), [0, 151, 202]);
  assert.equal(computePartnerDropIndex(varMetrics, 0, 75, 1), 0);
  assert.equal(computePartnerDropIndex(varMetrics, 0, 76, 1), 1);
  assert.equal(computePartnerDropIndex(varMetrics, 0, 177, 1), 2);

  // Non-zero list top padding preserves exact slot alignment
  const paddedMetrics = [
    { id: "a", top: 8, height: 50, bottom: 58 },
    { id: "b", top: 59, height: 50, bottom: 109 },
  ];
  assert.deepEqual(computeSlotTops(paddedMetrics, 1, 1), [8, 59]);
  assert.equal(computePartnerDropIndex(paddedMetrics, 1, -30, 1), 0);

  // Array move & optimistic applyAgentOrder preserve archived agents and unlisted active agents
  assert.deepEqual(moveItemInArray(["a", "b", "c", "d"], 3, 1), ["a", "d", "b", "c"]);
  assert.deepEqual(moveItemInArray(["a", "b", "c", "d"], 1, 1), ["a", "b", "c", "d"]);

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
