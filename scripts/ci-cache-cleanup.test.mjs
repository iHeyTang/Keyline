import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { cleanup } from "./ci-cache-cleanup.mjs";

function fixture({ busy, fail, missingBranch, badCacheList, inaccessiblePr } = {}) {
  const refs = [
    "refs/heads/main", "refs/heads/dev", "refs/heads/feat/live", "refs/heads/feat/gone",
    "refs/pull/2/merge", "refs/pull/3/merge", "refs/pull/3/head", "refs/tags/v1", "refs/pull/3/merge",
  ];
  const caches = refs.map((ref, i) => ({ id: i + 1, ref, key: "shared", size_in_bytes: 100 * (i + 1) }));
  const deletes = [];
  function request(path, method) {
    if (method === "DELETE") {
      deletes.push(path);
      if (path === fail) throw new Error("Request failed");
      return;
    }
    if (path.startsWith("actions/caches?")) {
      return [caches.slice(0, 5), caches.slice(5)].map(actions_caches => ({
        total_count: badCacheList ? caches.length + 1 : caches.length, actions_caches,
      }));
    }
    if (path.startsWith("branches?")) return [[{ name: "feat/live" }], missingBranch ? [] : [{ name: "main" }]];
    if (path === "pulls/2") return [{ number: 2, state: "open" }];
    if (path === "pulls/3" && !inaccessiblePr) return [{ number: 3, state: "closed" }];
    if (path.startsWith("actions/runs?")) {
      const status = new URLSearchParams(path.split("?")[1]).get("status");
      const workflow_runs = status === "in_progress" ? [{ id: 42 }] : [];
      if (status === busy) workflow_runs.push({ id: 43 });
      return [{ total_count: workflow_runs.length, workflow_runs }];
    }
    throw new Error("Unexpected or unavailable API " + path);
  }
  return { deletes, run: (dryRun) => cleanup({ request, runId: 42, dryRun }) };
}

test("default preview checks all pages and keeps live, protected, open PR, tag and unknown refs", () => {
  const { run, deletes } = fixture();
  assert.deepEqual(run(), {
    dryRun: true, skipped: false, scanned: 9, candidates: [4, 6, 9], candidateBytes: 1900,
    deleted: [], deletedBytes: 0, failed: [],
  });
  assert.deepEqual(deletes, []);
});

test("delete only by exact ID and account for successful deletes separately", () => {
  const { run, deletes } = fixture({ fail: "actions/caches/6" });
  const result = run(false);
  assert.deepEqual(deletes, ["actions/caches/4", "actions/caches/6", "actions/caches/9"]);
  assert.deepEqual(result.deleted, [4, 9]);
  assert.deepEqual(result.failed, [6]);
  assert.equal(result.deletedBytes, 1300);
});

test("skip when any other run is active, and abort on incomplete reads", () => {
  for (const busy of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    const { run, deletes } = fixture({ busy });
    assert.equal(run(false).skipped, true);
    assert.deepEqual(deletes, []);
  }
  for (const fault of ["missingBranch", "badCacheList", "inaccessiblePr"]) {
    const { run, deletes } = fixture({ [fault]: true });
    assert.throws(() => run(false));
    assert.deepEqual(deletes, []);
  }
});

test("privileged cleanup runs only on the default branch, with manual preview as default", () => {
  const workflow = parse(readFileSync(new URL("../.github/workflows/ci-cache-cleanup.yml", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(workflow.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  const job = workflow.jobs.cleanup;
  assert.match(job.if, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.deepEqual(job.permissions, { actions: "write", contents: "read", "pull-requests": "read" });
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.deepEqual(job.steps.filter(step => step.run).map(step => step.run), ["node scripts/ci-cache-cleanup.mjs"]);
});
