import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { RuntimeQuotaService } from "./runtime-quota.ts";
import { SubagentRoutingStore } from "./subagent-telemetry.ts";
import { WorkspaceStore } from "./workspace-store.ts";

const provider = { id: "rt:codebuddy", available: true, preset: "codebuddy", name: "test" };
test("shared credits exclude other models, survive late success and recover on reset", () => {
  let now = 100000;
  const q = new RuntimeQuotaService({ now: () => now, getLocalUsageByProvider: () => ({}) });
  q.recordSubagentFailure(provider.id, "qwen", "Quota exceeded: 429 额度已用尽", 60000);
  q.clearRateLimitAlert(provider.id, { model: "qwen", startedAt: 1 });
  for (const m of ["deepseek", "hy4std"])
    assert.equal(q.getQuickHealth(provider, now + 3600000, m).status, "rate_limited");
  assert.equal(q.getQuickHealth({ ...provider, id: "other" }, now, "qwen").status, "ok");
  q.clearRateLimitAlert(provider.id);
  assert.equal(q.getQuickHealth(provider, now, "qwen").status, "ok");
});
test("temporary throttling respects retry-after and is scoped to model", () => {
  const q = new RuntimeQuotaService({ getLocalUsageByProvider: () => ({}) });
  const now = Date.now();
  q.recordSubagentFailure(provider.id, "a", "HTTP 429 Retry-After: 5", 60000);
  assert.equal(q.getQuickHealth(provider, now, "a").status, "rate_limited");
  assert.equal(q.getQuickHealth(provider, now, "b").status, "ok");
  assert.equal(q.getQuickHealth(provider, now, undefined, true).status, "ok");
  assert.equal(q.getQuickHealth(provider, now + 6000, "a").status, "ok");
});
test("replayed timeout maps to one ledger and one routing row", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SubagentRoutingStore(db);
  store.initialize();
  db.exec(
    "CREATE TABLE usage_ledger(id TEXT PRIMARY KEY,run_id,root_task_id,agent_id,tool_id,provider_id,input_tokens,output_tokens,estimated_cost_usd,duration_ms,created_at,cached_input_tokens,cache_write_tokens)",
  );
  const workspace = new WorkspaceStore(db);
  for (let i = 0; i < 2; i++) {
    workspace.recordUsageLedger({ inputTokens: 100, cachedInputTokens: 80, outputTokens: 2 }, 1000, "one");
    store.recordRun({
      id: "one",
      status: "timed_out",
      createdAt: 1000,
      finishedAt: 1100,
      providerId: provider.id,
      taskKind: "code_edit",
      tier: "heavy",
      selectionMode: "auto_exploit",
      armKey: "a",
      readOnly: false,
      durationMs: 100,
      stepCount: 4,
      inputTokens: 100,
      cacheReadTokens: 80,
      outputTokens: 2,
      outputChars: 0,
    });
  }
  assert.equal(
    db
      .prepare(
        "SELECT sum(r.input_tokens+r.output_tokens) n FROM subagent_routing_runs r JOIN usage_ledger USING(id)",
      )
      .get().n,
    102,
  );
  db.close();
});

import { parseWork, proposeStages } from "./subagent-work.ts";
import { normalizeRunEngineSubagentInput } from "./subagent-runner.ts";
test("work spec is optional, bounded and split by output, not truncated tool count", () => {
  const spec = { id: "android", deliverables: ["audio", "sync", "models"], checks: ["compile"] };
  const input = normalizeRunEngineSubagentInput({ prompt: "go", workUnit: spec });
  assert.equal(input.workUnit.id, "android");
  assert.equal(proposeStages(input.workUnit, [], 600).length, 4);
  assert.deepEqual(proposeStages(undefined, [1234], 600), []);
  assert.equal(proposeStages(undefined, [502000, 530000, 555000], 600).length, 1);
  assert.throws(() => parseWork({ ...spec, dependsOn: ["android"] }));
  assert.throws(() => parseWork({ ...spec, checks: [] }));
});
test("scoped checkpoints survive reopening, enforce dependencies, and omit raw output", () => {
  const db = new DatabaseSync(":memory:");
  const s = new SubagentRoutingStore(db);
  s.initialize();
  const spec = parseWork({ id: "web", deliverables: ["module"], checks: ["compile"] });
  const start = (id, work) => s.work.begin(id, "scope", work, [], "code_edit", "heavy", 600);
  const unit = start("a", spec);
  assert.throws(() => start("b", spec));
  assert.throws(() => start("b", { ...spec, id: "tests", dependsOn: ["web"] }));
  unit.save({
    jobId: "sub_a",
    status: "failed",
    durationMs: 590000,
    steps: [{ kind: "tool", name: "read", detail: "PRIVATE", status: "completed" }],
    usage: { inputTokens: 0 },
  });
  s.work.finish("a", "timed_out");
  const recovered = new SubagentRoutingStore(db).work;
  assert.equal(recovered.describe("other", "sub_a"), undefined);
  const cp = recovered.describe("scope", "sub_a");
  assert.equal(cp.usage.inputTokens, 0);
  assert.ok(cp.nearLimit);
  assert.ok(!JSON.stringify(cp).includes("PRIVATE"));
  db.close();
});

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  const store = new SubagentRoutingStore(db);
  store.initialize();
  const dir = mkdtempSync(join(tmpdir(), "keyline-work-"));
  const file = join(dir, "result.txt");
  writeFileSync(file, "first");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const work = parseWork({
    id: "web",
    checks: ["verify output"],
    deliverables: ["report"],
    budgetSec: 900,
    tokenBudget: 1000,
    costBudgetUsd: 1,
    autoContinue: true,
  });
  const start = (id, spec = work, write = false) =>
    store.work.begin(id, "scope", spec, [file], "code_edit", "balanced", 600, "s", "parent", write);
  const save = (unit, usage = { inputTokens: 100, outputTokens: 10, costUsd: 0.2 }) =>
    unit.save({
      durationMs: 600000,
      status: "failed",
      steps: [{ kind: "tool", name: "read", status: "completed" }],
      usage,
    });
  return { db, store, journal: store.work, file, work, start, save };
}
test("resume only one verified checkpoint within parent budgets", (t) => {
  // Keep the continuation lookup and admission in the same budget window.
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const { journal, start, save, file } = fixture(t);
  save(start("a"));
  journal.finish("a", "timed_out");
  const resume = journal.remaining("scope", "a", [file]);
  assert.equal(resume.tokenBudget, 890);
  assert.equal(resume.costBudgetUsd, 0.8);
  assert.equal(resume.autoContinue, false);
  assert.equal(journal.remaining("scope", "a", [file], Date.now() + 901000), undefined);
  save(start("b", resume));
  journal.finish("b", "timed_out");
  assert.equal(journal.remaining("scope", "a", [file]), undefined);
  assert.equal(journal.remaining("scope", "b", [file]), undefined);
  assert.throws(() => start("c", resume));
});
test("deny continuation on cancellation, partial usage, budget exhaustion and file drift", (t) => {
  const { journal, start, save, file } = fixture(t);
  for (const [id, state, usage] of [
    ["cancel", "cancelled"],
    ["missing", "timed_out", { inputTokens: 1 }],
    ["cost", "timed_out", { costUsd: 1, inputTokens: 1, outputTokens: 1 }],
    ["tokens", "timed_out", { costUsd: 0, inputTokens: 999, outputTokens: 1 }],
  ]) {
    save(start(id), usage);
    journal.finish(id, state);
    assert.equal(journal.remaining("scope", id, [file]), undefined);
  }
  save(start("changed"));
  journal.finish("changed", "timed_out");
  writeFileSync(file, "new content");
  assert.equal(journal.remaining("scope", "changed", [file]), undefined);
});
test("writes cannot overlap and recovery preserves protected jobs and partial usage", (t) => {
  const { journal, start, save, work } = fixture(t);
  save(start("one", work, true));
  assert.throws(() => start("two", { ...work, id: "other" }, true));
  journal.recover(new Set(["parent"]));
  assert.equal(journal.get("scope", "one").state, "running");
  journal.recover(new Set());
  assert.equal(journal.get("scope", "one").state, "interrupted");
  assert.equal(journal.summary(0, Date.now()).interruptedTokens, 110);
});
test("only scoped evidence unlocks a dependent unit, retries remain separate from rework", (t) => {
  const { store, journal, start, work } = fixture(t);
  const record = (id, status) =>
    store.recordRun({
      id,
      status,
      createdAt: Date.now(),
      finishedAt: Date.now(),
      taskKind: "code_edit",
      tier: "balanced",
      readOnly: false,
      selectionMode: "explicit",
      providerId: "p",
      armKey: "a",
      durationMs: 300,
      stepCount: 1,
      inputTokens: 100,
      outputTokens: 5,
      outputChars: 60,
    });
  start("one");
  journal.finish("one", "failed");
  record("one", "failed");
  start("two", { ...work, previous: "one", relation: "retry" });
  journal.finish("two", "completed");
  record("two", "completed");
  assert.throws(() => journal.review("other", "two", "accepted", "commit"));
  assert.throws(() => journal.review("scope", "two", "accepted", ""));
  assert.equal(journal.review("scope", "two", "accepted", "commit").recorded, true);
  assert.equal(journal.review("scope", "two", "accepted", "commit").recorded, false);
  assert.throws(() => journal.review("scope", "two", "rework", "contradiction"));
  start("three", { ...work, id: "test", dependsOn: ["web"] });
  const out = journal.summary(0, Date.now());
  assert.equal(out.acceptedUnits, 1);
  assert.equal(out.retried, 1);
  assert.equal(out.repeatedInputOutput, 105);
  assert.equal(out.rework, 0);
});

test("settlement rollback and replay leave one row across both projections", (t) => {
  const { db, journal, start, store } = fixture(t);
  start("one");
  db.exec("CREATE TABLE projection(id TEXT PRIMARY KEY)");
  const write = () => db.prepare("INSERT INTO projection VALUES(?)").run("one");
  assert.throws(() =>
    journal.settle("one", "failed", undefined, () => {
      write();
      throw Error("injected");
    }),
  );
  assert.equal(db.prepare("SELECT count(*) n FROM projection").get().n, 0);
  for (let i = 0; i < 2; i++)
    journal.settle("one", "failed", undefined, () => {
      write();
      store.recordRun({
        id: "one",
        status: "failed",
        createdAt: Date.now(),
        finishedAt: Date.now(),
        taskKind: "code_edit",
        tier: "balanced",
        readOnly: false,
        selectionMode: "explicit",
        providerId: "p",
        armKey: "a",
        durationMs: 300,
        stepCount: 1,
        outputChars: 0,
      });
    });
  assert.equal(db.prepare("SELECT count(*) n FROM projection").get().n, 1);
});

test("path refusal stays outside unreported model usage and performance", (t) => {
  const { journal } = fixture(t);
  journal.notStarted("deny", "scope", "provider", "step");
  const s = journal.summary(0, Date.now());
  assert.equal(s.confirmedNotStarted, 1);
  assert.equal(s.unreported, 0);
  assert.equal(s.attempts, 0);
  assert.equal(s.attributionCoverage, null);
});
test("a resumed request cannot widen write permission or replenish budgets", (t) => {
  const { journal, start, save, file } = fixture(t);
  save(start("original"));
  journal.finish("original", "timed_out");
  const next = journal.remaining("scope", "original", [file]);
  assert.throws(() => start("write", next, true));
  assert.throws(() => start("extra", { ...next, tokenBudget: 1001 }));
});
