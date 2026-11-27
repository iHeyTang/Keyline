import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SkillStore, skillGuidance, skillPage } from "./skills.ts";

function registry(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const skills = new SkillStore(db);
  skills.initialize();
  return skills;
}

function document(id, body = "Use approved facts.") {
  return `---\nname: ${id}\ndescription: >\n  Reconcile reports\n  for the user.\nmetadata:\n  display-name: 财务核对\n---\n${body}`;
}

test("reads Agent Skills frontmatter and protects built-ins, existing imports and preferences", (t) => {
  const skills = registry(t);
  assert.deepEqual(skills.list().map(({ id }) => id), ["data-charts", "mermaid-diagrams"]);
  const body = "a".repeat(4095) + "😀结束";
  const added = skills.import("\uFEFF" + document("reconcile", body).replaceAll("\n", "\r\n"));
  assert.equal(added.name, "财务核对");
  assert.equal(added.description, "Reconcile reports for the user.");
  const first = skillPage(skills, "reconcile");
  const second = skillPage(skills, "reconcile", first.nextOffset);
  assert.equal(first.instructions + second.instructions, body);
  assert.equal(second.nextOffset, null);
  skills.setEnabled("reconcile", false);
  assert.throws(() => skillPage(skills, "reconcile"), /关闭/);
  assert.deepEqual(skills.import(document("reconcile", "updated")), { conflict: { id: "reconcile", name: "财务核对" } });
  assert.equal(skills.get("reconcile").instructions, body);
  assert.equal(skills.import(document("reconcile", "updated"), true).enabled, false);
  assert.equal(skills.get("reconcile").instructions, "updated");
  assert.throws(() => skills.import(document("data-charts"), true), /内置/);
  assert.throws(() => skills.remove("data-charts"), /内置/);
  assert.equal(skills.remove("reconcile").id, "reconcile");
  assert.equal(skills.get("reconcile"), undefined);
});

test("rejects invalid or oversized skills and keeps replacement possible at capacity", (t) => {
  const skills = registry(t);
  for (const content of [document("../outside"), document("bad--name"), document("empty", ""), document("huge", "字".repeat(24_000)),
    "---\nname: test\nname: other\ndescription: test\n---\ntest", "---\nname: test\ndescription: &d desc\nmetadata: *d\n---\ntest"]) {
    assert.throws(() => skills.import(content));
  }
  for (let i = 0; i < 32; i++) skills.import(document("skill-" + i));
  assert.throws(() => skills.import(document("too-many")), /32/);
  assert.equal(skills.import(document("skill-0", "replacement"), true).instructions, "replacement");
});

test("loads only the relevant enabled visual instructions and advertises other skills by description", (t) => {
  const skills = registry(t);
  skills.import(document("reconcile", "private instruction reserved for activation"));
  assert.match(skillGuidance(skills.list(), "画一张季度趋势图表", true), /Active built-in skill data-charts/);
  assert.match(skillGuidance(skills.list(), "Show a sequence diagram", false), /Active built-in skill mermaid-diagrams/);
  const quiet = skillGuidance(skills.list(), "你好", true);
  assert.match(quiet, /reconcile/);
  assert.doesNotMatch(quiet, /private instruction|Active built-in/);
  skills.setEnabled("data-charts", false);
  assert.doesNotMatch(skillGuidance(skills.list(), "画一张走势图", true), /data-charts|vega-lite/);
});
