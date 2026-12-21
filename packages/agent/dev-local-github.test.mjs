import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalGitHub } from "./dev-local-github.ts";
import "./connectors/provider-test-fixture.mjs";
import { PiMcpClient } from "./pi-mcp-client.ts";
import { providers } from "./connectors/provider-runtime.ts";
import {
  prepareDeliveryWorkspace,
  commitDeliveryFiles,
  deliveryCandidate,
  verifyDeliveryCommit,
} from "./delivery-workspace.ts";

const posix = { skip: process.platform === "win32" && "Developer rehearsal requires POSIX and Git" };
function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "Keyline Dev's GitHub ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = createLocalGitHub(root);
  const provider = providers.find((p) => p.meta.platform === "github");
  const { cwd, searchPath } = local;
  const branch = "keyline/issue-42-abcdef123456";
  const run = (op, overrides = {}) =>
    provider.exports.runRepositoryAutomation({
      cwd,
      searchPath,
      op,
      repo: "acme/demo",
      number: 42,
      login: "alice",
      actorId: "101",
      host: "github.invalid",
      branch,
      baseBranch: "main",
      ...overrides,
    });
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "file",
      },
    });
  return { root, local, provider, branch, run, git };
}

test("the pinned provider verifies a local account, labels an Issue and revises the same open PR", posix, async (t) => {
  const path = process.env.PATH;
  const originalFetch = globalThis.fetch;
  const { root, local, provider, branch, run, git } = setup(t);
  const { fetchImpl, cwd, origin } = local;
  const endpoint = { id: "fixture", platform: "github", enabled: true, config: local.endpointConfig };
  const secrets = { githubToken: "fixture-only" };
  const identity = await provider.plugin.verify({ fetchImpl, endpoint, secrets });
  assert.equal(identity.externalActorId, "101");
  assert.equal(identity.externalActorName, "alice");
  const accounts = new provider.accounts({
    fetchImpl,
    store: { getEndpoint: () => endpoint },
    loadSecrets: async () => secrets,
    confirm: () => {},
  });
  const issues = async () => (await accounts.listGitHubIssues({ endpointId: endpoint.id, repo: "acme/demo" })).items;
  assert.deepEqual(
    (await issues()).map((i) => i.number),
    [41],
  );
  local.addIssue();
  assert.deepEqual(
    (await issues()).map((i) => i.number),
    [42, 41],
  );
  await run("label", { labels: ["bug"], allowedLabels: ["bug"] });
  assert.deepEqual((await issues())[0].labels, ["urgent", "bug"]);
  await run("preflight");
  const workspace = { cwd, directory: join(root, "worktree"), branch, baseBranch: "main", localOnly: true };
  const guard = () => {};
  const testCommand = "'" + process.execPath.replaceAll("'", "'\\''") + "' check.cjs";
  async function deliver(expression, prNumber) {
    workspace.startSha = await prepareDeliveryWorkspace(workspace, guard);
    const content = "module.exports = rows => rows.reduce((sum, row) => sum + " + expression + ", 0);\n";
    writeFileSync(join(workspace.directory, "cart.cjs"), content);
    await commitDeliveryFiles(workspace, ["cart.cjs"], 42, guard);
    const candidate = await deliveryCandidate(workspace);
    const headSha = await verifyDeliveryCommit(
      workspace,
      workspace.startSha,
      candidate,
      testCommand,
      guard,
      new AbortController().signal,
    );
    const pr = await run("deliver", { cwd: workspace.directory, headSha, prNumber });
    assert.equal(pr.prNumber, 81);
    assert.equal(pr.prUrl, "https://github.invalid/acme/demo/pull/81");
    assert.equal(pr.headSha, candidate);
    assert.equal(local.verifyHead(branch, headSha), content);
    return headSha;
  }
  const first = await deliver("row.unitCents * (row.quantity ?? 1)");
  local.requestChanges(first);
  const pending = await run("feedback", { prNumber: 81, headSha: first });
  assert.match(pending.summary, /\/keyline fix/);
  workspace.startSha = first;
  const second = await deliver("(row.cancelled ? 0 : row.unitCents * Math.max(0,row.quantity ?? 1))", 81);
  assert.equal((await run("feedback", { prNumber: 81, headSha: second })).feedbackId, undefined);
  assert.throws(() => local.requestChanges(first));
  assert.throws(() => local.verifyHead(branch, first));
  assert.throws(() => local.verifyHead("main", second));
  assert.equal(local.read().pr.state, "OPEN");
  assert.equal(local.read().pushes, 2);
  assert.equal(local.read().created, 1);
  const client = new PiMcpClient({ ...local.mcp, legacySse: false }, cwd, new AbortController().signal);
  t.after(() => client.close());
  const tools = await client.list();
  assert.deepEqual([...tools.keys()], ["pull_status"]);
  assert.equal(tools.get("pull_status").annotations.readOnlyHint, true);
  const response = await client.call("pull_status", {});
  assert.deepEqual(JSON.parse(response.content[0].text), { number: 81, state: "OPEN", head: second });
  await assert.rejects(client.call("pull_status", { other: true }));
  assert.equal(git("remote", "get-url", "origin").trim(), origin);
  const bundle = join(root, "review.bundle");
  writeFileSync(bundle, Buffer.from(local.bundle(branch), "base64"));
  assert.deepEqual(
    git("bundle", "list-heads", bundle).trim().split("\n").sort(),
    [git("rev-parse", "main").trim() + " refs/heads/main", second + " refs/heads/" + branch].sort(),
  );
  assert.equal(process.env.PATH, path);
  assert.equal(globalThis.fetch, originalFetch);
});

test(
  "rehearsal rejects unexpected hosts, writes, changed origin, wrong branch and checkout drift",
  posix,
  async (t) => {
    const { local, branch, run, git } = setup(t);
    const { cwd, fetchImpl, origin, searchPath } = local;
    local.addIssue();
    await assert.rejects(fetchImpl("https://example.invalid/api/v3/user"));
    await assert.rejects(fetchImpl("https://github.invalid/api/v3/user", { method: "POST" }));
    await assert.rejects(run("label", { labels: ["unapproved"], allowedLabels: ["bug"] }));
    await assert.rejects(run("preflight", { host: "other.invalid" }));
    assert.throws(() => local.requestChanges("0".repeat(40)));
    assert.throws(() => local.bundle("main"));
    assert.throws(() =>
      execFileSync(join(searchPath, "gh"), ["pr", "merge", "81", "--repo", "github.invalid/acme/demo"], {
        cwd,
        stdio: "pipe",
      }),
    );
    assert.throws(() => execFileSync(join(searchPath, "git"), ["push", "origin", "main"], { cwd, stdio: "pipe" }));
    git("remote", "set-url", "--push", "origin", join(cwd, "other-bare"));
    await assert.rejects(run("preflight"));
    git("remote", "set-url", "--push", "origin", origin);
    git("switch", "-q", "-c", branch);
    writeFileSync(join(cwd, "other.cjs"), "module.exports = 1;\n");
    git("add", "other.cjs");
    git("commit", "-q", "-m", "unrelated");
    const sha = git("rev-parse", "HEAD").trim();
    git("push", "--quiet", "origin", branch);
    assert.throws(() => local.verifyHead(branch, sha));
    assert.deepEqual(local.read().labels, ["urgent"]);
    assert.equal(local.read().created, 0);
  },
);
