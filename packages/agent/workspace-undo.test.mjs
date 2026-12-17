import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspaceUndoSnapshot,
  listWorkspaceUndoSnapshots,
  restoreWorkspaceUndoSnapshot,
} from "./workspace-undo.ts";

test("createWorkspaceUndoSnapshot and restoreWorkspaceUndoSnapshot cleanly revert modified, added, and deleted files", () => {
  const root = mkdtempSync(join(tmpdir(), "kl-undo-test-"));
  const stateDir = join(root, "state");
  const targetDir = join(root, "project");
  mkdirSync(join(targetDir, "docs"), { recursive: true });

  try {
    writeFileSync(join(targetDir, "README.md"), "original readme\n");
    writeFileSync(join(targetDir, "docs", "old.md"), "to be deleted\n");

    const snap = createWorkspaceUndoSnapshot({
      stateDir,
      taskId: "task-undo-1",
      targetDir,
      relPaths: ["README.md", "docs/old.md", "docs/new.md"],
      label: "应用 3 个文件改动前的快照",
    });

    assert.equal(snap.files.length, 3);
    assert.equal(listWorkspaceUndoSnapshots(stateDir, "task-undo-1").length, 1);

    // Simulate apply: overwrite README.md, delete docs/old.md, create docs/new.md
    writeFileSync(join(targetDir, "README.md"), "modified by agent\n");
    unlinkSync(join(targetDir, "docs", "old.md"));
    writeFileSync(join(targetDir, "docs", "new.md"), "newly created by agent\n");

    const restored = restoreWorkspaceUndoSnapshot(stateDir, "task-undo-1", snap.id);
    assert.deepEqual(restored.restoredFiles.sort(), ["README.md", "docs/old.md"]);
    assert.deepEqual(restored.removedFiles, ["docs/new.md"]);

    assert.equal(readFileSync(join(targetDir, "README.md"), "utf8"), "original readme\n");
    assert.equal(readFileSync(join(targetDir, "docs", "old.md"), "utf8"), "to be deleted\n");
    assert.equal(existsSync(join(targetDir, "docs", "new.md")), false);

    // Restored snapshot is hidden from active list and rejects double restore
    assert.equal(listWorkspaceUndoSnapshots(stateDir, "task-undo-1").length, 0);
    assert.throws(() => restoreWorkspaceUndoSnapshot(stateDir, "task-undo-1", snap.id), /已经被撤销/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createWorkspaceUndoSnapshot rejects path traversal outside targetDir", () => {
  const root = mkdtempSync(join(tmpdir(), "kl-undo-sec-"));
  const stateDir = join(root, "state");
  const targetDir = join(root, "project");
  mkdirSync(targetDir, { recursive: true });

  try {
    assert.throws(
      () => createWorkspaceUndoSnapshot({
        stateDir,
        taskId: "task-sec",
        targetDir,
        relPaths: ["../escape.txt"],
      }),
      /上级目录跳转/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
