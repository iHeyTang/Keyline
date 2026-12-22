import test from "node:test";
import assert from "node:assert/strict";
import { renderTiming, reportTiming } from "./ci-timing.mjs";

const at = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const run = { run_attempt: 1, created_at: at(0), run_started_at: at(3) };
const step = (name, start, end, conclusion = "success") => ({
  name, started_at: at(start), completed_at: at(end), conclusion,
});
const job = (lane, created, start, end, steps = []) => ({
  ...step("macos (" + lane + ")", start, end), created_at: at(created), steps,
});

test("reports elapsed time through the last matrix job separately from the longest execution", () => {
  const jobs = [
    job("build", 10, 60, 180, [
      step("Cache npm=true cargo=- ts=false node=-", 63, 64),
      step("Build", 65, 165),
      step("Post cache", 165, 175),
    ]),
    job("native", 10, 15, 170, [
      step("Cache npm=false cargo=true ts=- node=-", 18, 19),
      step("Disabled step", 20, 170, "skipped"),
      step("Rust | check", 22, 152, "failure"),
    ]),
    { ...job("other", 1, 2, 500), name: "windows (native)" },
    { ...job("gate", 1, 2, 510), name: "Verify (macos-latest)" },
  ];
  jobs[1].conclusion = "failure";
  const summary = renderTiming({ run, jobs, platform: "macos" });
  assert.ok(summary.includes("Triggered " + run.created_at));
  assert.ok(summary.includes("**3m 0s** through macos (build)"));
  assert.ok(summary.includes("Longest execution **macos (native)** · 2m 35s"));
  assert.ok(summary.includes("macos (build) | success | 0m 50s | 2m 0s | Build · 1m 40s"));
  assert.ok(summary.includes("macos (native) | failure | 0m 5s | 2m 35s | Rust &#124; check · 2m 10s"));
  assert.ok(summary.includes("npm 1/2 (50%) · Cargo 1/1 (100%) · TS 0/1 (0%)"));
  assert.doesNotMatch(summary, /windows|macos-latest|Disabled step/);
});

test("a partial rerun excludes previous jobs, even when labelled with the new attempt", () => {
  const rerun = { ...run, run_attempt: 2, run_started_at: at(3600) };
  const jobs = [
    { ...job("old", 1, 2, 130), run_attempt: 2 },
    { ...job("mixed", 3600, 3601, 3900), run_attempt: 1 },
    { ...job("1/3", 3605, 3608, 3710), run_attempt: 2 },
  ];
  const summary = renderTiming({ run: rerun, jobs, platform: "macos" });
  assert.ok(summary.includes("Rerun started " + rerun.run_started_at));
  assert.ok(summary.includes("**1m 50s** through macos (1/3)"));
  assert.doesNotMatch(summary, /old|mixed/);
  assert.match(renderTiming({ run: rerun, jobs, platform: "windows" }), /No matrix job data/);
});

test("TS fallback restores and Node compilation have independent samples", () => {
  const jobs = [
    job("build", 5, 8, 45, [step("Cache npm=true cargo=- ts=partial node=-", 9, 10)]),
    job("1/3", 5, 8, 35, [step("Cache npm=true cargo=- ts=- node=true", 9, 10)]),
  ];
  assert.ok(renderTiming({ run, jobs, platform: "macos" }).includes("TS 0/1 (0%) + 1 fallback · Node compile 1/1 (100%)"));
});

test("incomplete metadata never produces a misleading elapsed time", () => {
  const jobs = [job("native", 10, 12, 50), { name: "macos (build)", status: "queued", started_at: null }];
  const summary = renderTiming({ run, jobs, platform: "macos" });
  assert.ok(summary.includes("macos (build) | queued | — | — | —"));
  assert.doesNotMatch(summary, /through|NaN|undefined/);
  assert.match(renderTiming({ platform: "windows" }), /No matrix job data/);
  assert.match(renderTiming({ run: { run_attempt: 2 }, jobs, platform: "macos" }), /timestamps are unavailable/);
});

test("a job cancelled in queue has no execution, unobserved cache values are not misses", () => {
  const jobs = [
    { ...job("native", 5, 5, 905), conclusion: "cancelled" },
    { ...job("build", 5, 5, 910), conclusion: "skipped" },
    job("2/3", 5, 4, 70, [
      step("Cache npm=false cargo=false ts=false", 6, 7, "skipped"),
      step("Cache npm=? cargo=- ts=-", 7, 8),
      step("<test>\n|", 10, 60),
    ]),
  ];
  const summary = renderTiming({ run, jobs, platform: "macos" });
  assert.ok(summary.includes("macos (native) | cancelled | 15m 0s | — | —"));
  assert.ok(summary.includes("macos (build) | skipped | — | —"));
  assert.ok(summary.includes("npm — · Cargo — · TS —"));
  assert.doesNotMatch(summary, /NaN|<test>|-1m/);
});

test("metadata uses only the requested attempt and errors are non-blocking", async () => {
  const requests = [];
  const warnings = [];
  const core = { warning: message => warnings.push(message), summary: {
    addRaw(text) { this.text = text; return this; },
    write() { this.written = true; },
  } };
  const context = { repo: { owner: "test", repo: "Keyline" }, runId: 42, runAttempt: 2 };
  const github = { async request(route, params) {
    requests.push([route, params]);
    return { data: route.endsWith("/jobs") ? { jobs: [] } : run };
  } };
  await reportTiming({ github, context, core, platform: "windows" });
  assert.equal(requests.length, 2);
  for (const [route, params] of requests) {
    assert.match(route, /^GET .*\/runs\/\{run_id\}\/attempts\/\{attempt_number\}(\/jobs)?$/);
    assert.equal(params.run_id, 42);
    assert.equal(params.attempt_number, 2);
    assert.ok(params.request.signal instanceof AbortSignal);
  }
  assert.match(core.summary.text, /Windows CI · attempt 2/);
  assert.ok(core.summary.written);
  assert.deepEqual(warnings, []);
  github.request = async () => { throw new Error("private detail"); };
  await reportTiming({ github, context, core, platform: "windows" });
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /private detail/);
});
