import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryStore, searchMemory } from "./memory.ts";
import { ensureLegacyColumnsForExistingTables } from "./migrations/index.ts";
import { calendarReference } from "./memory-time.ts";

function openMemory(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT);
  `);
  const memory = new MemoryStore(db);
  memory.initialize();
  return { db, memory };
}

test("preserves the source clock and a reported situation without guessing a deadline", (t) => {
  const { db, memory } = openMemory(t);
  db.prepare("INSERT INTO messages VALUES (?, ?)").run("msg1", 100);
  const change = { operation: "save", scope: "global", key: "cooking", kind: "situation", temporality: "recent",
    value: "学习做饭", source: "agent", evidence: { messageId: "msg1", quote: "上周开始学习做饭" }, timeExpression: "上周" };
  const { record } = memory.write(change, 150);
  assert.equal(memory.write(change, 180).status, "unchanged");
  for (const row of [memory.current(100_000_000_000)[0], memory.graph(100_000_000_000).nodes[0],
    memory.graphVersions(record.id)[0], searchMemory(memory.current(150), "cooking", () => true)[0]]) {
    assert.equal(row.kind, "situation");
    assert.equal(row.temporality, "recent");
    assert.equal(row.reportedAt, 100);
    assert.equal(row.timeExpression, "上周");
    assert.equal(row.validUntil, null);
  }
  assert.equal(record.updatedAt, 150);
  assert.equal(record.validFrom, 150);
  assert.throws(() => memory.write({ ...change, timeExpression: "去年" }, 200), /时间表述/);

  db.prepare("INSERT INTO messages VALUES (?, ?)").run("msg2", 210);
  const next = memory.write({ ...change, evidence: { messageId: "msg2", quote: "我还在学习做饭" }, timeExpression: undefined }, 240);
  assert.equal(next.status, "updated");
  assert.equal(next.record.reportedAt, 210);
  assert.equal(next.record.timeExpression, null);
  assert.equal(memory.current(239)[0].timeExpression, "上周");
  assert.equal(memory.current(240)[0].version, next.record.version);
  assert.equal(memory.timeline(record.id).length, 2);
});

test("keeps explicit deadlines independent of the duration classification across versions", (t) => {
  const { memory } = openMemory(t);
  const rule = { operation: "save", scope: "global", key: "office", kind: "constraint", temporality: "ongoing",
    value: "使用东门", source: "user", validUntil: 900 };
  const { record } = memory.write(rule, 100);
  const edit = memory.write({ ...rule, operation: "update", value: "使用南门", validUntil: undefined }, 200).record;
  assert.equal(edit.validUntil, 900);
  assert.equal(edit.temporality, "ongoing");
  assert.equal(edit.reportedAt, 200);
  const correction = memory.write({ ...rule, operation: "correct", value: "使用西门", validUntil: undefined }, 220).record;
  assert.equal(correction.validUntil, 900);
  assert.equal(correction.validFrom, 200);
  assert.equal(memory.current(899)[0].version, correction.version);
  assert.deepEqual(memory.current(900), []);
  assert.equal(memory.graph(900).nodes[0].active, false);
  assert.equal(memory.timeline(record.id).length, 3);
  const renewed = memory.write({ ...rule, value: "使用西门", validUntil: undefined }, 1_000).record;
  assert.equal(renewed.validUntil, null);
  assert.equal(memory.current(1_000)[0].version, renewed.version);
  assert.deepEqual(memory.current(950), []);
});

test("migrates prior versions without assigning a duration to an end date", (t) => {
  const { memory, db } = openMemory(t);
  db.exec(`ALTER TABLE memory_versions DROP COLUMN temporality;
    ALTER TABLE memory_versions DROP COLUMN time_expression;
    INSERT INTO memory_items (id, scope, scope_id, key, key_id, kind) VALUES ('legacy', 'global', 'global', 'format', 'format', 'rule');
    INSERT INTO memory_versions (item_id, value, source, valid_from, valid_until, recorded_at)
      VALUES ('legacy', '旧规则', 'user', 10, 20, 15)`);
  ensureLegacyColumnsForExistingTables(db);
  ensureLegacyColumnsForExistingTables(db);
  const [historical] = memory.graphVersions("legacy");
  assert.equal(historical.temporality, "unspecified");
  assert.equal(historical.reportedAt, 15);
  assert.equal(historical.timeExpression, null);
  assert.equal(historical.validUntil, 20);
  assert.equal(memory.graph(20).nodes[0].active, false);
  assert.deepEqual(memory.current(20), []);
});


test("interprets calendar expressions at the time of the source message and leaves rough timing open", () => {
  const date = new Date(2026, 0, 1, 14, 30).getTime();
  assert.equal(calendarReference("昨天", date), "2025-12-31");
  assert.equal(calendarReference("上周日", date), "2025-12-28");
  assert.deepEqual(calendarReference("上个月", date), { from: "2025-12-01", through: "2025-12-31" });
  assert.equal(calendarReference("最近", date), undefined);
});

test("an explicit change can lift a deadline without changing a prior interval", (t) => {
  const { memory } = openMemory(t);
  const rule = { scope: "global", key: "route", source: "user", value: "走东门", kind: "rule" };
  memory.write({ ...rule, operation: "save", validUntil: 900 }, 100);
  memory.write({ ...rule, operation: "update", temporality: "ongoing", validUntil: null }, 200);
  assert.equal(memory.current(950)[0].validUntil, null);
  assert.equal(memory.current(150)[0].validUntil, 200);
});
