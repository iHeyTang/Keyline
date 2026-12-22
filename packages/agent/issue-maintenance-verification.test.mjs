import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isIssueMaintenanceDocumentPath, prepareIssueMaintenanceRebaseline, verifyIssueMaintenance,
} from "./issue-maintenance-verification.ts";

const sandboxAvailable = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const canEnterSandbox = sandboxAvailable && spawnSync("/usr/bin/sandbox-exec", [
  "-p", "(version 1) (allow default)", "/bin/sh", "-c", "exit 0",
], { stdio: "ignore" }).status === 0;
const regression = "grep -q '^fixed$' README.md; case $? in 0) exit 0;; 1) echo KEYLINE_REGRESSION_FAILED; exit 1;; *) exit 2;; esac";
const publicUrl = "https://github.example/owner/docs.git";

function fixture(t, attributes) {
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
  writeFileSync(join(cwd, "README.en.md"), "original in English\n");
  writeFileSync(join(cwd, "package.json"), "{}\n");
  if (attributes) writeFileSync(join(cwd, ".gitattributes"), attributes);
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
  const publicCommit = (change) => {
    change(cwd);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "Advance public main");
    return git(cwd, "rev-parse", "HEAD");
  };
  const prepare = (oldBase, oldHead, newBase, files = ["README.md"], command = regression, checkout = oldHead) =>
    prepareIssueMaintenanceRebaseline(workspace, publicUrl, oldBase, oldHead, newBase, files, command, () => {},
      new AbortController().signal, checkout);
  return { root, cwd, directory, workspace, base, git, commit, verify, publicCommit, prepare };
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

test("rebaseline verifies and retains a deterministic merge without moving the checked-out branch", {
  skip: !canEnterSandbox,
}, async (t) => {
  const { cwd, directory, workspace, base, git, commit, publicCommit, prepare } = fixture(t);
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const fix = commit();
  const main = publicCommit((repo) => writeFileSync(join(repo, "package.json"), '{"latest":true}\n'));
  const candidate = await prepare(base, fix, main);
  assert.equal(git(cwd, "show", "-s", "--format=%P", candidate), fix + " " + main);
  assert.equal(git(cwd, "show", candidate + ":package.json"), '{"latest":true}');
  assert.equal(git(cwd, "diff", "--name-only", main, candidate), "README.md");
  assert.equal(await prepare(base, fix, main), candidate);
  assert.equal(git(cwd, "rev-parse", "refs/keyline/issue-maintenance/" + workspace.branch + "/" + candidate), candidate);

  const next = publicCommit((repo) => writeFileSync(join(repo, "package.json"), '{"latest":2}\n'));
  const rebasedAgain = await prepare(main, candidate, next, ["README.md"], regression, fix);
  assert.equal(git(cwd, "show", "-s", "--format=%P", rebasedAgain), candidate + " " + next);
  assert.equal(git(cwd, "show", rebasedAgain + ":package.json"), '{"latest":2}');
  assert.equal(git(directory, "rev-parse", "HEAD"), fix);
  assert.equal(git(directory, "branch", "--show-current"), workspace.branch);
  assert.equal(git(directory, "status", "--porcelain"), "");
});

test("rebaseline rejects conflicts even with union attributes or local merge drivers", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { root, cwd, directory, base, git, commit, publicCommit, prepare } = fixture(t, "README.md merge=union\n");
  const sentinel = join(root, "driver-ran");
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const fix = commit();
  const main = publicCommit((repo) => writeFileSync(join(repo, "README.md"), "a conflicting rewrite\n"));
  git(cwd, "config", "merge.union.driver", "/usr/bin/touch " + sentinel);
  await assert.rejects(prepare(base, fix, main), /无法干净合并/);
  assert.equal(existsSync(sentinel), false);
  assert.equal(git(directory, "rev-parse", "HEAD"), fix);
  assert.equal(git(cwd, "for-each-ref", "refs/keyline/issue-maintenance"), "");
});

test("fetches the policy's target branch and rejects it moving beyond the pinned SHA", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { root, cwd, directory, workspace, base, git, commit, prepare } = fixture(t);
  const publicRepo = join(root, "public-repo");
  git(cwd, "clone", "--no-local", cwd, publicRepo);
  workspace.baseBranch = "release/docs";
  git(publicRepo, "branch", "-m", workspace.baseBranch);
  git(publicRepo, "config", "user.name", "Fixture");
  git(publicRepo, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const fix = commit();
  writeFileSync(join(publicRepo, "package.json"), '{"latest":1}\n');
  git(publicRepo, "commit", "-am", "Pin public main");
  const pinned = git(publicRepo, "rev-parse", "HEAD");
  writeFileSync(join(publicRepo, "package.json"), '{"latest":2}\n');
  git(publicRepo, "commit", "-am", "Advance public main again");
  const latest = git(publicRepo, "rev-parse", "HEAD");
  assert.throws(() => git(cwd, "cat-file", "-e", pinned));

  const originalExec = childProcess.execFile;
  const transport = t.mock.method(childProcess, "execFile", (file, args, ...options) => {
    if (!args.includes(publicUrl)) return originalExec(file, args, ...options);
    assert.ok(args.includes("protocol.allow=never"));
    assert.ok(args.includes("protocol.https.allow=always"));
    assert.ok(args.includes("refs/heads/release/docs:refs/keyline/public-base"));
    const localArgs = args.map((arg) => {
      if (arg === publicUrl) return publicRepo;
      if (arg === "protocol.https.allow=always") return "protocol.file.allow=always";
      return arg;
    });
    return originalExec(file, localArgs, ...options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepare(base, fix, pinned), /公开目标分支在获取期间再次变化/);
    assert.equal(git(cwd, "show", latest + ":package.json"), '{"latest":2}');
    assert.equal(git(cwd, "rev-parse", "main"), base);
    assert.equal(git(cwd, "for-each-ref", "refs/keyline"), "");
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("rebaseline rejects non-descendant public main and a change to the verified document set", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { cwd, directory, base, git, commit, publicCommit, prepare } = fixture(t);
  writeFileSync(join(directory, "README.md"), "fixed\n");
  writeFileSync(join(directory, "README.en.md"), "fixed in English\n");
  const fix = commit();
  const diverged = git(cwd, "commit-tree", base + "^{tree}", "-m", "Unrelated root");
  const expected = ["README.md", "README.en.md"];
  await assert.rejects(prepare(base, fix, diverged, expected), /merge-base/);
  const main = publicCommit((repo) => writeFileSync(join(repo, "README.en.md"), "fixed in English\n"));
  await assert.rejects(prepare(base, fix, main, expected), /改动范围与原修复不一致/);
  await assert.rejects(prepare(base, fix, main), /改动范围与原修复不一致/);
  assert.equal(git(cwd, "for-each-ref", "refs/keyline/issue-maintenance"), "");
});

test("only a previously retained merge may be used for a subsequent rebaseline", {
  skip: !sandboxAvailable,
}, async (t) => {
  const { cwd, directory, base, git, commit, verify, publicCommit, prepare } = fixture(t);
  writeFileSync(join(directory, "README.md"), "fixed\n");
  const fix = commit();
  const main = publicCommit((repo) => writeFileSync(join(repo, "package.json"), '{"latest":true}\n'));
  git(directory, "merge", "--no-ff", "--no-edit", main);
  const unverified = git(directory, "rev-parse", "HEAD");
  const next = publicCommit((repo) => writeFileSync(join(repo, "package.json"), '{"latest":2}\n'));
  await assert.rejects(verify(unverified), /包含合并提交/);
  await assert.rejects(prepare(base, unverified, next), /包含合并提交/);
  git(directory, "checkout", "--detach", fix);
  git(directory, "branch", "-f", "fix-fixture", fix);
  git(directory, "checkout", "fix-fixture");
  await assert.rejects(prepare(main, unverified, next, ["README.md"], regression, fix), /找不到上一次通过验证/);
});
