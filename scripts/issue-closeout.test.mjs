import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { planIssueCloseout } from "./issue-closeout.mjs";
import { createCloseoutSimulation } from "./issue-closeout-simulation.mjs";

const fixture = new URL("./fixtures/issue-closeout-keyline-1-3.json", import.meta.url);
const repoUrl = "https://github.com/iHeyTang/Keyline";
const tag = "v0.4.1";
const asset = "Keyline_aarch64.dmg";
const assetUrl = `${repoUrl}/releases/download/${tag}/${asset}`;
const manifest = () => JSON.parse(readFileSync(fixture, "utf8"));

function readersFor(delivery, overrides = {}) {
  const issues = new Map(delivery.issues.map(({ number, id }) => [`/issues/${number}`, {
    number, id, state: "open", comments: 0, html_url: `${repoUrl}/issues/${number}`,
  }]));
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-12-22T00:00:00Z",
    assets: [{ name: asset, state: "uploaded", size: 42, browser_download_url: assetUrl }],
  };
  return {
    getGitHub(path) {
      if (path === "") return { full_name: delivery.repo, private: false, default_branch: "main" };
      if (path === "/git/ref/heads/main") return { object: { type: "commit", sha: delivery.mainCommit } };
      if (path === "/releases?per_page=100") return overrides.releases ?? [];
      if (path === `/git/ref/tags/${tag}`) {
        return { object: { type: "tag", sha: "f".repeat(40) } };
      }
      if (path === `/git/tags/${"f".repeat(40)}`) {
        return { object: { type: "commit", sha: overrides.releaseCommit ?? delivery.mainCommit } };
      }
      if (path.endsWith("/timeline?per_page=100")) return overrides.timeline ?? [];
      if (overrides.issues?.[path] instanceof Error) throw overrides.issues[path];
      if (issues.has(path)) return { ...issues.get(path), ...overrides.issues?.[path] };
      throw new Error(`Unexpected GitHub path: ${path}`);
    },
    isAncestor: (left, right) => overrides.isAncestor?.(left, right) ?? true,
    tree: (sha) => overrides.tree?.(sha) ?? "same tree",
    changedPaths(sha) {
      if (sha === delivery.mainCommit) return delivery.issues.flatMap(({ devCommits }) => devCommits);
      return [sha];
    },
    pathsMatch: (left, right, paths) => overrides.pathsMatch?.(left, right, paths) ?? true,
    release,
  };
}

function accepted(record, delivery = { kind: "source" }) {
  record.acceptance = { status: "passed", detail: "通过实际用户路径验收。" };
  record.delivery = delivery;
  record.approvedAt = "2026-12-22T00:00:00Z";
}

test("#1–#3 share the public squash and all remain blocked by real acceptance, release, and approval", () => {
  const input = manifest();
  const report = planIssueCloseout(input, readersFor(input));
  assert.equal(report.mode, "read-only");
  assert.equal(report.publishedReleases, 0);
  assert.deepEqual(report.issues.map((issue) => [issue.number, issue.included, issue.status, issue.reply]),
    [[1, true, "blocked", null], [2, true, "blocked", null], [3, true, "blocked", null]]);
  for (const issue of report.issues) {
    assert.deepEqual(issue.blockers, ["acceptance_pending", "release_unverified", "approval_missing"]);
  }
  assert.equal(new Set(report.issues.map((issue) => issue.marker)).size, 3);
});

test("#1–#3 stay open in simulation until a single issue becomes eligible", async () => {
  const input = manifest();
  const readers = readersFor(input);
  const initial = planIssueCloseout(input, readers);
  const simulation = createCloseoutSimulation({
    actorId: "closeout-bot",
    issues: initial.issues.map(({ number, id, state }) => ({ number, id, state })),
  });
  for (const candidate of initial.issues) assert.equal((await simulation.run(candidate)).status, "skipped");
  accepted(input.issues[1]);
  const next = planIssueCloseout(input, readers);
  const outcomes = await Promise.all(next.issues.map((candidate) => simulation.run(candidate)));
  assert.deepEqual(outcomes.map(({ status }) => status), ["skipped", "closed", "skipped"]);
  assert.deepEqual(next.issues.map(({ number }) => simulation.inspect(number).state), ["OPEN", "CLOSED", "OPEN"]);
  assert.equal(simulation.inspect(2).comments[0].body, next.issues[1].reply);
});

test("validates the public squash against the verified tree before reading Issues", () => {
  const input = manifest();
  assert.throws(() => planIssueCloseout(input, readersFor(input, { tree: (sha) => sha })), /source tree differs/);
  assert.throws(() => planIssueCloseout(input, readersFor(input, { isAncestor: () => false })), /not on public main/);
});

test("a PR, a changed issue ID, or a failed Issue read cannot suppress a valid sibling", () => {
  const input = manifest();
  for (const issue of input.issues) accepted(issue);
  const report = planIssueCloseout(input, readersFor(input, { issues: {
    "/issues/1": { pull_request: {} },
    "/issues/2": { id: 17 },
  } }));
  assert.deepEqual(report.issues.map((issue) => issue.status), ["blocked", "blocked", "ready"]);
  assert.deepEqual(report.issues[0].blockers, ["issue_identity_mismatch"]);
  assert.deepEqual(report.issues[1].blockers, ["issue_identity_mismatch"]);
  assert.match(report.issues[2].reply, /公开源码/);
  const failedRead = planIssueCloseout(input, readersFor(input, { issues: { "/issues/1": new Error("missing Issue") } }));
  assert.deepEqual(failedRead.issues.map((issue) => issue.status), ["error", "ready", "ready"]);
});

test("requires a public platform asset and a tag containing the verified fix", () => {
  const input = manifest();
  accepted(input.issues[0], { kind: "release", tag, asset });
  const { release } = readersFor(input);
  for (const unavailable of [{ ...release, draft: true }, { ...release, prerelease: true }, { ...release, assets: [] }]) {
    const report = planIssueCloseout(input, readersFor(input, { releases: [unavailable] }));
    assert.deepEqual(report.issues[0].blockers, ["release_unverified"]);
  }
  const staleCommit = "e".repeat(40);
  const stale = planIssueCloseout(input, readersFor(input, {
    releases: [release],
    releaseCommit: staleCommit,
    isAncestor: (_left, right) => right !== staleCommit,
  }));
  assert.deepEqual(stale.issues[0].blockers, ["release_unverified"]);
  const ready = planIssueCloseout(input, readersFor(input, { releases: [release] })).issues[0];
  assert.equal(ready.status, "ready");
  assert.ok(ready.reply.includes(assetUrl) && ready.reply.includes(input.mainCommit));
});

test("a changed fix on main or new Issue activity after approval blocks the candidate", () => {
  const input = manifest();
  for (const record of input.issues) accepted(record);
  const report = planIssueCloseout(input, readersFor(input, {
    pathsMatch: (_left, _right, paths) => !paths.includes(input.issues[0].devCommits[0]),
    timeline: [{ event: "reopened", created_at: "2026-12-22T00:01:00Z" }],
  }));
  assert.equal(report.issues[0].included, true);
  assert.equal(report.issues[0].matchesCurrentMain, false);
  assert.deepEqual(report.issues[0].blockers, ["public_fix_paths_changed"]);
  assert.deepEqual(report.issues[1].blockers, ["issue_changed_since_approval"]);
});

test("drafts from accepted evidence while waiting for explicit approval", () => {
  const input = manifest();
  accepted(input.issues[0]);
  delete input.issues[0].approvedAt;
  const issue = planIssueCloseout(input, readersFor(input)).issues[0];
  assert.deepEqual(issue.blockers, ["approval_missing"]);
  assert.ok(issue.reply.endsWith(issue.marker));
});

test("rejects a different repository and duplicate stable IDs before any read", () => {
  const input = manifest();
  assert.throws(() => planIssueCloseout({ ...input, repo: "other/Keyline" }, {}), /Expected a Keyline/);
  input.issues[1].id = input.issues[0].id;
  assert.throws(() => planIssueCloseout(input, {}), /duplicate Issue/);
});

test("the CLI has no apply mode", () => {
  const script = fileURLToPath(new URL("./issue-closeout.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--apply"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /read-only/);
});
