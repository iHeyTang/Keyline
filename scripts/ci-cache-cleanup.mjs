import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repo = "iHeyTang/Keyline";
const positiveId = id => Number.isSafeInteger(id) && id > 0;

function api(path, method = "GET") {
  const args = ["api", "--hostname", "github.com", "--method", method, `repos/${repo}/${path}`];
  if (method === "GET") args.push("--paginate", "--slurp");
  const result = execFileSync("gh", args, {
    encoding: "utf8", stdio: "pipe", timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
  });
  if (method === "GET") return JSON.parse(result);
}

function busy(request, runId) {
  // A run may still be using a ref after it disappears, including a fork's PR.
  for (const status of ["in_progress", "queued", "waiting", "pending", "requested"]) {
    const [page] = request(`actions/runs?status=${status}&per_page=2`);
    if (page.total_count === 0) continue;
    if (page.total_count !== 1 || !positiveId(runId) || page.workflow_runs[0].id !== runId) return true;
  }
  return false;
}

export function cleanup({ request = api, defaultBranch = "main", runId, dryRun = true } = {}) {
  const pages = request("actions/caches?sort=created_at&direction=asc&per_page=100");
  const caches = pages.flatMap(page => page.actions_caches);
  assert.equal(caches.length, pages[0].total_count, "Incomplete cache listing");
  assert.equal(new Set(caches.map(cache => cache.id)).size, caches.length, "Duplicate cache IDs");
  const branches = new Set(request("branches?per_page=100").flat().map(branch => branch.name));
  assert(branches.has(defaultBranch) && [...branches].every(name => typeof name === "string" && name),
    "Invalid branch listing");
  const closed = new Map();
  const candidates = caches.filter(({ id, ref, size_in_bytes: bytes }) => {
    assert(positiveId(id) && Number.isSafeInteger(bytes) && bytes >= 0 && typeof ref === "string");
    const branch = /^refs\/heads\/(.+)$/.exec(ref)?.[1];
    if (branch) return branch !== "main" && branch !== "dev" && !branches.has(branch);
    const number = Number(/^refs\/pull\/([1-9]\d*)\/merge$/.exec(ref)?.[1]);
    if (!positiveId(number)) return false;
    if (!closed.has(number)) {
      const [pr] = request(`pulls/${number}`);
      assert.equal(pr.number, number, "Unexpected PR");
      closed.set(number, pr.state === "closed");
    }
    return closed.get(number);
  });

  // Finish all reads before deleting. Never delete by key: refs can share a key.
  const skipped = candidates.length > 0 && busy(request, runId);
  const result = { dryRun, skipped, scanned: caches.length, candidates: candidates.map(c => c.id),
    candidateBytes: candidates.reduce((sum, c) => sum + c.size_in_bytes, 0),
    deleted: [], deletedBytes: 0, failed: [] };
  if (dryRun || skipped) return result;
  for (const cache of candidates) {
    try {
      request(`actions/caches/${cache.id}`, "DELETE");
      result.deleted.push(cache.id);
      result.deletedBytes += cache.size_in_bytes;
    } catch {
      result.failed.push(cache.id);
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY, GITHUB_REF, GITHUB_RUN_ID, DEFAULT_BRANCH, APPLY, GITHUB_STEP_SUMMARY } = process.env;
  if (APPLY === "true") {
    assert(GITHUB_REPOSITORY === repo && DEFAULT_BRANCH && GITHUB_REF === `refs/heads/${DEFAULT_BRANCH}`);
  }
  const result = cleanup({ defaultBranch: DEFAULT_BRANCH, runId: Number(GITHUB_RUN_ID), dryRun: APPLY !== "true" });
  console.log(JSON.stringify(result));
  const message = [
    `### CI cache cleanup${result.dryRun ? " (dry run)" : ""}`,
    result.skipped ? "Skipped because other workflow runs are active." : "",
    `Scanned ${result.scanned}. Eligible ${result.candidates.length} (${result.candidateBytes} bytes).`,
    `Deleted ${result.deleted.length} (${result.deletedBytes} bytes). Failed ${result.failed.length}.`,
  ].join("\n\n");
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, message + "\n");
  if (result.failed.length) process.exitCode = 1;
}
