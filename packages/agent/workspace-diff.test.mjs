import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyWorkspaceChanges,
  discardWorkspaceChanges,
  hasMeaningfulWorkspaceChanges,
  inspectWorkspaceDiff,
} from "./workspace-diff.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";

test("inspectWorkspaceDiff detects git worktree edits, ignores .agents/skills, and applies cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-diff-test-"));
  const repoDir = join(root, "repo");
  const worktreesDir = join(root, "worktrees");
  const wtDir = join(worktreesDir, "run-1");
  try {
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@keyline.local"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Keyline Test"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "hello.ts"), "export const greeting = 'hello';\n", "utf8");
    writeFileSync(join(repoDir, "obsolete.txt"), "remove me\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "initial"], { stdio: "ignore" });

    execFileSync("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir, "HEAD"], { stdio: "ignore" });

    // Keyline-managed .agents/skills alone must NOT count as meaningful changes
    mkdirSync(join(wtDir, ".agents", "skills", "demo"), { recursive: true });
    writeFileSync(join(wtDir, ".agents", "skills", "demo", "SKILL.md"), "# Demo", "utf8");
    assert.equal(hasMeaningfulWorkspaceChanges(wtDir), false);

    // Real edits: modify, add, delete
    writeFileSync(join(wtDir, "hello.ts"), "export const greeting = 'hello keyline';\nexport const v = 2;\n", "utf8");
    mkdirSync(join(wtDir, "src"), { recursive: true });
    writeFileSync(join(wtDir, "src", "added.ts"), "export const added = true;\n", "utf8");
    rmSync(join(wtDir, "obsolete.txt"));

    assert.equal(hasMeaningfulWorkspaceChanges(wtDir), true);

    const summary = inspectWorkspaceDiff(wtDir, repoDir);
    assert.equal(summary.isGitWorktree, true);
    assert.equal(summary.canApply, true);
    assert.equal(summary.canDiscard, true);
    assert.equal(summary.files.length, 3);
    const byPath = new Map(summary.files.map((f) => [f.path, f]));
    assert.equal(byPath.get("hello.ts")?.status, "modified");
    assert.equal(byPath.get("src/added.ts")?.status, "added");
    assert.equal(byPath.get("obsolete.txt")?.status, "deleted");
    assert.ok(summary.totalAdditions >= 3);
    assert.ok(summary.totalDeletions >= 2);

    // Apply all 3 changes to original repoDir
    const applied = applyWorkspaceChanges(wtDir, repoDir);
    assert.equal(applied.appliedFiles.length, 3);
    assert.match(readFileSync(join(repoDir, "hello.ts"), "utf8"), /hello keyline/);
    assert.equal(readFileSync(join(repoDir, "src", "added.ts"), "utf8"), "export const added = true;\n");
    assert.equal(existsSync(join(repoDir, "obsolete.txt")), false);
    assert.equal(existsSync(join(repoDir, ".agents", "skills", "demo", "SKILL.md")), false);

    // Discard removes detached worktree cleanly
    const discarded = discardWorkspaceChanges(wtDir, repoDir);
    assert.equal(discarded.discarded, true);
    assert.equal(discarded.removedWorktree, true);
    assert.equal(existsSync(wtDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyWorkspaceChanges detects target conflicts and supports committing cleanly to a new Git branch", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-diff-conflict-"));
  const repoDir = join(root, "repo");
  const wtDir = join(root, "worktrees", "run-conflict");
  try {
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(root, "worktrees"), { recursive: true });
    execFileSync("git", ["-C", repoDir, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@keyline.local"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Keyline Test"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    execFileSync("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir, "HEAD"], { stdio: "ignore" });
    writeFileSync(join(wtDir, "app.ts"), "export const v = 2; // agent\n", "utf8");

    // Simulate user editing app.ts in original repoDir concurrently
    writeFileSync(join(repoDir, "app.ts"), "export const v = 99; // human local edit\n", "utf8");

    // Default apply refuses blind overwrite and reports conflict
    const conflictRes = applyWorkspaceChanges(wtDir, repoDir);
    assert.deepEqual(conflictRes.conflicts, ["app.ts"]);
    assert.equal(conflictRes.appliedFiles.length, 0);
    assert.match(readFileSync(join(repoDir, "app.ts"), "utf8"), /human local edit/);

    // Safe new-branch commit preserves user's dirty working tree while landing agent changes on a real Git branch
    const branchRes = applyWorkspaceChanges(wtDir, repoDir, undefined, { branchName: "feat/agent-safe" });
    assert.equal(branchRes.branchName, "feat/agent-safe");
    assert.ok(branchRes.commitHash);
    assert.deepEqual(branchRes.appliedFiles, ["app.ts"]);
    assert.match(readFileSync(join(repoDir, "app.ts"), "utf8"), /human local edit/);
    const committedContent = execFileSync("git", ["-C", repoDir, "show", "feat/agent-safe:app.ts"], { encoding: "utf8" });
    assert.match(committedContent, /\/\/ agent/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepareExecutionWorkspace snapshots small non-Git directories into isolated_dir instead of leaving empty scratch", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-nongit-iso-"));
  const stateDir = join(root, "state");
  const wsRoot = join(root, "ws");
  const projectDir = join(root, "plain-folder");
  try {
    mkdirSync(join(projectDir, "notes"), { recursive: true });
    writeFileSync(join(projectDir, "notes", "spec.md"), "# Spec\nHello\n", "utf8");

    const prepared = prepareExecutionWorkspace({
      stateDir,
      workspaceDir: wsRoot,
      runId: "run-snap-1",
      policy: "isolated_dir",
      baseCwd: projectDir,
      briefMarkdown: "# Brief",
      attachments: [],
    });
    assert.notEqual(prepared.cwd, projectDir);
    assert.equal(existsSync(join(prepared.cwd, "notes", "spec.md")), true);
    assert.equal(readFileSync(join(prepared.cwd, "notes", "spec.md"), "utf8"), "# Spec\nHello\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectWorkspaceDiff marks standalone isolated scratch and shared git repo as non-applicable and non-discardable", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-diff-scope-"));
  const scratchDir = join(root, "scratch");
  const sharedRepo = join(root, "shared-repo");
  try {
    // 1. Standalone task directory without an external targetDir
    mkdirSync(join(scratchDir, "templates"), { recursive: true });
    writeFileSync(join(scratchDir, "templates", "handoff.md"), "# Handoff\n", "utf8");
    const scratchSummary = inspectWorkspaceDiff(scratchDir, undefined);
    assert.equal(scratchSummary.isGitWorktree, false);
    assert.equal(scratchSummary.canApply, false);
    assert.equal(scratchSummary.canDiscard, false);

    // 2. Shared live Git repository (workspaceDir === targetDir)
    mkdirSync(sharedRepo, { recursive: true });
    execFileSync("git", ["-C", sharedRepo, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", sharedRepo, "config", "user.email", "test@keyline.local"], { stdio: "ignore" });
    execFileSync("git", ["-C", sharedRepo, "config", "user.name", "Keyline Test"], { stdio: "ignore" });
    writeFileSync(join(sharedRepo, "index.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["-C", sharedRepo, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", sharedRepo, "commit", "-m", "init"], { stdio: "ignore" });
    writeFileSync(join(sharedRepo, "index.ts"), "export const a = 2;\n", "utf8");

    const sharedSummary = inspectWorkspaceDiff(sharedRepo, sharedRepo);
    assert.equal(sharedSummary.isGitWorktree, false);
    assert.equal(sharedSummary.canApply, false);
    assert.equal(sharedSummary.canDiscard, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
