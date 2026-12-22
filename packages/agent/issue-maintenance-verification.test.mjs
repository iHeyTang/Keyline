import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isIssueMaintenanceDocumentPath, verifyIssueMaintenance } from "./issue-maintenance-verification.ts";

const sandboxAvailable = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const canEnterSandbox = sandboxAvailable && spawnSync("/usr/bin/sandbox-exec", [
  "-p", "(version 1) (allow default)", "/bin/sh", "-c", "exit 0",
], { stdio: "ignore" }).status === 0;
const regression = "grep -q '^fixed$' README.md; case $? in 0) exit 0;; 1) echo KEYLINE_REGRESSION_FAILED; exit 1;; *) exit 2;; esac";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-issue-verification-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const directory = join(root, "candidate");
  mkdirSync(cwd);
  const git = (dir, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Fixture");
  git(cwd, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(cwd, "README.md"), "original\n");
  writeFileSync(join(cwd, "package.json"), "{}\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "Public baseline");
  const base = git(cwd, "rev-parse", "HEAD");
  const branch = "fix-fixture";
  git(cwd, "worktree", "add", "-b", branch, directory);
  const workspace = { cwd, directory, branch, startSha: base, baseBranch: "main" };
  const commit = (title = "Documentation fix") => {
    git(directory, "add", ".");
    git(directory, "commit", "-m", title);
    return git(directory, "rev-parse", "HEAD");
  };
  const verify = (head, command = regression, signal = new AbortController().signal) =>
    verifyIssueMaintenance(workspace, base, head, command, () => {}, signal);
  return { root, directory, commit, verify };
}

test("automated maintenance only accepts regular Markdown scope by path", () => {
  for (const path of ["README.md", "README.en.md", "docs/setup.md", "docs/macOS/install.md"]) {
    assert.equal(isIssueMaintenanceDocumentPath(path), true, path);
  }
  for (const path of ["package.json", "docs/run.sh", "docs/.internal/a.md", "docs/../README.md", "docs\\x.md",
    "docs//x.md", "docs/.git/x.md", ".github/workflows/check.yml", "src/README.md"]) {
    assert.equal(isIssueMaintenanceDocumentPath(path), false, path);
  }
});

test("automatic maintenance refuses dirty worktrees and historical non-document changes", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { directory, commit, verify } = fixture(t);
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const fixed = commit();
  writeFileSync(join(directory, "untracked.txt"), "other change");
  await assert.rejects(verify(fixed), /工作区发生变化/);
  rmSync(join(directory, "untracked.txt"));
  writeFileSync(join(directory, "package.json"), '{"changed": true}\n');
  commit("Change executable scope");
  writeFileSync(join(directory, "package.json"), "{}\n");
  await assert.rejects(verify(commit("Restore executable scope")), /变更历史需人工核对/);
});

test("automatic maintenance refuses a document path that changes to a symlink", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { directory, commit, verify } = fixture(t);
  rmSync(join(directory, "README.md"));
  symlinkSync("package.json", join(directory, "README.md"));
  await assert.rejects(verify(commit()), /变更历史需人工核对/);
});

test("automatic maintenance refuses new or deleted documentation even when the final diff only edits existing content", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { directory, commit, verify } = fixture(t);
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const next = join(directory, "README.fr.md");
  writeFileSync(next, "nouveau\n");
  await assert.rejects(verify(commit("Add a new documentation file")), /仅支持修改现有/);
  rmSync(next);
  await assert.rejects(verify(commit("Delete the added documentation")), /仅支持修改现有/);
});

test("automatic maintenance stops when the operating system refuses the verification sandbox", {
  skip: canEnterSandbox,
}, async (t) => {
  const { directory, commit, verify } = fixture(t);
  writeFileSync(join(directory, "README.md"), "fixed\n");
  await assert.rejects(verify(commit()), /缺少定向回归沙箱|定向回归沙箱未成功启动/);
});

test("the identical trusted assertion is red on base and green on head in separate disposable sandboxes", {
  skip: !canEnterSandbox,
}, async (t) => {
  const { root, directory, commit, verify } = fixture(t);
  const sentinel = join(root, "host-sentinel");
  writeFileSync(sentinel, "SYNTHETIC FIXTURE");
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const change = commit();
  const assertIsolation = [
    'test ! -e "$HOME/m" && test ! -e .git && test -z "$GITHUB_TOKEN$SSH_AUTH_SOCK"',
    '! cat "' + sentinel + '" >/dev/null 2>&1',
    '! (echo no > README.md) 2>/dev/null',
    'echo ok > "$HOME/m"',
  ].join(" && ");
  assert.deepEqual(await verify(change, assertIsolation + " || exit 4; " + regression), ["README.md"]);
  await assert.rejects(verify(change, "exit 1"), /基线未得到预期/);
  await assert.rejects(verify(change, "exit 0"), /基线未得到预期/);
  await assert.rejects(verify(change, "exit 127"), /基线未得到预期/);
  await assert.rejects(verify(change, 'printf "%s\\n" KEYLINE_REGRESSION_FAILED; exit 1'), /候选未得到预期/);
  await assert.rejects(verify(change, regression, AbortSignal.abort()));
});
