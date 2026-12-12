import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

export interface TurnFileSnapshot {
  id: string;
  taskId: string;
  runId: string;
  workspacePath: string;
  createdAt: number;
  label: string;
  kind: "turn" | "pre_rollback";
  created: string[];
  modified: string[];
  deleted: string[];
  skippedCount: number;
  totalCapturedBytes: number;
  truncated: boolean;
}

export interface SnapshotRollbackResult {
  snapshotId: string;
  workspacePath: string;
  restoredFiles: string[];
  removedFiles: string[];
  skippedPaths: string[];
  safetySnapshotId?: string;
}

interface FileRecord {
  relPath: string;
  size: number;
  mtimeMs: number;
  sha1?: string;
  captured: boolean;
}

export interface PendingTurnSnapshot {
  id: string;
  dataDir: string;
  taskId: string;
  runId: string;
  workspacePath: string;
  snapshotDir: string;
  filesDir: string;
  label: string;
  startedAt: number;
  before: Map<string, FileRecord>;
  skippedCount: number;
  totalCapturedBytes: number;
  truncated: boolean;
}

const MAX_SCAN_DEPTH = 10;
const MAX_SCAN_FILES = 2_500;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per file
const MAX_TOTAL_SNAPSHOT_BYTES = 24 * 1024 * 1024; // 24 MiB per turn
const MAX_SNAPSHOTS_PER_TASK = 20;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".keyline-snapshots",
]);

const IGNORED_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
]);

function safeSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return cleaned || "default";
}

function snapshotsTaskDir(dataDir: string, taskId: string): string {
  return join(dataDir, "turn-snapshots", safeSegment(taskId));
}

function isUnsafeSnapshotRoot(workspacePath: string): boolean {
  const resolved = resolve(workspacePath);
  const home = resolve(homedir());
  if (resolved === "/" || resolved === home) return true;
  // Avoid snapshotting top-level system directories
  const parts = resolved.split("/").filter(Boolean);
  if (parts.length <= 1) return true;
  return false;
}

function hashFile(filePath: string): string | undefined {
  try {
    const hash = createHash("sha1");
    hash.update(readFileSync(filePath));
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function safeJoinInside(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) return null;
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, relPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}/`)) {
    return null;
  }
  return resolvedTarget;
}

function walkWorkspaceFiles(
  rootDir: string,
  onFile: (absPath: string, relPath: string, size: number, mtimeMs: number) => boolean | void,
): { truncated: boolean } {
  let visited = 0;
  let truncated = false;

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue;
        walk(join(dir, name), depth + 1);
      } else if (entry.isFile()) {
        if (IGNORED_FILES.has(name) || name.endsWith(".tmp")) continue;
        visited += 1;
        if (visited > MAX_SCAN_FILES) {
          truncated = true;
          return;
        }
        const absPath = join(dir, name);
        try {
          const stat = lstatSync(absPath);
          if (!stat.isFile()) continue;
          const relPath = relative(rootDir, absPath).replace(/\\/g, "/");
          const keepGoing = onFile(absPath, relPath, stat.size, stat.mtimeMs);
          if (keepGoing === false) {
            truncated = true;
            return;
          }
        } catch {
          // Ignore transient files disappearing during scan
        }
      }
    }
  };

  walk(rootDir, 0);
  return { truncated };
}

function removeEmptyParentDirs(startDir: string, stopAtRoot: string): void {
  const rootResolved = resolve(stopAtRoot);
  let current = resolve(startDir);
  while (current !== rootResolved && current.startsWith(`${rootResolved}/`)) {
    try {
      const remaining = readdirSync(current);
      if (remaining.length > 0) break;
      rmSync(current, { recursive: true, force: true });
      current = dirname(current);
    } catch {
      break;
    }
  }
}

function pruneOldSnapshots(dataDir: string, taskId: string): void {
  const all = listTaskSnapshots(dataDir, taskId);
  if (all.length <= MAX_SNAPSHOTS_PER_TASK) return;
  const toDelete = all.slice(MAX_SNAPSHOTS_PER_TASK);
  const taskDir = snapshotsTaskDir(dataDir, taskId);
  for (const snap of toDelete) {
    try {
      rmSync(join(taskDir, safeSegment(snap.id)), { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

export function capturePreTurnSnapshot(input: {
  dataDir: string;
  taskId: string;
  runId: string;
  workspacePath: string;
  label?: string;
}): PendingTurnSnapshot | null {
  const workspacePath = resolve(input.workspacePath);
  if (!existsSync(workspacePath) || isUnsafeSnapshotRoot(workspacePath)) {
    return null;
  }
  const id = safeSegment(input.runId || randomUUID());
  const snapshotDir = join(snapshotsTaskDir(input.dataDir, input.taskId), id);
  const filesDir = join(snapshotDir, "files");
  mkdirSync(filesDir, { recursive: true });

  const before = new Map<string, FileRecord>();
  let skippedCount = 0;
  let totalCapturedBytes = 0;

  const { truncated } = walkWorkspaceFiles(workspacePath, (absPath, relPath, size, mtimeMs) => {
    let captured = false;
    let sha1: string | undefined;
    if (size <= MAX_SINGLE_FILE_BYTES && totalCapturedBytes + size <= MAX_TOTAL_SNAPSHOT_BYTES) {
      const dest = safeJoinInside(filesDir, relPath);
      if (dest) {
        try {
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(absPath, dest);
          sha1 = hashFile(dest);
          totalCapturedBytes += size;
          captured = true;
        } catch {
          skippedCount += 1;
        }
      }
    } else {
      skippedCount += 1;
      if (size <= MAX_SINGLE_FILE_BYTES * 4) {
        sha1 = hashFile(absPath);
      }
    }
    before.set(relPath, { relPath, size, mtimeMs, sha1, captured });
  });

  return {
    id,
    dataDir: input.dataDir,
    taskId: input.taskId,
    runId: input.runId,
    workspacePath,
    snapshotDir,
    filesDir,
    label: (input.label ?? "").trim() || "本轮执行",
    startedAt: Date.now(),
    before,
    skippedCount,
    totalCapturedBytes,
    truncated,
  };
}

export function finalizeTurnSnapshot(pending: PendingTurnSnapshot | null): TurnFileSnapshot | null {
  if (!pending) return null;
  if (!existsSync(pending.workspacePath)) {
    rmSync(pending.snapshotDir, { recursive: true, force: true });
    return null;
  }

  const after = new Map<string, { absPath: string; size: number; mtimeMs: number }>();
  const { truncated: afterTruncated } = walkWorkspaceFiles(pending.workspacePath, (absPath, relPath, size, mtimeMs) => {
    after.set(relPath, { absPath, size, mtimeMs });
  });

  const created: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const [relPath, afterEntry] of after.entries()) {
    const prev = pending.before.get(relPath);
    if (!prev) {
      created.push(relPath);
      continue;
    }
    if (prev.size !== afterEntry.size) {
      modified.push(relPath);
      continue;
    }
    if (Math.abs(prev.mtimeMs - afterEntry.mtimeMs) < 1) {
      continue;
    }
    const afterHash = hashFile(afterEntry.absPath);
    if (prev.sha1 && afterHash && prev.sha1 !== afterHash) {
      modified.push(relPath);
    } else if (!prev.sha1 && Math.abs(prev.mtimeMs - afterEntry.mtimeMs) >= 1) {
      modified.push(relPath);
    }
  }

  for (const relPath of pending.before.keys()) {
    if (!after.has(relPath)) {
      deleted.push(relPath);
    }
  }

  created.sort();
  modified.sort();
  deleted.sort();

  if (created.length === 0 && modified.length === 0 && deleted.length === 0) {
    rmSync(pending.snapshotDir, { recursive: true, force: true });
    return null;
  }

  // Prune untouched files from filesDir so stored snapshots only hold modified/deleted pre-turn bytes
  const keepSet = new Set([...modified, ...deleted]);
  let retainedBytes = 0;
  for (const [relPath, rec] of pending.before.entries()) {
    if (!rec.captured) continue;
    const backupPath = safeJoinInside(pending.filesDir, relPath);
    if (!backupPath) continue;
    if (!keepSet.has(relPath)) {
      try {
        rmSync(backupPath, { force: true });
        removeEmptyParentDirs(dirname(backupPath), pending.filesDir);
      } catch {
        // Ignore
      }
    } else {
      retainedBytes += rec.size;
    }
  }

  const manifest: TurnFileSnapshot = {
    id: pending.id,
    taskId: pending.taskId,
    runId: pending.runId,
    workspacePath: pending.workspacePath,
    createdAt: Date.now(),
    label: pending.label,
    kind: "turn",
    created,
    modified,
    deleted,
    skippedCount: pending.skippedCount,
    totalCapturedBytes: retainedBytes,
    truncated: pending.truncated || afterTruncated,
  };

  writeFileSync(join(pending.snapshotDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  pruneOldSnapshots(pending.dataDir, pending.taskId);
  return manifest;
}

export function listTaskSnapshots(dataDir: string, taskId: string): TurnFileSnapshot[] {
  const dir = snapshotsTaskDir(dataDir, taskId);
  if (!existsSync(dir)) return [];
  const snapshots: TurnFileSnapshot[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(dir, entry.name, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as TurnFileSnapshot;
      if (parsed && typeof parsed.id === "string" && typeof parsed.workspacePath === "string") {
        snapshots.push(parsed);
      }
    } catch {
      // Ignore corrupt manifest
    }
  }
  snapshots.sort((a, b) => b.createdAt - a.createdAt);
  return snapshots;
}

export function rollbackTaskSnapshot(
  dataDir: string,
  taskId: string,
  snapshotId: string,
): SnapshotRollbackResult {
  const taskDir = snapshotsTaskDir(dataDir, taskId);
  const snapDir = join(taskDir, safeSegment(snapshotId));
  const manifestPath = join(snapDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("未找到指定的文件快照。");
  }
  const snapshot = JSON.parse(readFileSync(manifestPath, "utf8")) as TurnFileSnapshot;
  const workspacePath = resolve(snapshot.workspacePath);
  if (!existsSync(workspacePath) || isUnsafeSnapshotRoot(workspacePath)) {
    throw new Error("目标工作目录不存在或不允许自动回滚。");
  }

  // Capture a pre-rollback safety snapshot of all affected files so rollback itself is undoable
  const safetyId = `pre-rollback-${randomUUID().slice(0, 8)}`;
  const safetyDir = join(taskDir, safetyId);
  const safetyFilesDir = join(safetyDir, "files");
  mkdirSync(safetyFilesDir, { recursive: true });
  const safetyCreated: string[] = [];
  const safetyModified: string[] = [];
  const safetyDeleted: string[] = [];
  let safetyBytes = 0;

  const affectedPaths = new Set([...snapshot.created, ...snapshot.modified, ...snapshot.deleted]);
  for (const relPath of affectedPaths) {
    const absTarget = safeJoinInside(workspacePath, relPath);
    if (!absTarget) continue;
    const existsNow = existsSync(absTarget);
    if (existsNow) {
      try {
        const stat = lstatSync(absTarget);
        if (stat.isFile() && stat.size <= MAX_SINGLE_FILE_BYTES && safetyBytes + stat.size <= MAX_TOTAL_SNAPSHOT_BYTES) {
          const dest = safeJoinInside(safetyFilesDir, relPath);
          if (dest) {
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(absTarget, dest);
            safetyBytes += stat.size;
          }
        }
      } catch {
        // Ignore individual backup error
      }
      if (snapshot.created.includes(relPath)) {
        // Removing this file during rollback means rolling back safety snapshot will restore (deleted -> restored)
        safetyDeleted.push(relPath);
      } else {
        safetyModified.push(relPath);
      }
    } else if (snapshot.deleted.includes(relPath) || snapshot.modified.includes(relPath)) {
      // Restoring this file means it will be newly created relative to pre-rollback state
      safetyCreated.push(relPath);
    }
  }

  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];
  const skippedPaths: string[] = [];
  const filesDir = join(snapDir, "files");

  // 1. Remove files created during the turn
  for (const relPath of snapshot.created) {
    const target = safeJoinInside(workspacePath, relPath);
    if (!target) {
      skippedPaths.push(relPath);
      continue;
    }
    if (existsSync(target)) {
      rmSync(target, { force: true });
      removeEmptyParentDirs(dirname(target), workspacePath);
      removedFiles.push(relPath);
    }
  }

  // 2. Restore modified and deleted files from pre-turn backup
  for (const relPath of [...snapshot.modified, ...snapshot.deleted]) {
    const target = safeJoinInside(workspacePath, relPath);
    const backup = safeJoinInside(filesDir, relPath);
    if (!target || !backup || !existsSync(backup)) {
      skippedPaths.push(relPath);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(backup, target);
    restoredFiles.push(relPath);
  }

  let safetySnapshotId: string | undefined;
  if (restoredFiles.length > 0 || removedFiles.length > 0) {
    const safetyManifest: TurnFileSnapshot = {
      id: safetyId,
      taskId,
      runId: safetyId,
      workspacePath,
      createdAt: Date.now(),
      label: `回滚前备份（${snapshot.label}）`,
      kind: "pre_rollback",
      created: safetyCreated.sort(),
      modified: safetyModified.sort(),
      deleted: safetyDeleted.sort(),
      skippedCount: 0,
      totalCapturedBytes: safetyBytes,
      truncated: false,
    };
    writeFileSync(join(safetyDir, "manifest.json"), JSON.stringify(safetyManifest, null, 2), "utf8");
    safetySnapshotId = safetyId;
    pruneOldSnapshots(dataDir, taskId);
  } else {
    rmSync(safetyDir, { recursive: true, force: true });
  }

  return {
    snapshotId: snapshot.id,
    workspacePath,
    restoredFiles,
    removedFiles,
    skippedPaths,
    safetySnapshotId,
  };
}
