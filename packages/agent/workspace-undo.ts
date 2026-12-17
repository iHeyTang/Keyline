import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isManagedKeylinePath } from "./workspace-diff.ts";

export interface WorkspaceUndoSnapshotFile {
  relPath: string;
  existedBefore: boolean;
  backupName?: string;
  sizeBytes?: number;
}

export interface WorkspaceUndoSnapshot {
  id: string;
  taskId: string;
  targetDir: string;
  label: string;
  createdAt: number;
  files: WorkspaceUndoSnapshotFile[];
  restoredAt?: number;
}

export interface RestoreWorkspaceUndoResult {
  snapshotId: string;
  targetDir: string;
  restoredFiles: string[];
  removedFiles: string[];
}

const MAX_SNAPSHOTS_PER_TASK = 10;
const MAX_UNDO_FILE_BYTES = 16 * 1024 * 1024;

function sanitizeDirToken(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return clean || "default";
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function resolveSafeTargetFile(targetDir: string, relPath: string): string {
  const normalized = relPath.replaceAll("\\", "/").trim();
  if (!normalized || isAbsolute(normalized) || normalized.startsWith("/") || normalized.includes("\0")) {
    throw new Error(`非法文件路径：${relPath}`);
  }
  if (isManagedKeylinePath(normalized)) {
    throw new Error(`不允许撤销系统保留路径：${relPath}`);
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    throw new Error(`路径不能包含上级目录跳转：${relPath}`);
  }
  const resolvedRoot = realpathSafe(targetDir);
  const fullPath = resolve(resolvedRoot, ...segments);
  if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + sep)) {
    throw new Error(`路径越出了允许的目标目录：${relPath}`);
  }
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`安全校验失败：路径包含符号链接（${seg}）。`);
    }
  }
  return fullPath;
}

function taskSnapshotsRoot(stateDir: string, taskId: string): string {
  return join(stateDir, "undo-snapshots", sanitizeDirToken(taskId));
}

function pruneOldSnapshots(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const dirs = readdirSync(rootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const metaPath = join(rootDir, d.name, "meta.json");
      let createdAt = 0;
      try {
        const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { createdAt?: number };
        createdAt = Number(parsed.createdAt ?? 0);
      } catch { /* ignore */ }
      return { name: d.name, createdAt };
    })
    .sort((a, b) => b.createdAt - a.createdAt);

  for (const stale of dirs.slice(MAX_SNAPSHOTS_PER_TASK)) {
    try {
      rmSync(join(rootDir, stale.name), { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

/**
 * Snapshot target files immediately before applying workspace changes into `targetDir`,
 * enabling one-click everyday "撤销本次文件改动" (Ctrl/Cmd+Z style) without requiring Git.
 */
export function createWorkspaceUndoSnapshot(params: {
  stateDir: string;
  taskId: string;
  targetDir: string;
  relPaths: readonly string[];
  label?: string;
}): WorkspaceUndoSnapshot {
  const { stateDir, taskId, targetDir, relPaths } = params;
  if (!targetDir || !existsSync(targetDir)) {
    throw new Error("目标目录不存在，无法创建撤销快照。");
  }
  const resolvedTarget = realpathSafe(targetDir);
  const snapshotId = `undo-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const rootDir = taskSnapshotsRoot(stateDir, taskId);
  const snapDir = join(rootDir, snapshotId);
  const filesDir = join(snapDir, "files");
  mkdirSync(filesDir, { recursive: true, mode: 0o700 });

  const uniquePaths = [...new Set(relPaths.map((p) => p.replaceAll("\\", "/").trim()).filter(Boolean))];
  const files: WorkspaceUndoSnapshotFile[] = [];

  for (let i = 0; i < uniquePaths.length; i += 1) {
    const relPath = uniquePaths[i]!;
    const fullPath = resolveSafeTargetFile(resolvedTarget, relPath);
    if (existsSync(fullPath)) {
      const st = statSync(fullPath);
      if (st.isFile() && st.size <= MAX_UNDO_FILE_BYTES) {
        const backupName = `${i}.bin`;
        copyFileSync(fullPath, join(filesDir, backupName));
        files.push({
          relPath,
          existedBefore: true,
          backupName,
          sizeBytes: st.size,
        });
      } else if (st.isFile()) {
        // Large binary file skipped from copy-backup; don't claim we can restore it silently
        continue;
      }
    } else {
      files.push({
        relPath,
        existedBefore: false,
      });
    }
  }

  const meta: WorkspaceUndoSnapshot = {
    id: snapshotId,
    taskId,
    targetDir: resolvedTarget,
    label: params.label?.trim() || `应用 ${files.length} 个文件改动前的快照`,
    createdAt: Date.now(),
    files,
  };
  writeFileSync(join(snapDir, "meta.json"), JSON.stringify(meta, null, 2), { mode: 0o600 });
  pruneOldSnapshots(rootDir);
  return meta;
}

export function listWorkspaceUndoSnapshots(
  stateDir: string,
  taskId: string,
  options?: { includeRestored?: boolean },
): WorkspaceUndoSnapshot[] {
  const rootDir = taskSnapshotsRoot(stateDir, taskId);
  if (!existsSync(rootDir)) return [];
  const snapshots: WorkspaceUndoSnapshot[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = join(rootDir, entry.name, "meta.json");
    if (!existsSync(metaPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as WorkspaceUndoSnapshot;
      if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.files)) continue;
      if (!options?.includeRestored && parsed.restoredAt) continue;
      snapshots.push(parsed);
    } catch { /* ignore corrupt meta */ }
  }
  return snapshots.sort((a, b) => b.createdAt - a.createdAt);
}

export function restoreWorkspaceUndoSnapshot(
  stateDir: string,
  taskId: string,
  snapshotId: string,
): RestoreWorkspaceUndoResult {
  const rootDir = taskSnapshotsRoot(stateDir, taskId);
  const snapDir = join(rootDir, sanitizeDirToken(snapshotId));
  const metaPath = join(snapDir, "meta.json");
  if (!existsSync(metaPath)) {
    throw new Error("找不到对应的文件撤销快照，可能已被清理。");
  }
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as WorkspaceUndoSnapshot;
  if (!meta.targetDir || !existsSync(meta.targetDir)) {
    throw new Error("原目标目录已不存在，无法撤销文件改动。");
  }
  if (meta.restoredAt) {
    throw new Error("该次文件改动已经被撤销过了。");
  }

  const resolvedTarget = realpathSafe(meta.targetDir);
  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const file of meta.files) {
    const destPath = resolveSafeTargetFile(resolvedTarget, file.relPath);
    if (file.existedBefore) {
      if (!file.backupName) continue;
      const backupPath = join(snapDir, "files", file.backupName);
      if (!existsSync(backupPath)) continue;
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(backupPath, destPath);
      restoredFiles.push(file.relPath);
    } else {
      if (existsSync(destPath)) {
        unlinkSync(destPath);
        removedFiles.push(file.relPath);
      }
    }
  }

  meta.restoredAt = Date.now();
  writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });

  return {
    snapshotId: meta.id,
    targetDir: resolvedTarget,
    restoredFiles,
    removedFiles,
  };
}
