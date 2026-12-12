import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  capturePreTurnSnapshot,
  finalizeTurnSnapshot,
  listTaskSnapshots,
  rollbackTaskSnapshot,
} from "./workspace-snapshots.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("workspace turn snapshots: captures create/modify/delete, prunes untouched files, and supports undoable rollback", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-snap-"));
  try {
    const dataDir = join(root, "data");
    const workDir = join(root, "work");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(join(workDir, "docs"), { recursive: true });
    writeFileSync(join(workDir, "untouched.txt"), "keep me intact", "utf8");
    writeFileSync(join(workDir, "docs/report.md"), "# Draft v1\n", "utf8");
    writeFileSync(join(workDir, "obsolete.txt"), "delete me in turn", "utf8");

    const pending = capturePreTurnSnapshot({
      dataDir,
      taskId: "task-1",
      runId: "run-1",
      workspacePath: workDir,
      label: "整理项目报告",
    });
    assert.ok(pending);

    // Simulate agent modifying, creating, and deleting files
    writeFileSync(join(workDir, "docs/report.md"), "# Draft v2 - rewritten!\n", "utf8");
    mkdirSync(join(workDir, "generated"), { recursive: true });
    writeFileSync(join(workDir, "generated/extra.md"), "brand new file", "utf8");
    rmSync(join(workDir, "obsolete.txt"));

    const snap = finalizeTurnSnapshot(pending);
    assert.ok(snap);
    assert.deepEqual(snap.created, ["generated/extra.md"]);
    assert.deepEqual(snap.modified, ["docs/report.md"]);
    assert.deepEqual(snap.deleted, ["obsolete.txt"]);

    // Untouched file should have been pruned from the snapshot backup dir
    assert.equal(existsSync(join(pending.filesDir, "untouched.txt")), false);
    assert.equal(existsSync(join(pending.filesDir, "docs/report.md")), true);
    assert.equal(existsSync(join(pending.filesDir, "obsolete.txt")), true);

    const listed = listTaskSnapshots(dataDir, "task-1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "run-1");

    // Rollback to pre-turn state
    const rolled = rollbackTaskSnapshot(dataDir, "task-1", "run-1");
    assert.deepEqual(rolled.removedFiles, ["generated/extra.md"]);
    assert.deepEqual(rolled.restoredFiles.sort(), ["docs/report.md", "obsolete.txt"]);
    assert.ok(rolled.safetySnapshotId);

    assert.equal(readFileSync(join(workDir, "docs/report.md"), "utf8"), "# Draft v1\n");
    assert.equal(readFileSync(join(workDir, "obsolete.txt"), "utf8"), "delete me in turn");
    assert.equal(existsSync(join(workDir, "generated/extra.md")), false);
    assert.equal(existsSync(join(workDir, "generated")), false);

    // Undo the rollback using the auto-captured safety snapshot
    const undone = rollbackTaskSnapshot(dataDir, "task-1", rolled.safetySnapshotId);
    assert.equal(undone.skippedPaths.length, 0);
    assert.equal(readFileSync(join(workDir, "docs/report.md"), "utf8"), "# Draft v2 - rewritten!\n");
    assert.equal(readFileSync(join(workDir, "generated/extra.md"), "utf8"), "brand new file");
    assert.equal(existsSync(join(workDir, "obsolete.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace turn snapshots: no-op turns leave zero disk footprint", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-snap-noop-"));
  try {
    const dataDir = join(root, "data");
    const workDir = join(root, "work");
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, "note.txt"), "same", "utf8");

    const pending = capturePreTurnSnapshot({
      dataDir,
      taskId: "task-noop",
      runId: "run-noop",
      workspacePath: workDir,
    });
    assert.ok(pending);
    const snap = finalizeTurnSnapshot(pending);
    assert.equal(snap, null);
    assert.equal(existsSync(pending.snapshotDir), false);
    assert.deepEqual(listTaskSnapshots(dataDir, "task-noop"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace turn snapshots: exposed via AgentEngine matter_list_snapshots and matter_rollback_snapshot RPCs", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-snap-rpc-"));
  const dataDir = join(root, "data");
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "plan.txt"), "before", "utf8");

  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, () => {});
  try {
    const pending = capturePreTurnSnapshot({
      dataDir,
      taskId: "matter-rpc-1",
      runId: "run-rpc-1",
      workspacePath: workDir,
      label: "修改计划文档",
    });
    writeFileSync(join(workDir, "plan.txt"), "after", "utf8");
    finalizeTurnSnapshot(pending);

    const listed = await engine.handle("matter_list_snapshots", { taskId: "matter-rpc-1" });
    assert.equal(Array.isArray(listed), true);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].modified[0], "plan.txt");

    const res = await engine.handle("matter_rollback_snapshot", {
      taskId: "matter-rpc-1",
      snapshotId: "run-rpc-1",
    });
    assert.equal(res.restoredFiles[0], "plan.txt");
    assert.equal(readFileSync(join(workDir, "plan.txt"), "utf8"), "before");
  } finally {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
