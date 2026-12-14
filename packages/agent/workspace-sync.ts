import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { AgentStore } from "./store.ts";
import { extractZipArchiveAsync } from "./kltool-zip.ts";
import {
  expandHomePath,
  exportFullWorkspaceBackupArchive,
  inspectFullWorkspaceBackupArchive,
  restoreFullWorkspaceBackupArchive,
  type BackupConflictMode,
  type BackupV2Counts,
  type FullBackupRestoreResult,
} from "./workspace-backup-v2.ts";

const execFileAsync = promisify(execFile);

const BACKUP_SYNC_SETTING_KEY = "backup_sync_config";
const SNAPSHOTS_SUBDIR = join("backups", "snapshots");
const FOLDER_SYNC_ARCHIVE_NAME = "keyline-sync-state.keyline-backup";
const FOLDER_SYNC_META_NAME = "keyline-sync-meta.json";

export type WorkspaceSyncMode = "none" | "folder" | "git";

export interface WorkspaceBackupSyncConfig {
  autoSnapshotEnabled: boolean;
  autoSnapshotIntervalHours: number;
  autoSnapshotKeepCount: number;
  includeToolData: boolean;
  syncMode: WorkspaceSyncMode;
  syncFolderPath?: string;
  gitRepoDir?: string;
  gitRemoteUrl?: string;
  gitBranch: string;
  conflictMode: BackupConflictMode;
  lastSnapshotAt?: number;
  lastSyncAt?: number;
  lastSyncDirection?: "push" | "pull" | "both";
  lastSyncStatus?: "ok" | "error" | "skipped";
  lastSyncMessage?: string;
}

export interface LocalSnapshotSummary {
  id: string;
  filename: string;
  path: string;
  createdAt: number;
  sizeBytes: number;
  counts?: BackupV2Counts;
}

export interface WorkspaceSyncRunResult {
  ok: boolean;
  mode: WorkspaceSyncMode;
  action: "push" | "pull" | "both";
  pushed: boolean;
  pulled: boolean;
  restoreResult?: FullBackupRestoreResult;
  message: string;
  syncedAt: number;
}

export const DEFAULT_BACKUP_SYNC_CONFIG: WorkspaceBackupSyncConfig = {
  autoSnapshotEnabled: true,
  autoSnapshotIntervalHours: 24,
  autoSnapshotKeepCount: 7,
  includeToolData: false,
  syncMode: "none",
  gitBranch: "main",
  conflictMode: "merge_new",
};

export function getBackupSyncConfig(store: AgentStore): WorkspaceBackupSyncConfig {
  const saved = store.workspace.getWorkspaceSettingJson<Partial<WorkspaceBackupSyncConfig>>(BACKUP_SYNC_SETTING_KEY);
  return {
    ...DEFAULT_BACKUP_SYNC_CONFIG,
    ...(saved ?? {}),
    autoSnapshotIntervalHours: Math.max(1, Math.min(168, Number(saved?.autoSnapshotIntervalHours ?? 24) || 24)),
    autoSnapshotKeepCount: Math.max(1, Math.min(60, Number(saved?.autoSnapshotKeepCount ?? 7) || 7)),
    gitBranch: (saved?.gitBranch?.trim() || "main"),
    conflictMode: saved?.conflictMode === "overwrite" || saved?.conflictMode === "skip" ? saved.conflictMode : "merge_new",
    syncMode: saved?.syncMode === "folder" || saved?.syncMode === "git" ? saved.syncMode : "none",
  };
}

export function updateBackupSyncConfig(
  store: AgentStore,
  patch: Partial<WorkspaceBackupSyncConfig>,
): WorkspaceBackupSyncConfig {
  const current = getBackupSyncConfig(store);
  const next: WorkspaceBackupSyncConfig = {
    ...current,
    ...patch,
    autoSnapshotIntervalHours: Math.max(
      1,
      Math.min(168, Number(patch.autoSnapshotIntervalHours ?? current.autoSnapshotIntervalHours) || 24),
    ),
    autoSnapshotKeepCount: Math.max(
      1,
      Math.min(60, Number(patch.autoSnapshotKeepCount ?? current.autoSnapshotKeepCount) || 7),
    ),
    syncMode: patch.syncMode === "folder" || patch.syncMode === "git" || patch.syncMode === "none"
      ? patch.syncMode
      : current.syncMode,
    conflictMode: patch.conflictMode === "overwrite" || patch.conflictMode === "skip" || patch.conflictMode === "merge_new"
      ? patch.conflictMode
      : current.conflictMode,
    gitBranch: (patch.gitBranch !== undefined ? patch.gitBranch.trim() : current.gitBranch) || "main",
  };
  store.workspace.setWorkspaceSettingJson(BACKUP_SYNC_SETTING_KEY, next);
  return next;
}

export function snapshotsRootDir(dataDir: string): string {
  const dir = join(dataDir, SNAPSHOTS_SUBDIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function listLocalSnapshots(store: AgentStore): LocalSnapshotSummary[] {
  const dir = snapshotsRootDir(store.dataDir);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".keyline-backup"))
    .sort()
    .reverse();

  const out: LocalSnapshotSummary[] = [];
  for (const filename of files) {
    const full = join(dir, filename);
    try {
      const st = statSync(full);
      const buf = readFileSync(full);
      let counts: BackupV2Counts | undefined;
      let createdAt = st.mtimeMs;
      try {
        const info = inspectFullWorkspaceBackupArchive({ buffer: buf });
        counts = info.counts;
        createdAt = info.exportedAt;
      } catch { /* fallback to mtime */ }
      out.push({
        id: filename.replace(/\.keyline-backup$/, ""),
        filename,
        path: full,
        createdAt,
        sizeBytes: st.size,
        ...(counts ? { counts } : {}),
      });
    } catch { /* skip unreadable */ }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function createLocalSnapshot(
  store: AgentStore,
  opts?: { reason?: string; includeToolData?: boolean },
): Promise<LocalSnapshotSummary> {
  const cfg = getBackupSyncConfig(store);
  const dir = snapshotsRootDir(store.dataDir);
  const exported = await exportFullWorkspaceBackupArchive(store, {
    includeToolData: opts?.includeToolData ?? cfg.includeToolData,
  });
  const suffix = opts?.reason ? `-${opts.reason.replace(/[^a-z0-9_-]/gi, "").slice(0, 16)}` : "";
  const id = `snapshot-${exported.manifest.exportedAt}${suffix}`;
  const filename = `${id}.keyline-backup`;
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, exported.archive, { mode: 0o600 });

  pruneLocalSnapshots(store, cfg.autoSnapshotKeepCount);
  updateBackupSyncConfig(store, { lastSnapshotAt: exported.manifest.exportedAt });

  return {
    id,
    filename,
    path: fullPath,
    createdAt: exported.manifest.exportedAt,
    sizeBytes: exported.archive.length,
    counts: exported.manifest.counts,
  };
}

export function pruneLocalSnapshots(store: AgentStore, keepCount: number): number {
  const all = listLocalSnapshots(store);
  const limit = Math.max(1, keepCount);
  let removed = 0;
  for (const old of all.slice(limit)) {
    try {
      rmSync(old.path, { force: true });
      removed += 1;
    } catch { /* ignore */ }
  }
  return removed;
}

export function deleteLocalSnapshot(store: AgentStore, snapshotId: string): boolean {
  const cleanId = snapshotId.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleanId) return false;
  const full = join(snapshotsRootDir(store.dataDir), `${cleanId}.keyline-backup`);
  if (!existsSync(full)) return false;
  rmSync(full, { force: true });
  return true;
}

export async function restoreLocalSnapshot(
  store: AgentStore,
  snapshotId: string,
  conflictMode: BackupConflictMode = "merge_new",
): Promise<FullBackupRestoreResult> {
  const cleanId = snapshotId.replace(/[^a-zA-Z0-9._-]/g, "");
  const full = join(snapshotsRootDir(store.dataDir), `${cleanId}.keyline-backup`);
  if (!existsSync(full)) {
    throw new Error(`找不到本地快照：${snapshotId}`);
  }
  const buffer = readFileSync(full);
  return restoreFullWorkspaceBackupArchive(store, { buffer, conflictMode });
}

export async function maybeRunAutoSnapshot(store: AgentStore, now = Date.now()): Promise<LocalSnapshotSummary | null> {
  const cfg = getBackupSyncConfig(store);
  if (!cfg.autoSnapshotEnabled) return null;
  const intervalMs = cfg.autoSnapshotIntervalHours * 60 * 60 * 1000;
  if (cfg.lastSnapshotAt && now - cfg.lastSnapshotAt < intervalMs) {
    return null;
  }
  return createLocalSnapshot(store, { reason: "auto" });
}

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync("git", args, {
    cwd,
    timeout: 45_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/**
 * BYO-Storage Sync:
 * - "folder": syncs a declarative `.keyline-backup` archive + metadata JSON inside a user-chosen
 *   folder (iCloud Drive, Dropbox, WebDAV mount, NAS) without ever placing live SQLite files in cloud storage.
 * - "git": exports a readable, diff-friendly directory tree + archive into a user's private Git repo
 *   and performs safe commit / pull / push.
 */
export async function runWorkspaceByoSync(
  store: AgentStore,
  action: "push" | "pull" | "both" = "both",
): Promise<WorkspaceSyncRunResult> {
  const cfg = getBackupSyncConfig(store);
  const now = Date.now();

  if (cfg.syncMode === "none") {
    return {
      ok: false,
      mode: "none",
      action,
      pushed: false,
      pulled: false,
      message: "跨设备同步当前未开启，请先选择同步目录或私有 Git 仓库。",
      syncedAt: now,
    };
  }

  try {
    if (cfg.syncMode === "folder") {
      const targetDir = expandHomePath(cfg.syncFolderPath);
      if (!targetDir) throw new Error("请先配置同步目录路径（如 iCloud Drive 或网盘文件夹）。");
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });

      const archivePath = join(targetDir, FOLDER_SYNC_ARCHIVE_NAME);
      const metaPath = join(targetDir, FOLDER_SYNC_META_NAME);
      let pulled = false;
      let pushed = false;
      let restoreResult: FullBackupRestoreResult | undefined;

      if ((action === "pull" || action === "both") && existsSync(archivePath)) {
        const remoteBuf = readFileSync(archivePath);
        restoreResult = await restoreFullWorkspaceBackupArchive(store, {
          buffer: remoteBuf,
          conflictMode: cfg.conflictMode,
        });
        pulled = true;
      }

      if (action === "push" || action === "both") {
        const exported = await exportFullWorkspaceBackupArchive(store, {
          includeToolData: cfg.includeToolData,
        });
        const tmpPath = `${archivePath}.${process.pid}.tmp`;
        writeFileSync(tmpPath, exported.archive, { mode: 0o600 });
        writeFileSync(archivePath, exported.archive, { mode: 0o600 });
        rmSync(tmpPath, { force: true });
        writeFileSync(
          metaPath,
          JSON.stringify(
            {
              app: "keyline",
              schemaVersion: 2,
              exportedAt: exported.manifest.exportedAt,
              counts: exported.manifest.counts,
              redactedSecrets: true,
            },
            null,
            2,
          ) + "\n",
          { mode: 0o600 },
        );
        pushed = true;
      }

      const message = pushed && pulled
        ? "已从同步目录拉取合并并推送最新脱敏快照。"
        : pushed
          ? "已推送最新脱敏快照至同步目录。"
          : pulled
            ? "已从同步目录拉取并合并配置。"
            : "同步目录暂无远端快照。";
      updateBackupSyncConfig(store, {
        lastSyncAt: now,
        lastSyncDirection: action,
        lastSyncStatus: "ok",
        lastSyncMessage: message,
      });
      return { ok: true, mode: "folder", action, pushed, pulled, restoreResult, message, syncedAt: now };
    }

    // git mode
    const repoDir = expandHomePath(cfg.gitRepoDir);
    if (!repoDir) throw new Error("请先配置本地私有 Git 同步仓库目录。");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });

    if (!existsSync(join(repoDir, ".git"))) {
      await runGit(repoDir, ["init", "-b", cfg.gitBranch]);
      if (cfg.gitRemoteUrl?.trim()) {
        await runGit(repoDir, ["remote", "add", "origin", cfg.gitRemoteUrl.trim()]);
      }
    } else if (cfg.gitRemoteUrl?.trim()) {
      try {
        await runGit(repoDir, ["remote", "set-url", "origin", cfg.gitRemoteUrl.trim()]);
      } catch {
        await runGit(repoDir, ["remote", "add", "origin", cfg.gitRemoteUrl.trim()]);
      }
    }

    const archivePath = join(repoDir, FOLDER_SYNC_ARCHIVE_NAME);
    let pulled = false;
    let pushed = false;
    let restoreResult: FullBackupRestoreResult | undefined;

    if (action === "pull" || action === "both") {
      if (cfg.gitRemoteUrl?.trim()) {
        try {
          await runGit(repoDir, ["pull", "--ff-only", "origin", cfg.gitBranch]);
        } catch {
          // Empty remote or initial branch — continue gracefully
        }
      }
      if (existsSync(archivePath)) {
        const remoteBuf = readFileSync(archivePath);
        restoreResult = await restoreFullWorkspaceBackupArchive(store, {
          buffer: remoteBuf,
          conflictMode: cfg.conflictMode,
        });
        pulled = true;
      }
    }

    if (action === "push" || action === "both") {
      const exported = await exportFullWorkspaceBackupArchive(store, {
        includeToolData: cfg.includeToolData,
      });
      // Mirror readable, diff-friendly tree inside repoDir/snapshot/ + declarative archive
      const readableRoot = join(repoDir, "snapshot");
      rmSync(readableRoot, { recursive: true, force: true });
      mkdirSync(readableRoot, { recursive: true, mode: 0o700 });
      for (const entry of await extractZipArchiveAsync(exported.archive)) {
        if (entry.name === "secrets.enc.json") continue;
        const target = resolve(readableRoot, ...entry.name.split("/"));
        if (!target.startsWith(resolve(readableRoot))) continue;
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, entry.data, { mode: 0o600 });
      }
      writeFileSync(archivePath, exported.archive, { mode: 0o600 });
      writeFileSync(join(repoDir, ".gitignore"), "secrets.enc.json\n*.sqlite*\n.DS_Store\n", { mode: 0o600 });

      await runGit(repoDir, ["add", "-A"]);
      const status = await runGit(repoDir, ["status", "--porcelain"]);
      if (status.stdout.trim()) {
        await runGit(repoDir, [
          "-c", "user.name=Keyline Sync",
          "-c", "user.email=sync@keyline.local",
          "commit", "-m", `keyline sync ${new Date(now).toISOString()}`,
        ]);
      }
      if (cfg.gitRemoteUrl?.trim()) {
        await runGit(repoDir, ["push", "-u", "origin", cfg.gitBranch]);
      }
      pushed = true;
    }

    const message = pushed && pulled
      ? "已完成 Git 仓库拉取合并与提交同步。"
      : pushed
        ? (cfg.gitRemoteUrl?.trim() ? "已提交并推送至私有 Git 仓库。" : "已生成可读快照并提交到本地 Git 仓库。")
        : pulled
          ? "已从 Git 仓库拉取并合并工作区配置。"
          : "Git 仓库暂无可导入的快照。";

    updateBackupSyncConfig(store, {
      lastSyncAt: now,
      lastSyncDirection: action,
      lastSyncStatus: "ok",
      lastSyncMessage: message,
    });
    return { ok: true, mode: "git", action, pushed, pulled, restoreResult, message, syncedAt: now };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    updateBackupSyncConfig(store, {
      lastSyncAt: now,
      lastSyncDirection: action,
      lastSyncStatus: "error",
      lastSyncMessage: msg,
    });
    return { ok: false, mode: cfg.syncMode, action, pushed: false, pulled: false, message: msg, syncedAt: now };
  }
}
