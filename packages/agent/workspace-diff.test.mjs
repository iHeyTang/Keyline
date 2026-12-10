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
