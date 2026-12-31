import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type {
  AgentStore,
  SyncThreadImportResult,
  SyncThreadShardV3,
  SyncTombstoneEntityType,
  SyncTombstoneEntry,
} from "./store.ts";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import { sha256Hex } from "./ktool-zip.ts";
import {
  checkRemoteSyncCompat,
  CURRENT_SYNC_MAX_READER_VERSION,
  CURRENT_SYNC_SCHEMA_VERSION,
  SyncSchemaTooNewError,
} from "./sync-compat.ts";
import {
  ensureToolSourcesRoot,
  importMicroToolPackage,
  MICRO_TOOL_PACKAGES_DIR_NAME,
} from "./micro-tool-runner.ts";
import { buildSkillMarkdown } from "./skills.ts";
import type {
  AgentProfile,
  McpServerRecord,
  QuickAction,
} from "./protocol.ts";
import {
  canonicalAgentProjection,
  canonicalPrimaryPartnerProjection,
  canonicalMcpServerProjection,
  canonicalMemoryProjection,
  canonicalMicroToolProjection,
  canonicalPlaybookProjection,
  canonicalProjectProjection,
  canonicalSkillProjection,
  hashCanonicalObject,
  logicalKeyForAgent,
  logicalKeyForMcpServer,
  logicalKeyForMemory,
  logicalKeyForMicroTool,
  logicalKeyForPlaybook,
  logicalKeyForProject,
  logicalKeyForSkill,
  logicalKeyForWikiFile,
  type SyncConflictRecord,
  type SyncConflictResolutionRecord,
  type SyncThreeWayContext,
} from "./sync-conflicts.ts";
import {
  createSyncStorageDriver,
  DEFAULT_SYNC_SUBDIR,
  detectSyncProviderEnvironments,
  NUTSTORE_WEBDAV_DEFAULT_URL,
  type SyncConnectionTestResult,
  type SyncEnvironmentDetection,
  type SyncNutstoreTransport,
  type SyncProviderId,
  type SyncSelfHostedTransport,
  type SyncStorageDriver,
  type SyncTransport,
} from "./sync-drivers.ts";
import {
  collectWorkspaceBackupV2Entries,
  emptyBackupV2Counts,
  encryptSecretsPayload,
  expandHomePath,
  exportFullWorkspaceBackupArchive,
  inspectFullWorkspaceBackupArchive,
  restoreFullWorkspaceBackupArchive,
  restoreWorkspaceBackupV2FromFileMap,
  type BackupConflictMode,
  type BackupSecretVaultCallbacks,
  type BackupV2Counts,
  type FullBackupRestoreResult,
  buildSyncedAgentRuntimeOverride,
} from "./workspace-backup-v2.ts";

const BACKUP_SYNC_SETTING_KEY = "backup_sync_config";
const DEVICE_IDENTITY_SETTING_KEY = "sync_device_identity";
const TOMBSTONES_SETTING_KEY = "sync_tombstones_v1";
const OWNERSHIP_SETTING_KEY = "sync_execution_owners_v1";
const PEER_CURSORS_SETTING_KEY = "sync_peer_cursors_v1";
const SECRETS_HASH_SETTING_KEY = "sync_last_secrets_hash_v1";
const ENTITY_BASELINES_SETTING_KEY = "sync_entity_baselines_v1";
const SELF_PUSHED_HASHES_SETTING_KEY = "sync_self_pushed_hashes_v1";
const CONFLICTS_SETTING_KEY = "sync_conflicts_v1";
const RESOLUTIONS_SETTING_KEY = "sync_conflict_resolutions_v1";

const SNAPSHOTS_SUBDIR = join("backups", "snapshots");
const LEGACY_FOLDER_SYNC_ARCHIVE_NAME = "keyline-sync-state.keyline-backup";

const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const TOMBSTONE_MAX_ENTRIES = 5_000;

export const SYNC_KEYCHAIN_WEBDAV_PASSWORD = "sync:webdav:password";
export const SYNC_KEYCHAIN_VAULT_PASSPHRASE = "sync:vault:passphrase";

export type WorkspaceSyncMode = "none" | "folder" | "git";

export interface SyncDeviceIdentity {
  deviceId: string;
  deviceName: string;
  platform: string;
  arch: string;
  createdAt: number;
}

export interface SyncDeviceSummary {
  deviceId: string;
  deviceName: string;
  platform: string;
  arch: string;
  updatedAt: number;
  isCurrentDevice?: boolean;
  threadCount?: number;
  includesSecrets?: boolean;
}

export type SyncExecutableKind = "schedule" | "watcher" | "github_watcher" | "connector_endpoint";

export interface SyncExecutionOwnerRecord {
  key: string;
  kind: SyncExecutableKind;
  entityId: string;
  title: string;
  ownerDeviceId: string;
  ownerDeviceName: string;
  claimedAt: number;
}

export interface SyncExecutionOwnershipView extends SyncExecutionOwnerRecord {
  enabled: boolean;
  isOwnedByCurrentDevice: boolean;
}

export interface SyncRunStats {
  uploadedFiles: number;
  skippedUnchangedFiles: number;
  deletedRemoteFiles: number;
  pulledDevices: number;
  downloadedFiles: number;
  importedTasks: number;
  updatedTasks: number;
  importedMessages: number;
  importedDocuments: number;
  conflictDocuments: number;
  detectedConflicts: number;
  appliedTombstones: number;
  yieldedAutomations: number;
}

export interface WorkspaceBackupSyncConfig {
  autoSnapshotEnabled: boolean;
  autoSnapshotIntervalHours: number;
  autoSnapshotKeepCount: number;
  includeToolData: boolean;
  /** Legacy compatibility field mirrored with `provider` / `selfHostedTransport`. */
  syncMode: WorkspaceSyncMode;
  /** Unified multi-cloud provider slot (4 active BYO channels). */
  provider: SyncProviderId;
  nutstoreTransport: SyncNutstoreTransport;
  selfHostedTransport: SyncSelfHostedTransport;
  syncFolderPath?: string;
  webdavUrl?: string;
  webdavRemotePath: string;
  webdavUsername?: string;
  hasWebdavPassword?: boolean;
  gitRepoDir?: string;
  gitRemoteUrl?: string;
  gitBranch: string;
  /** Keyline Cloud server URL for remote access and account login. */
  cloudServerUrl?: string;
  conflictMode: BackupConflictMode;
  deviceId: string;
  deviceName: string;
  autoSyncEnabled: boolean;
  autoSyncIntervalMinutes: number;
  syncThreads: boolean;
  syncSecrets: boolean;
  hasVaultPassphrase?: boolean;
  preserveLocalPaths: boolean;
  preventAutomationDoubleRun: boolean;
  knownDevices?: SyncDeviceSummary[];
  lastSnapshotAt?: number;
  lastSyncAt?: number;
  lastSyncDirection?: "push" | "pull" | "both";
  lastSyncStatus?: "ok" | "error" | "skipped";
  lastSyncMessage?: string;
  lastSyncStats?: SyncRunStats;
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
  provider: SyncProviderId;
  transport?: SyncTransport;
  action: "push" | "pull" | "both";
  pushed: boolean;
  pulled: boolean;
  restoreResult?: FullBackupRestoreResult;
  stats?: SyncRunStats;
  knownDevices?: SyncDeviceSummary[];
  pendingConflicts?: SyncConflictRecord[];
  message: string;
  errorCode?: string;
  syncedAt: number;
}

export type SyncConflictResolutionStrategy = "keep_local" | "use_remote" | "keep_both";

export type { SyncConflictRecord, SyncConflictResolutionRecord };

export interface SyncRuntimeOptions {
  webdavPassword?: string;
  getWebdavPassword?: () => Promise<string | null>;
  vaultPassphrase?: string;
  getVaultPassphrase?: () => Promise<string | null>;
  secretCallbacks?: BackupSecretVaultCallbacks;
  fetchImpl?: typeof fetch;
  forcePull?: boolean;
  driverOverride?: SyncStorageDriver;
}

interface SyncManifestFileMeta {
  sha256: string;
  size: number;
}

interface DeviceSyncManifestV3 {
  schemaVersion: number;
  minReaderVersion?: number;
  appVersion?: string;
  app: "keyline";
  deviceId: string;
  deviceName: string;
  platform: string;
  arch: string;
  updatedAt: number;
  includesThreads: boolean;
  includesSecrets: boolean;
  counts: BackupV2Counts & {
    threads: number;
    messages: number;
    documents: number;
    tombstones: number;
  };
  files: Record<string, SyncManifestFileMeta>;
}

interface PeerPullCursor {
  manifestUpdatedAt: number;
  fileHashes: Record<string, string>;
  appliedThreadHashes?: Record<string, string>;
  threadIdMaps?: {
    orgs: [string, string][];
    projects: [string, string][];
    agents: [string, string][];
  };
}

interface SecretsHashCache {
  plainHash: string;
  cipherSha256: string;
}

export const DEFAULT_BACKUP_SYNC_CONFIG: WorkspaceBackupSyncConfig = {
  autoSnapshotEnabled: true,
  autoSnapshotIntervalHours: 24,
  autoSnapshotKeepCount: 7,
  includeToolData: false,
  syncMode: "none",
  provider: "none",
  nutstoreTransport: "webdav",
  selfHostedTransport: "webdav",
  webdavRemotePath: DEFAULT_SYNC_SUBDIR,
  gitBranch: "main",
  conflictMode: "merge_new",
  deviceId: "",
  deviceName: "",
  autoSyncEnabled: true,
  autoSyncIntervalMinutes: 3,
  syncThreads: true,
  syncSecrets: false,
  preserveLocalPaths: true,
  preventAutomationDoubleRun: true,
};

function defaultHostDeviceName(): string {
  const envName = process.env.KEYLINE_DEVICE_NAME?.trim();
  if (envName) return envName.slice(0, 48);
  try {
    const raw = hostname().trim().replace(/\.local$/i, "");
    if (raw) return raw.slice(0, 48);
  } catch { /* ignore */ }
  return process.platform === "darwin"
    ? "Mac"
    : process.platform === "win32"
      ? "Windows PC"
      : process.platform === "linux"
        ? "Linux Server"
        : "Keyline 设备";
}

export function getOrCreateSyncDeviceIdentity(store: AgentStore): SyncDeviceIdentity {
  const existing = store.workspace.getWorkspaceSettingJson<Partial<SyncDeviceIdentity>>(DEVICE_IDENTITY_SETTING_KEY);
  if (existing?.deviceId && /^[a-zA-Z0-9_-]{4,64}$/.test(existing.deviceId)) {
    return {
      deviceId: existing.deviceId,
      deviceName: existing.deviceName?.trim() || defaultHostDeviceName(),
      platform: existing.platform || process.platform,
      arch: existing.arch || process.arch,
      createdAt: Number(existing.createdAt) || Date.now(),
    };
  }
  const identity: SyncDeviceIdentity = {
    deviceId: `dev-${randomBytes(6).toString("hex")}`,
    deviceName: defaultHostDeviceName(),
    platform: process.platform,
    arch: process.arch,
    createdAt: Date.now(),
  };
  store.workspace.setWorkspaceSettingJson(DEVICE_IDENTITY_SETTING_KEY, identity);
  return identity;
}

function inferProviderFromLegacy(saved?: Partial<WorkspaceBackupSyncConfig>): SyncProviderId {
  if (
    saved?.provider === "none"
    || saved?.provider === "icloud"
    || saved?.provider === "nutstore"
    || saved?.provider === "dropbox"
    || saved?.provider === "self_hosted"
  ) {
    return saved.provider;
  }
  if ((saved as { provider?: string } | undefined)?.provider === "keyline_cloud") {
    return "none";
  }
  if (saved?.syncMode === "git") return "self_hosted";
  if (saved?.syncMode === "folder") {
    const p = (saved.syncFolderPath ?? "").toLowerCase();
    if (p.includes("clouddocs") || p.includes("icloud")) return "icloud";
    if (p.includes("dropbox")) return "dropbox";
    if (p.includes("nutstore") || p.includes("坚果云")) return "nutstore";
    return "self_hosted";
  }
  return "none";
}

function deriveLegacySyncMode(
  provider: SyncProviderId,
  nutstoreTransport: SyncNutstoreTransport,
  selfHostedTransport: SyncSelfHostedTransport,
): WorkspaceSyncMode {
  if (provider === "none") return "none";
  if (provider === "icloud" || provider === "dropbox") return "folder";
  if (provider === "nutstore") return nutstoreTransport === "folder" ? "folder" : "folder";
  return selfHostedTransport === "git" ? "git" : "folder";
}

export function getBackupSyncConfig(store: AgentStore): WorkspaceBackupSyncConfig {
  const identity = getOrCreateSyncDeviceIdentity(store);
  const saved = store.workspace.getWorkspaceSettingJson<Partial<WorkspaceBackupSyncConfig>>(BACKUP_SYNC_SETTING_KEY);
  const provider = inferProviderFromLegacy(saved ?? undefined);
  const nutstoreTransport: SyncNutstoreTransport = saved?.nutstoreTransport === "folder" ? "folder" : "webdav";
  const selfHostedTransport: SyncSelfHostedTransport =
    saved?.selfHostedTransport === "folder" || saved?.selfHostedTransport === "git" || saved?.selfHostedTransport === "webdav"
      ? saved.selfHostedTransport
      : (saved?.syncMode === "git" ? "git" : saved?.syncMode === "folder" ? "folder" : "webdav");
  const syncMode = saved?.provider
    ? deriveLegacySyncMode(provider, nutstoreTransport, selfHostedTransport)
    : (saved?.syncMode === "folder" || saved?.syncMode === "git" ? saved.syncMode : "none");

  return {
    ...DEFAULT_BACKUP_SYNC_CONFIG,
    ...(saved ?? {}),
    autoSnapshotIntervalHours: Math.max(1, Math.min(168, Number(saved?.autoSnapshotIntervalHours ?? 24) || 24)),
    autoSnapshotKeepCount: Math.max(1, Math.min(60, Number(saved?.autoSnapshotKeepCount ?? 7) || 7)),
    provider,
    syncMode,
    nutstoreTransport,
    selfHostedTransport,
    webdavUrl: saved?.webdavUrl ?? (provider === "nutstore" ? NUTSTORE_WEBDAV_DEFAULT_URL : undefined),
    webdavRemotePath: saved?.webdavRemotePath?.trim() || DEFAULT_SYNC_SUBDIR,
    gitBranch: saved?.gitBranch?.trim() || "main",
    conflictMode: saved?.conflictMode === "overwrite" || saved?.conflictMode === "skip" ? saved.conflictMode : "merge_new",
    deviceId: identity.deviceId,
    deviceName: saved?.deviceName?.trim() || identity.deviceName,
    autoSyncEnabled: saved?.autoSyncEnabled !== false,
    autoSyncIntervalMinutes: Math.max(1, Math.min(60, Number(saved?.autoSyncIntervalMinutes ?? 3) || 3)),
    syncThreads: saved?.syncThreads !== false,
    syncSecrets: Boolean(saved?.syncSecrets),
    preserveLocalPaths: saved?.preserveLocalPaths !== false,
    preventAutomationDoubleRun: saved?.preventAutomationDoubleRun !== false,
  };
}

export function updateBackupSyncConfig(
  store: AgentStore,
  patch: Partial<WorkspaceBackupSyncConfig>,
): WorkspaceBackupSyncConfig {
  const current = getBackupSyncConfig(store);
  const identity = getOrCreateSyncDeviceIdentity(store);

  // Respect explicit legacy `syncMode` writes when `provider` is not simultaneously specified
  let nextProvider = current.provider;
  let nextSelfHostedTransport = current.selfHostedTransport;
  let nextNutstoreTransport = current.nutstoreTransport;

  if (
    patch.provider === "none"
    || patch.provider === "icloud"
    || patch.provider === "nutstore"
    || patch.provider === "dropbox"
    || patch.provider === "self_hosted"
  ) {
    nextProvider = patch.provider;
  } else if ((patch as { provider?: string }).provider === "keyline_cloud") {
    nextProvider = "none";
  } else if (patch.syncMode === "none") {
    nextProvider = "none";
  } else if (patch.syncMode === "git") {
    nextProvider = "self_hosted";
    nextSelfHostedTransport = "git";
  } else if (patch.syncMode === "folder") {
    if (current.provider === "none" || current.selfHostedTransport === "git") {
      nextProvider = inferProviderFromLegacy({
        syncMode: "folder",
        syncFolderPath: patch.syncFolderPath ?? current.syncFolderPath,
      });
      if (nextProvider === "self_hosted") nextSelfHostedTransport = "folder";
      if (nextProvider === "nutstore") nextNutstoreTransport = "folder";
    }
  }

  if (patch.nutstoreTransport === "webdav" || patch.nutstoreTransport === "folder") {
    nextNutstoreTransport = patch.nutstoreTransport;
  }
  if (patch.selfHostedTransport === "webdav" || patch.selfHostedTransport === "folder" || patch.selfHostedTransport === "git") {
    nextSelfHostedTransport = patch.selfHostedTransport;
  }

  const nextDeviceName = patch.deviceName !== undefined
    ? (patch.deviceName.trim().slice(0, 48) || identity.deviceName)
    : current.deviceName;
  if (nextDeviceName !== identity.deviceName) {
    store.workspace.setWorkspaceSettingJson(DEVICE_IDENTITY_SETTING_KEY, {
      ...identity,
      deviceName: nextDeviceName,
    });
  }

  let nextWebdavUrl = patch.webdavUrl !== undefined ? patch.webdavUrl.trim() || undefined : current.webdavUrl;
  if (nextProvider === "nutstore" && nextNutstoreTransport === "webdav" && !nextWebdavUrl) {
    nextWebdavUrl = NUTSTORE_WEBDAV_DEFAULT_URL;
  }

  const nextSyncMode = deriveLegacySyncMode(nextProvider, nextNutstoreTransport, nextSelfHostedTransport);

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
    provider: nextProvider,
    syncMode: nextSyncMode,
    nutstoreTransport: nextNutstoreTransport,
    selfHostedTransport: nextSelfHostedTransport,
    webdavUrl: nextWebdavUrl,
    webdavRemotePath: (patch.webdavRemotePath !== undefined ? patch.webdavRemotePath.trim() : current.webdavRemotePath)
      || DEFAULT_SYNC_SUBDIR,
    conflictMode: patch.conflictMode === "overwrite" || patch.conflictMode === "skip" || patch.conflictMode === "merge_new"
      ? patch.conflictMode
      : current.conflictMode,
    gitBranch: (patch.gitBranch !== undefined ? patch.gitBranch.trim() : current.gitBranch) || "main",
    deviceId: identity.deviceId,
    deviceName: nextDeviceName,
    autoSyncEnabled: patch.autoSyncEnabled !== undefined ? Boolean(patch.autoSyncEnabled) : current.autoSyncEnabled,
    autoSyncIntervalMinutes: Math.max(
      1,
      Math.min(60, Number(patch.autoSyncIntervalMinutes ?? current.autoSyncIntervalMinutes) || 3),
    ),
    syncThreads: patch.syncThreads !== undefined ? Boolean(patch.syncThreads) : current.syncThreads,
    syncSecrets: patch.syncSecrets !== undefined ? Boolean(patch.syncSecrets) : current.syncSecrets,
    preserveLocalPaths: patch.preserveLocalPaths !== undefined ? Boolean(patch.preserveLocalPaths) : current.preserveLocalPaths,
    preventAutomationDoubleRun: patch.preventAutomationDoubleRun !== undefined
      ? Boolean(patch.preventAutomationDoubleRun)
      : current.preventAutomationDoubleRun,
  };
  store.workspace.setWorkspaceSettingJson(BACKUP_SYNC_SETTING_KEY, next);
  return next;
}

// ---------------------------------------------------------------------------
// Local Rolling Snapshots (preserved verbatim)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Tombstones (Deletion Propagation)
// ---------------------------------------------------------------------------

function normalizeTombstoneList(items: SyncTombstoneEntry[], now = Date.now()): SyncTombstoneEntry[] {
  const cutoff = now - TOMBSTONE_RETENTION_MS;
  const byKey = new Map<string, SyncTombstoneEntry>();
  for (const item of items) {
    if (!item?.entityType || !item.entityId) continue;
    if (item.entityType === "memory" && item.entityId.trim().toLowerCase().startsWith("device:")) continue;
    const ts = Number(item.deletedAt) || 0;
    if (ts < cutoff) continue;
    const key = `${item.entityType}::${item.entityId}`;
    const prev = byKey.get(key);
    if (!prev || ts > prev.deletedAt) {
      byKey.set(key, {
        entityType: item.entityType,
        entityId: item.entityId,
        deletedAt: ts,
        deletedByDeviceId: item.deletedByDeviceId || "",
      });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.deletedAt - a.deletedAt || a.entityId.localeCompare(b.entityId))
    .slice(0, TOMBSTONE_MAX_ENTRIES)
    .sort((a, b) => `${a.entityType}::${a.entityId}`.localeCompare(`${b.entityType}::${b.entityId}`));
}

export function listSyncTombstones(store: AgentStore): SyncTombstoneEntry[] {
  const saved = store.workspace.getWorkspaceSettingJson<{ items?: SyncTombstoneEntry[] }>(TOMBSTONES_SETTING_KEY);
  return normalizeTombstoneList(Array.isArray(saved?.items) ? saved.items : []);
}

export function recordSyncTombstone(
  store: AgentStore,
  entityType: SyncTombstoneEntityType,
  entityId: string,
  deletedAt = Date.now(),
): void {
  if (!entityId?.trim()) return;
  if (entityType === "memory" && entityId.trim().toLowerCase().startsWith("device:")) return;
  const identity = getOrCreateSyncDeviceIdentity(store);
  const current = listSyncTombstones(store);
  current.push({
    entityType,
    entityId: entityId.trim(),
    deletedAt,
    deletedByDeviceId: identity.deviceId,
  });
  store.workspace.setWorkspaceSettingJson(TOMBSTONES_SETTING_KEY, {
    items: normalizeTombstoneList(current, deletedAt),
  });
}

function mergeAndSaveTombstones(store: AgentStore, incoming: SyncTombstoneEntry[]): SyncTombstoneEntry[] {
  const merged = normalizeTombstoneList([...listSyncTombstones(store), ...incoming]);
  store.workspace.setWorkspaceSettingJson(TOMBSTONES_SETTING_KEY, { items: merged });
  return merged;
}

// ---------------------------------------------------------------------------
// Execution Ownership (Anti-Double-Run Guardrail for Automations & Connectors)
// ---------------------------------------------------------------------------

function readStoredOwnerships(store: AgentStore): Record<string, SyncExecutionOwnerRecord> {
  const saved = store.workspace.getWorkspaceSettingJson<Record<string, SyncExecutionOwnerRecord>>(OWNERSHIP_SETTING_KEY);
  return saved && typeof saved === "object" && !Array.isArray(saved) ? { ...saved } : {};
}

function saveStoredOwnerships(store: AgentStore, map: Record<string, SyncExecutionOwnerRecord>) {
  const ordered: Record<string, SyncExecutionOwnerRecord> = {};
  for (const key of Object.keys(map).sort()) {
    ordered[key] = map[key]!;
  }
  store.workspace.setWorkspaceSettingJson(OWNERSHIP_SETTING_KEY, ordered);
}

function collectCurrentExecutableEntities(store: AgentStore): Array<{
  key: string;
  kind: SyncExecutableKind;
  entityId: string;
  title: string;
  enabled: boolean;
}> {
  const out: Array<{ key: string; kind: SyncExecutableKind; entityId: string; title: string; enabled: boolean }> = [];
  for (const s of store.background.schedules()) {
    out.push({ key: `schedule:${s.id}`, kind: "schedule", entityId: s.id, title: s.title, enabled: s.enabled });
  }
  for (const w of store.background.listWatchers()) {
    out.push({ key: `watcher:${w.id}`, kind: "watcher", entityId: w.id, title: w.title, enabled: w.enabled });
  }
  for (const g of store.background.listGitHubWatchers()) {
    out.push({ key: `github_watcher:${g.id}`, kind: "github_watcher", entityId: g.id, title: g.title, enabled: g.enabled });
  }
  for (const ep of store.connectors.listEndpoints()) {
    out.push({
      key: `connector_endpoint:${ep.id}`,
      kind: "connector_endpoint",
      entityId: ep.id,
      title: `${ep.platform}:${ep.label}`,
      enabled: ep.enabled,
    });
  }
  return out;
}

function refreshLocalOwnershipClaims(store: AgentStore, cfg: WorkspaceBackupSyncConfig): Record<string, SyncExecutionOwnerRecord> {
  const map = readStoredOwnerships(store);
  const now = Date.now();
  const entities = collectCurrentExecutableEntities(store);
  let changed = false;
  for (const ent of entities) {
    const existing = map[ent.key];
    if (!existing && ent.enabled) {
      map[ent.key] = {
        key: ent.key,
        kind: ent.kind,
        entityId: ent.entityId,
        title: ent.title,
        ownerDeviceId: cfg.deviceId,
        ownerDeviceName: cfg.deviceName,
        claimedAt: now,
      };
      changed = true;
    } else if (existing && existing.ownerDeviceId === cfg.deviceId && (existing.title !== ent.title || existing.ownerDeviceName !== cfg.deviceName)) {
      map[ent.key] = { ...existing, title: ent.title, ownerDeviceName: cfg.deviceName };
      changed = true;
    }
  }
  if (changed) saveStoredOwnerships(store, map);
  return map;
}

export function listSyncExecutionOwnerships(store: AgentStore): SyncExecutionOwnershipView[] {
  const cfg = getBackupSyncConfig(store);
  const map = refreshLocalOwnershipClaims(store, cfg);
  const entities = collectCurrentExecutableEntities(store);
  return entities.map((ent) => {
    const owner = map[ent.key];
    const ownerDeviceId = owner?.ownerDeviceId ?? (ent.enabled ? cfg.deviceId : "");
    const ownerDeviceName = owner?.ownerDeviceName ?? (ent.enabled ? cfg.deviceName : "未指派");
    return {
      key: ent.key,
      kind: ent.kind,
      entityId: ent.entityId,
      title: ent.title,
      ownerDeviceId,
      ownerDeviceName,
      claimedAt: owner?.claimedAt ?? 0,
      enabled: ent.enabled,
      isOwnedByCurrentDevice: !ownerDeviceId || ownerDeviceId === cfg.deviceId,
    };
  });
}

export function claimSyncExecutionOwner(
  store: AgentStore,
  kind: SyncExecutableKind,
  entityId: string,
  enableLocally = true,
): SyncExecutionOwnershipView | null {
  const cfg = getBackupSyncConfig(store);
  const entities = collectCurrentExecutableEntities(store);
  const target = entities.find((e) => e.kind === kind && e.entityId === entityId);
  if (!target) return null;

  const now = Date.now();
  const map = readStoredOwnerships(store);
  map[target.key] = {
    key: target.key,
    kind,
    entityId,
    title: target.title,
    ownerDeviceId: cfg.deviceId,
    ownerDeviceName: cfg.deviceName,
    claimedAt: now,
  };
  saveStoredOwnerships(store, map);

  if (enableLocally) {
    setExecutableEntityEnabled(store, kind, entityId, true, now);
  }
  return {
    ...map[target.key]!,
    enabled: enableLocally ? true : target.enabled,
    isOwnedByCurrentDevice: true,
  };
}

export function yieldSyncExecutionOwnerLocally(
  store: AgentStore,
  kind: SyncExecutableKind,
  entityId: string,
  newOwnerDeviceId: string,
  newOwnerDeviceName: string,
): boolean {
  const cfg = getBackupSyncConfig(store);
  if (newOwnerDeviceId === cfg.deviceId) return false;
  const entities = collectCurrentExecutableEntities(store);
  const target = entities.find((e) => e.kind === kind && e.entityId === entityId)
    ?? entities.find((e) => e.kind === kind && e.title === entityId);
  const resolvedEntityId = target?.entityId ?? entityId;
  const now = Date.now();
  const key = `${kind}:${resolvedEntityId}`;
  const map = readStoredOwnerships(store);
  map[key] = {
    key,
    kind,
    entityId: resolvedEntityId,
    title: target?.title ?? map[key]?.title ?? entityId,
    ownerDeviceId: newOwnerDeviceId,
    ownerDeviceName: newOwnerDeviceName || newOwnerDeviceId,
    claimedAt: now,
  };
  saveStoredOwnerships(store, map);
  if (!cfg.preventAutomationDoubleRun) return false;
  return setExecutableEntityEnabled(store, kind, resolvedEntityId, false, now);
}

function setExecutableEntityEnabled(
  store: AgentStore,
  kind: SyncExecutableKind,
  entityId: string,
  enabled: boolean,
  now = Date.now(),
): boolean {
  try {
    if (kind === "schedule") {
      store.background.setScheduleEnabled(entityId, enabled, now);
      return true;
    }
    if (kind === "watcher") {
      store.background.setWatcherEnabled(entityId, enabled, now);
      return true;
    }
    if (kind === "github_watcher") {
      store.background.setGitHubWatcherEnabled(entityId, enabled, now);
      return true;
    }
    if (kind === "connector_endpoint") {
      const ep = store.connectors.getEndpoint(entityId);
      if (!ep) return false;
      store.connectors.upsertEndpoint({
        endpointId: ep.id,
        platform: ep.platform,
        identityKind: ep.identityKind,
        label: ep.label,
        enabled,
        ...(ep.externalAppId ? { externalAppId: ep.externalAppId } : {}),
        config: ep.config,
      });
      return true;
    }
  } catch { /* ignore missing entity */ }
  return false;
}

function mergeOwnershipRecords(
  store: AgentStore,
  incoming: Record<string, SyncExecutionOwnerRecord>,
  cfg: WorkspaceBackupSyncConfig,
): number {
  const local = refreshLocalOwnershipClaims(store, cfg);
  let changed = false;
  for (const [key, rec] of Object.entries(incoming)) {
    if (!rec?.kind || !rec.entityId || !rec.ownerDeviceId) continue;
    const prev = local[key];
    if (!prev || Number(rec.claimedAt) > Number(prev.claimedAt)) {
      local[key] = rec;
      changed = true;
    }
  }
  if (changed) saveStoredOwnerships(store, local);

  if (!cfg.preventAutomationDoubleRun) return 0;

  let yielded = 0;
  const entities = collectCurrentExecutableEntities(store);
  for (const ent of entities) {
    const rec = local[ent.key];
    if (rec && rec.ownerDeviceId && rec.ownerDeviceId !== cfg.deviceId && ent.enabled) {
      if (setExecutableEntityEnabled(store, ent.kind, ent.entityId, false, Date.now())) {
        yielded += 1;
      }
    }
  }
  return yielded;
}

// ---------------------------------------------------------------------------
// Provider Discovery, Connection Test & Sharded Multi-Cloud Sync Engine
// ---------------------------------------------------------------------------

export function detectWorkspaceSyncProviders(): SyncEnvironmentDetection {
  return detectSyncProviderEnvironments();
}

export function resolveLocalSyncWatchDir(cfg: WorkspaceBackupSyncConfig): string | null {
  if (cfg.provider === "icloud" || cfg.provider === "dropbox") {
    return expandHomePath(cfg.syncFolderPath) ?? null;
  }
  if (cfg.provider === "nutstore" && cfg.nutstoreTransport === "folder") {
    return expandHomePath(cfg.syncFolderPath) ?? null;
  }
  if (cfg.provider === "self_hosted" && cfg.selfHostedTransport === "folder") {
    return expandHomePath(cfg.syncFolderPath) ?? null;
  }
  return null;
}

function providerScopeKey(cfg: WorkspaceBackupSyncConfig): string {
  return `${cfg.provider}:${cfg.nutstoreTransport}:${cfg.selfHostedTransport}:${cfg.syncFolderPath ?? ""}:${cfg.webdavUrl ?? ""}:${cfg.webdavRemotePath}:${cfg.gitRepoDir ?? ""}:${cfg.cloudServerUrl ?? ""}`;
}

async function resolveDriverForConfig(
  cfg: WorkspaceBackupSyncConfig,
  opts?: SyncRuntimeOptions,
): Promise<SyncStorageDriver> {
  if (opts?.driverOverride) return opts.driverOverride;
  let webdavPassword = opts?.webdavPassword;
  const needsWebdav =
    (cfg.provider === "nutstore" && cfg.nutstoreTransport === "webdav")
    || (cfg.provider === "self_hosted" && cfg.selfHostedTransport === "webdav");
  if (needsWebdav && webdavPassword === undefined && opts?.getWebdavPassword) {
    webdavPassword = (await opts.getWebdavPassword()) ?? undefined;
  }
  return createSyncStorageDriver({
    provider: cfg.provider,
    syncMode: cfg.syncMode,
    syncFolderPath: cfg.syncFolderPath,
    nutstoreTransport: cfg.nutstoreTransport,
    selfHostedTransport: cfg.selfHostedTransport,
    webdavUrl: cfg.webdavUrl,
    webdavRemotePath: cfg.webdavRemotePath,
    webdavUsername: cfg.webdavUsername,
    webdavPassword,
    gitRepoDir: cfg.gitRepoDir,
    gitRemoteUrl: cfg.gitRemoteUrl,
    gitBranch: cfg.gitBranch,
    fetchImpl: opts?.fetchImpl,
  });
}

export async function testWorkspaceSyncConnection(
  store: AgentStore,
  opts?: SyncRuntimeOptions & { configPatch?: Partial<WorkspaceBackupSyncConfig> },
): Promise<SyncConnectionTestResult> {
  const base = getBackupSyncConfig(store);
  const cfg = opts?.configPatch ? { ...base, ...opts.configPatch } : base;
  if (cfg.provider === "none") {
    return {
      ok: false,
      provider: "none",
      transport: "folder",
      resolvedLocation: "",
      latencyMs: 0,
      writable: false,
      message: "请先选择一个同步云盘。",
    };
  }
  try {
    const driver = await resolveDriverForConfig(cfg, opts);
    return await driver.testConnection();
  } catch (err) {
    return {
      ok: false,
      provider: cfg.provider,
      transport: "folder",
      resolvedLocation: "",
      latencyMs: 0,
      writable: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function emptySyncRunStats(): SyncRunStats {
  return {
    uploadedFiles: 0,
    skippedUnchangedFiles: 0,
    deletedRemoteFiles: 0,
    pulledDevices: 0,
    downloadedFiles: 0,
    importedTasks: 0,
    updatedTasks: 0,
    importedMessages: 0,
    importedDocuments: 0,
    conflictDocuments: 0,
    detectedConflicts: 0,
    appliedTombstones: 0,
    yieldedAutomations: 0,
  };
}

// ---------------------------------------------------------------------------
// Three-Way Baselines, Conflict Queue & Causal Resolution Propagation
// ---------------------------------------------------------------------------

function readEntityBaselinesMap(store: AgentStore): Record<string, Record<string, string>> {
  const saved = store.workspace.getWorkspaceSettingJson<Record<string, Record<string, string>>>(ENTITY_BASELINES_SETTING_KEY);
  return saved && typeof saved === "object" && !Array.isArray(saved) ? { ...saved } : {};
}

function saveEntityBaselinesMap(store: AgentStore, map: Record<string, Record<string, string>>): void {
  store.workspace.setWorkspaceSettingJson(ENTITY_BASELINES_SETTING_KEY, map);
}

function readSelfPushedHashesMap(store: AgentStore): Record<string, Record<string, string[]>> {
  const saved = store.workspace.getWorkspaceSettingJson<Record<string, Record<string, string[]>>>(SELF_PUSHED_HASHES_SETTING_KEY);
  return saved && typeof saved === "object" && !Array.isArray(saved) ? { ...saved } : {};
}

function recordSelfPushedEntityHashes(
  store: AgentStore,
  scopeKey: string,
  collected: Awaited<ReturnType<typeof collectWorkspaceBackupV2Entries>>,
): void {
  const all = readSelfPushedHashesMap(store);
  const scopeMap: Record<string, string[]> = { ...(all[scopeKey] ?? {}) };
  const add = (logicalKey: string, hash: string) => {
    const prev = scopeMap[logicalKey] ?? [];
    if (prev[prev.length - 1] === hash) return;
    const deduped = prev.filter((h) => h !== hash);
    deduped.push(hash);
    scopeMap[logicalKey] = deduped.slice(-16);
  };

  const entryMap = new Map(collected.entries.map((e) => [e.name, e.data]));
  const prefixHashes = (prefix: string): Record<string, string> | undefined => {
    const out: Record<string, string> = {};
    let count = 0;
    for (const [name, data] of entryMap.entries()) {
      if (!name.startsWith(prefix)) continue;
      out[name.slice(prefix.length)] = sha256Hex(data);
      count += 1;
    }
    return count > 0 ? out : undefined;
  };

  const ws = collected.workspace;
  for (const agent of ws.agents ?? []) {
    const isPrimary = Boolean(agent.orgId);
    const organizationName = ws.organizations.length > 1
      ? ws.organizations.find((org) => org.id === agent.orgId)?.name
      : undefined;
    const projectAgent = isPrimary ? canonicalPrimaryPartnerProjection : canonicalAgentProjection;
    add(logicalKeyForAgent(agent.name, { isPrimary, organizationName }), hashCanonicalObject(projectAgent(agent)));
  }
  for (const proj of ws.projects ?? []) {
    const sk = typeof proj.spaceKey === "string" && proj.spaceKey.trim() ? proj.spaceKey.trim() : undefined;
    add(logicalKeyForProject(proj.name, sk), hashCanonicalObject(canonicalProjectProjection(proj)));
    const slug = proj.slug?.trim();
    if (slug) {
      const wPrefix = `wiki/${slug}/`;
      for (const [name, data] of entryMap.entries()) {
        if (!name.startsWith(wPrefix)) continue;
        add(logicalKeyForWikiFile(proj.name, name.slice(wPrefix.length), sk), sha256Hex(data));
      }
    }
  }
  for (const mem of ws.memories ?? []) {
    if (typeof mem.scope === "string" && mem.scope.trim().toLowerCase().startsWith("device:")) continue;
    add(logicalKeyForMemory(mem.scope, mem.key), hashCanonicalObject(canonicalMemoryProjection(mem)));
  }
  for (const pb of ws.playbooks ?? []) {
    add(logicalKeyForPlaybook(pb.slashSlug, pb.title), hashCanonicalObject(canonicalPlaybookProjection(pb)));
  }
  for (const server of ws.mcpServers ?? []) {
    add(logicalKeyForMcpServer(server.name), hashCanonicalObject(canonicalMcpServerProjection(server)));
  }
  for (const sk of ws.skills ?? []) {
    add(
      logicalKeyForSkill(sk.id),
      hashCanonicalObject(canonicalSkillProjection({ ...sk, packageFileHashes: prefixHashes(`skills/${sk.id}/`) })),
    );
  }
  for (const tool of ws.microTools ?? []) {
    add(
      logicalKeyForMicroTool(tool.slug),
      hashCanonicalObject(canonicalMicroToolProjection({ ...tool, packageFileHashes: prefixHashes(`micro-tools/${tool.slug}/`) })),
    );
  }

  all[scopeKey] = scopeMap;
  store.workspace.setWorkspaceSettingJson(SELF_PUSHED_HASHES_SETTING_KEY, all);
}

function readConflictResolutions(store: AgentStore): Record<string, SyncConflictResolutionRecord> {
  const saved = store.workspace.getWorkspaceSettingJson<Record<string, SyncConflictResolutionRecord>>(RESOLUTIONS_SETTING_KEY);
  return saved && typeof saved === "object" && !Array.isArray(saved) ? { ...saved } : {};
}

function saveConflictResolutions(store: AgentStore, map: Record<string, SyncConflictResolutionRecord>): void {
  const ordered: Record<string, SyncConflictResolutionRecord> = {};
  for (const key of Object.keys(map).sort()) {
    ordered[key] = map[key]!;
  }
  store.workspace.setWorkspaceSettingJson(RESOLUTIONS_SETTING_KEY, ordered);
}

function mergeConflictResolutions(
  local: Record<string, SyncConflictResolutionRecord>,
  incoming: Record<string, SyncConflictResolutionRecord>,
): Record<string, SyncConflictResolutionRecord> {
  const merged: Record<string, SyncConflictResolutionRecord> = { ...local };
  for (const [key, rec] of Object.entries(incoming)) {
    if (!rec?.logicalKey || !rec.winningHash || !Array.isArray(rec.supersededHashes)) continue;
    const prev = merged[key];
    if (!prev) {
      merged[key] = {
        ...rec,
        supersededHashes: [...new Set(rec.supersededHashes)].slice(-32),
      };
      continue;
    }
    const unionSuperseded = [...new Set([...prev.supersededHashes, ...rec.supersededHashes])].slice(-32);
    if (Number(rec.resolvedAt) > Number(prev.resolvedAt)) {
      merged[key] = {
        ...rec,
        supersededHashes: unionSuperseded,
      };
    } else {
      merged[key] = {
        ...prev,
        supersededHashes: unionSuperseded,
      };
    }
  }
  return merged;
}

export function listWorkspaceSyncConflicts(store: AgentStore): SyncConflictRecord[] {
  const saved = store.workspace.getWorkspaceSettingJson<{ items?: SyncConflictRecord[] }>(CONFLICTS_SETTING_KEY);
  const items = Array.isArray(saved?.items) ? saved.items : [];
  return items
    .filter((item) => Boolean(item?.id && item.entityType && item.logicalKey))
    .sort((a, b) => b.detectedAt - a.detectedAt);
}

function saveWorkspaceSyncConflicts(store: AgentStore, items: SyncConflictRecord[]): SyncConflictRecord[] {
  const deduped = new Map<string, SyncConflictRecord>();
  for (const item of items) {
    if (!item?.id) continue;
    deduped.set(item.id, item);
  }
  const ordered = [...deduped.values()].sort((a, b) => b.detectedAt - a.detectedAt).slice(0, 200);
  store.workspace.setWorkspaceSettingJson(CONFLICTS_SETTING_KEY, { items: ordered });
  return ordered;
}

function safeSubpathInside(rootDir: string, relPath: string): string | null {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.includes("..")) return null;
  const full = resolve(rootDir, clean);
  const root = resolve(rootDir);
  if (full !== root && !full.startsWith(`${root}${sep}`)) return null;
  return full;
}

function ensureConflictPlaceholderProvider(store: AgentStore, providerId?: string): string | undefined {
  if (!providerId?.trim()) return undefined;
  const existing = store.workspace.listProviders();
  if (existing.some((p) => p.id === providerId)) return providerId;
  const cleanId = providerId.trim();
  const lower = cleanId.toLowerCase();
  const presetGuess = (
    ["claude", "codex", "grok", "agy", "dsh", "copilot", "opencode", "qwen", "kimi", "aider"] as const
  ).find((p) => lower === p || lower.includes(p));
  try {
    const created = store.workspace.upsertProvider({
      id: cleanId,
      name: presetGuess ? presetGuess.toUpperCase() : cleanId,
      kind: "cli_process",
      command: presetGuess || cleanId,
      ...(presetGuess ? { preset: presetGuess } : {}),
      available: false,
      config: { syncedPlaceholder: true },
    });
    return created.id;
  } catch {
    return undefined;
  }
}

export function resolveWorkspaceSyncConflict(
  store: AgentStore,
  conflictId: string,
  strategy: SyncConflictResolutionStrategy,
): {
  resolved: boolean;
  conflict: SyncConflictRecord;
  remainingConflicts: SyncConflictRecord[];
  message: string;
} {
  const conflicts = listWorkspaceSyncConflicts(store);
  const conflict = conflicts.find((c) => c.id === conflictId);
  if (!conflict) {
    throw new Error("未找到该同步冲突记录，可能已在其他操作中自动解决。");
  }

  const cfg = getBackupSyncConfig(store);
  const scopeKey = providerScopeKey(cfg);
  const now = Date.now();
  const allBaselines = readEntityBaselinesMap(store);
  const scopeBaselines = { ...(allBaselines[scopeKey] ?? {}) };
  const resolutions = readConflictResolutions(store);
  const prevRes = resolutions[conflict.logicalKey];
  const suffixTag = conflict.sourceDeviceName.replace(/[<>:"/\\|?*]/g, "_").trim().slice(0, 20) || "其他设备";
  const activeOrgId = store.workspace.getActiveOrganizationId() ?? store.workspace.listOrganizations()[0]?.id;

  const recordResolution = (winningHash: string, supersededHash: string) => {
    scopeBaselines[conflict.logicalKey] = winningHash;
    allBaselines[scopeKey] = scopeBaselines;
    saveEntityBaselinesMap(store, allBaselines);
    resolutions[conflict.logicalKey] = {
      logicalKey: conflict.logicalKey,
      entityType: conflict.entityType,
      winningHash,
      supersededHashes: [...new Set([...(prevRes?.supersededHashes ?? []), supersededHash])].slice(-32),
      resolvedAt: now,
      resolvedByDeviceId: cfg.deviceId,
    };
    saveConflictResolutions(store, resolutions);
  };

  let message = "";

  if (strategy === "keep_local") {
    if (conflict.entityType === "wiki_file" && conflict.wikiConflictPath && existsSync(conflict.wikiConflictPath)) {
      try {
        rmSync(conflict.wikiConflictPath, { force: true });
      } catch { /* ignore */ }
    }
    recordResolution(conflict.localHash, conflict.remoteHash);
    message = `已保留本机版本「${conflict.entityName}」，下次同步将自动对齐其他设备。`;
  } else if (strategy === "use_remote") {
    const p = conflict.remotePayload;
    if (conflict.entityType === "agent"
      && (conflict.logicalKey === "agent::primary" || conflict.logicalKey.startsWith("agent::primary:"))) {
      const existing = store.workspace.getAgent(conflict.entityId);
      const currentPrimary = store.workspace.findPrimaryPartner(existing.orgId);
      if (currentPrimary?.id !== existing.id || typeof p.canonicalId !== "string"
        || hashCanonicalObject(canonicalPrimaryPartnerProjection(existing)) !== conflict.localHash) {
        throw new Error("本机主伙伴档案已变化，请重新同步后处理冲突。");
      }
      store.workspace.adoptPrimaryPartnerIdentity({
        orgId: existing.orgId,
        canonicalId: p.canonicalId,
        identityRevision: typeof p.identityRevision === "number" ? p.identityRevision : undefined,
        name: String(p.name ?? existing.name),
        description: typeof p.description === "string" ? p.description : "",
        systemPrompt: typeof p.systemPrompt === "string" ? p.systemPrompt : "",
        avatar: p.avatar as AgentProfile["avatar"] | undefined,
      });
    } else if (conflict.entityType === "agent") {
      const existing = store.workspace.listAgents(true).find((a) => a.id === conflict.entityId)
        ?? store.workspace.listAgents(true).find((a) => a.name === String(p.name ?? ""));
      const validProviderId = ensureConflictPlaceholderProvider(store, typeof p.runtimeProviderId === "string" ? p.runtimeProviderId : undefined);
      const syncedOverride = buildSyncedAgentRuntimeOverride(p, existing?.runtimeOverride);
      store.workspace.upsertAgent({
        ...(existing ? { id: existing.id } : {}),
        ...(existing?.orgId ? { orgId: existing.orgId } : activeOrgId ? { orgId: activeOrgId } : {}),
        ...(typeof p.canonicalId === "string" && p.canonicalId.trim() ? { canonicalId: p.canonicalId.trim() } : {}),
        ...(typeof p.identityRevision === "number" ? { identityRevision: p.identityRevision } : {}),
        isUnboundDefault: false,
        name: String(p.name ?? existing?.name ?? conflict.entityName),
        ...(typeof p.roleTitle === "string" ? { roleTitle: p.roleTitle } : {}),
        ...(typeof p.description === "string" ? { description: p.description } : {}),
        systemPrompt: String(p.systemPrompt ?? existing?.systemPrompt ?? ""),
        ...(validProviderId ? { runtimeProviderId: validProviderId } : {}),
        ...(syncedOverride ? { runtimeOverride: syncedOverride } : {}),
        ...(cfg.preserveLocalPaths && existing?.defaultCwd ? { defaultCwd: existing.defaultCwd } : {}),
        ...(p.workspacePolicy ? { workspacePolicy: p.workspacePolicy as AgentProfile["workspacePolicy"] } : {}),
        ...(p.executionSafetyMode ? { executionSafetyMode: p.executionSafetyMode as AgentProfile["executionSafetyMode"] } : {}),
        ...(p.memoryMode ? { memoryMode: p.memoryMode as AgentProfile["memoryMode"] } : {}),
        ...(p.mcpPolicy ? { mcpPolicy: p.mcpPolicy as AgentProfile["mcpPolicy"] } : {}),
        ...(p.avatar ? { avatar: p.avatar as AgentProfile["avatar"] } : {}),
        ...(Array.isArray(p.skillIds) ? { skillIds: p.skillIds as string[] } : {}),
        ...(Array.isArray(p.extensionIds) ? { extensionIds: p.extensionIds as string[] } : {}),
      });
    } else if (conflict.entityType === "project") {
      const pSpaceKey = typeof p.spaceKey === "string" && p.spaceKey.trim() ? p.spaceKey.trim().toLowerCase() : undefined;
      const existing = store.workspace.listProjects(true).find((proj) => proj.id === conflict.entityId)
        ?? (pSpaceKey ? store.workspace.listProjects(true).find((proj) => proj.spaceKey?.trim().toLowerCase() === pSpaceKey) : undefined)
        ?? store.workspace.listProjects(true).find((proj) => proj.name === String(p.name ?? ""));
      const localBinding = existing?.spaceKey ? store.workspace.getSpaceDeviceBinding(existing.spaceKey) : undefined;
      const preservedCwd = localBinding?.localCwd ?? existing?.defaultCwd;
      const preservedWikiDir = localBinding?.localWikiDir ?? existing?.wikiDir;
      const preservedRefPaths = localBinding?.localReferencePaths ?? existing?.referencePaths;
      store.workspace.upsertProject({
        ...(existing ? { id: existing.id } : {}),
        ...(existing?.orgId ? { orgId: existing.orgId } : activeOrgId ? { orgId: activeOrgId } : {}),
        ...(pSpaceKey ? { spaceKey: pSpaceKey } : {}),
        name: String(p.name ?? existing?.name ?? conflict.entityName),
        description: String(p.description ?? ""),
        color: String(p.color ?? existing?.color ?? "#4A80F0"),
        ...(cfg.preserveLocalPaths && preservedCwd ? { defaultCwd: preservedCwd } : {}),
        ...(cfg.preserveLocalPaths && preservedWikiDir ? { wikiDir: preservedWikiDir } : {}),
        ...(cfg.preserveLocalPaths && preservedRefPaths?.length ? { referencePaths: preservedRefPaths } : {}),
        ...(typeof p.instructions === "string" ? { instructions: p.instructions } : {}),
        ...(Array.isArray(p.contextUrls) ? { contextUrls: p.contextUrls as string[] } : {}),
        ...(Array.isArray(p.skillIds)
          ? { skillIds: p.skillIds as string[] }
          : pSpaceKey
            ? { skillIds: [] }
            : {}),
      });
    } else if (conflict.entityType === "memory") {
      const memScope = String(p.scope ?? "global");
      if (!memScope.trim().toLowerCase().startsWith("device:")) {
        store.memoryUpdate(
          memScope,
          String(p.key ?? ""),
          String(p.value ?? ""),
          String(p.source ?? "sync_conflict_resolve"),
        );
      }
    } else if (conflict.entityType === "playbook") {
      const existing = store.workspace.listQuickActions().find((q) => q.id === conflict.entityId);
      store.workspace.upsertQuickAction({
        ...(existing ? { id: existing.id } : {}),
        title: String(p.title ?? conflict.entityName),
        description: String(p.description ?? ""),
        kind: (p.kind as QuickAction["kind"]) ?? existing?.kind ?? "agent_prompt",
        ...(typeof p.slashSlug === "string" ? { slashSlug: p.slashSlug } : {}),
        defaultMode: (p.defaultMode as QuickAction["defaultMode"]) ?? existing?.defaultMode ?? "chat",
        promptTemplate: String(p.promptTemplate ?? ""),
        autoSend: Boolean(p.autoSend),
        showInLauncher: Boolean(p.showInLauncher),
        showInContext: Boolean(p.showInContext),
        acceptsInput: (typeof p.acceptsInput === "string" ? p.acceptsInput : existing?.acceptsInput ?? "none") as QuickAction["acceptsInput"],
        pinned: Boolean(p.pinned),
        ...(existing?.projectId ? { projectId: existing.projectId } : {}),
      });
    } else if (conflict.entityType === "mcp_server") {
      const existing = store.workspace.listMcpServers(false).find((m) => m.id === conflict.entityId);
      store.workspace.upsertMcpServer({
        ...(existing ? { id: existing.id } : {}),
        name: String(p.name ?? conflict.entityName),
        transport: (p.transport as McpServerRecord["transport"]) ?? existing?.transport ?? "stdio",
        ...(typeof p.command === "string" ? { command: p.command } : {}),
        args: Array.isArray(p.args) ? p.args.map(String) : [],
        ...(typeof p.url === "string" ? { url: p.url } : {}),
        requireApprovalOnWrite: Boolean(p.requireApprovalOnWrite),
        enabled: Boolean(p.enabled),
      });
    } else if (conflict.entityType === "skill") {
      const skillId = String(p.id ?? conflict.entityId);
      const remoteSpaceKey = typeof p.spaceKey === "string" && p.spaceKey.trim()
        ? p.spaceKey.trim().toLowerCase()
        : undefined;
      const remoteProjectId = typeof p.projectId === "string" && p.projectId.trim()
        ? p.projectId.trim()
        : undefined;
      const isRemotelySpaceOwned = Boolean(remoteSpaceKey || remoteProjectId);
      let resolvedProjectId: string | null = null;
      if (remoteSpaceKey) {
        resolvedProjectId = store.workspace
          .listProjects(true)
          .find((proj) => proj.spaceKey?.trim().toLowerCase() === remoteSpaceKey)?.id ?? null;
      }
      if (!resolvedProjectId && remoteProjectId && store.workspace.findProject(remoteProjectId)) {
        resolvedProjectId = remoteProjectId;
      }
      if (isRemotelySpaceOwned && !resolvedProjectId) {
        throw new Error(`该远端技能归属的空间（${remoteSpaceKey || remoteProjectId}）在本机不存在，请先同步对应空间后再采用远端。`);
      }
      if (conflict.remoteFiles && store.skills.skillsDir && Object.keys(conflict.remoteFiles).length > 0) {
        const destDir = join(store.skills.skillsDir, skillId);
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        for (const [rel, b64] of Object.entries(conflict.remoteFiles)) {
          const target = safeSubpathInside(destDir, rel);
          if (!target) continue;
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, Buffer.from(b64, "base64"), { mode: 0o600 });
        }
        store.skills.reloadFromDisk();
      } else {
        const md = buildSkillMarkdown({
          id: skillId,
          name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : undefined,
          description: String(p.description ?? ""),
          instructions: String(p.instructions ?? ""),
        });
        store.skills.import(md, true);
      }
      try {
        store.skills.setEnabled(skillId, Boolean(p.enabled ?? true));
      } catch { /* ignore */ }
      try {
        store.skills.setProject(skillId, resolvedProjectId);
        store.workspace.scrubLegacyProjectSkillId(skillId);
      } catch { /* ignore */ }
    } else if (conflict.entityType === "micro_tool") {
      const slug = String(p.slug ?? conflict.entityId);
      if (!conflict.remoteFiles || Object.keys(conflict.remoteFiles).length === 0) {
        throw new Error("该小工具冲突快照缺少源码包文件，请稍后重新拉取后再试。");
      }
      const rootToolsDir = join(store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME);
      const sourceDir = join(ensureToolSourcesRoot(store.dataDir), slug);
      mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
      for (const [rel, b64] of Object.entries(conflict.remoteFiles)) {
        const target = safeSubpathInside(sourceDir, rel);
        if (!target) continue;
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, Buffer.from(b64, "base64"), { mode: 0o600 });
      }
      const imported = importMicroToolPackage(
        sourceDir,
        rootToolsDir,
        p.sourceKind === "agent_authored" ? "agent_authored" : "community_package",
      );
      store.workspace.upsertTool({
        ...imported,
        showInLauncher: Boolean(p.showInLauncher),
        enabled: Boolean(p.enabled ?? true),
      });
    } else if (conflict.entityType === "wiki_file") {
      if (conflict.wikiLocalPath) {
        const contentBuf = conflict.wikiConflictPath && existsSync(conflict.wikiConflictPath)
          ? readFileSync(conflict.wikiConflictPath)
          : Buffer.from(String(p.content ?? ""), "utf8");
        mkdirSync(dirname(conflict.wikiLocalPath), { recursive: true, mode: 0o700 });
        writeFileSync(conflict.wikiLocalPath, contentBuf, { mode: 0o600 });
      }
      if (conflict.wikiConflictPath && existsSync(conflict.wikiConflictPath)) {
        try {
          rmSync(conflict.wikiConflictPath, { force: true });
        } catch { /* ignore */ }
      }
    }
    recordResolution(conflict.remoteHash, conflict.localHash);
    message = `已采用「${conflict.sourceDeviceName}」的版本更新「${conflict.entityName}」。`;
  } else {
    // keep_both: preserve local original AND materialize remote as a cleanly named copy
    if (!conflict.canKeepBoth || conflict.entityType === "agent") {
      throw new Error("该类型实体因标识唯一暂不支持双份共存，请选择「保留本机」或「采用远端」。");
    }
    const p = conflict.remotePayload;
    if (conflict.entityType === "project") {
      const existingNames = new Set(store.workspace.listProjects(true).map((proj) => proj.name));
      let copyName = `${String(p.name ?? conflict.entityName)}（来自 ${suffixTag}）`;
      let idx = 2;
      while (existingNames.has(copyName)) {
        copyName = `${String(p.name ?? conflict.entityName)}（来自 ${suffixTag} ${idx}）`;
        idx += 1;
      }
      store.workspace.upsertProject({
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        name: copyName,
        description: String(p.description ?? ""),
        color: String(p.color ?? "#4A80F0"),
        ...(typeof p.instructions === "string" ? { instructions: p.instructions } : {}),
        ...(Array.isArray(p.contextUrls) ? { contextUrls: p.contextUrls as string[] } : {}),
      });
    } else if (conflict.entityType === "memory") {
      const memScope = String(p.scope ?? "global");
      if (!memScope.trim().toLowerCase().startsWith("device:")) {
        const copyKey = `${String(p.key ?? conflict.entityName)}（来自 ${suffixTag}）`;
        store.memoryUpdate(memScope, copyKey, String(p.value ?? ""), "sync_conflict_copy");
      }
    } else if (conflict.entityType === "playbook") {
      const copyTitle = `${String(p.title ?? conflict.entityName)}（来自 ${suffixTag}）`;
      const slugBase = typeof p.slashSlug === "string" && p.slashSlug.trim() ? `${p.slashSlug.trim()}-copy` : undefined;
      store.workspace.upsertQuickAction({
        title: copyTitle,
        description: String(p.description ?? ""),
        kind: (p.kind as QuickAction["kind"]) ?? "agent_prompt",
        ...(slugBase ? { slashSlug: slugBase } : {}),
        defaultMode: (p.defaultMode as QuickAction["defaultMode"]) ?? "chat",
        promptTemplate: String(p.promptTemplate ?? ""),
        autoSend: Boolean(p.autoSend),
        showInLauncher: Boolean(p.showInLauncher),
        showInContext: Boolean(p.showInContext),
        acceptsInput: (typeof p.acceptsInput === "string" ? p.acceptsInput : "none") as QuickAction["acceptsInput"],
        pinned: false,
      });
    } else if (conflict.entityType === "mcp_server") {
      store.workspace.upsertMcpServer({
        name: `${String(p.name ?? conflict.entityName)}（来自 ${suffixTag}）`,
        transport: (p.transport as McpServerRecord["transport"]) ?? "stdio",
        ...(typeof p.command === "string" ? { command: p.command } : {}),
        args: Array.isArray(p.args) ? p.args.map(String) : [],
        ...(typeof p.url === "string" ? { url: p.url } : {}),
        requireApprovalOnWrite: Boolean(p.requireApprovalOnWrite),
        enabled: false,
      });
    }
    // For wiki_file, both original and .conflict-* file are already preserved on disk!
    recordResolution(conflict.localHash, conflict.remoteHash);
    message = `已保留本机「${conflict.entityName}」并另存来自「${conflict.sourceDeviceName}」的副本。`;
  }

  const remainingConflicts = saveWorkspaceSyncConflicts(
    store,
    conflicts.filter((c) => c.id !== conflictId),
  );
  return {
    resolved: true,
    conflict,
    remainingConflicts,
    message,
  };
}

function buildFilterSafeFileMap(
  fileMap: Map<string, Buffer>,
  tombstoneMap: Map<string, SyncTombstoneEntry>,
): Map<string, Buffer> {
  const wsBuf = fileMap.get("workspace.json");
  if (!wsBuf || tombstoneMap.size === 0) return fileMap;
  try {
    const ws = JSON.parse(wsBuf.toString("utf8")) as Record<string, unknown>;
    const isDeleted = (type: SyncTombstoneEntityType, id?: string) => Boolean(id && tombstoneMap.has(`${type}::${id}`));
    if (Array.isArray(ws.agents)) {
      ws.agents = ws.agents.filter((a: { id?: string }) => !isDeleted("agent", a?.id));
    }
    if (Array.isArray(ws.projects)) {
      ws.projects = ws.projects.filter((p: { id?: string }) => !isDeleted("project", p?.id));
    }
    if (Array.isArray(ws.memories)) {
      ws.memories = ws.memories.filter((m: { scope?: string; key?: string }) => {
        if (!m?.scope || !m?.key) return true;
        return !tombstoneMap.has(`memory::${m.scope}::${m.key}`)
          && !tombstoneMap.has(`memory::${m.scope}::${m.key.toLowerCase()}`);
      });
    }
    if (Array.isArray(ws.playbooks)) {
      ws.playbooks = ws.playbooks.filter((q: { id?: string }) => !isDeleted("quick_action", q?.id));
    }
    if (Array.isArray(ws.microTools)) {
      ws.microTools = ws.microTools.filter((t: { id?: string; slug?: string }) =>
        !isDeleted("tool", t?.id) && !isDeleted("tool", t?.slug));
    }
    if (Array.isArray(ws.mcpServers)) {
      ws.mcpServers = ws.mcpServers.filter((m: { id?: string }) => !isDeleted("mcp_server", m?.id));
    }
    if (Array.isArray(ws.schedules)) {
      ws.schedules = ws.schedules.filter((s: { id?: string }) => !isDeleted("schedule", s?.id));
    }
    if (Array.isArray(ws.watchers)) {
      ws.watchers = ws.watchers.filter((w: { id?: string }) => !isDeleted("watcher", w?.id));
    }
    if (Array.isArray(ws.githubWatchers)) {
      ws.githubWatchers = ws.githubWatchers.filter((g: { id?: string }) => !isDeleted("github_watcher", g?.id));
    }
    if (ws.connectors && typeof ws.connectors === "object") {
      const conn = ws.connectors as { endpoints?: Array<{ id?: string }>; bindings?: Array<{ endpointId?: string }> };
      if (Array.isArray(conn.endpoints)) {
        conn.endpoints = conn.endpoints.filter((ep) => !isDeleted("connector_endpoint", ep?.id));
      }
      if (Array.isArray(conn.bindings)) {
        conn.bindings = conn.bindings.filter((b) => !isDeleted("connector_endpoint", b?.endpointId));
      }
    }
    const next = new Map(fileMap);
    next.set("workspace.json", Buffer.from(JSON.stringify(ws, null, 2), "utf8"));
    return next;
  } catch {
    return fileMap;
  }
}

function filterShardByTombstones(
  shard: SyncThreadShardV3,
  tombstoneMap: Map<string, SyncTombstoneEntry>,
): SyncThreadShardV3 {
  if (tombstoneMap.size === 0) return shard;
  const tasks = (shard.tasks ?? []).filter((t) => {
    const tomb = tombstoneMap.get(`task::${t.id}`);
    return !tomb || Number(t.updated_at) > tomb.deletedAt;
  });
  const deletedTaskIds = new Set(
    (shard.tasks ?? [])
      .filter((t) => {
        const tomb = tombstoneMap.get(`task::${t.id}`);
        return Boolean(tomb && Number(t.updated_at) <= tomb.deletedAt);
      })
      .map((t) => t.id),
  );
  const documents = (shard.documents ?? []).filter((d) => {
    const tomb = tombstoneMap.get(`document::${d.id}`);
    if (tomb && Number(d.updated_at) <= tomb.deletedAt) return false;
    if (d.root_task_id && deletedTaskIds.has(d.root_task_id)) return false;
    return true;
  });
  const keptDocIds = new Set(documents.map((d) => d.id));
  const documentRevisions = (shard.documentRevisions ?? []).filter((r) => keptDocIds.has(r.document_id));
  return {
    ...shard,
    tasks,
    documents,
    documentRevisions,
  };
}

/**
 * Multi-Cloud Sharded Incremental Sync Engine:
 * - Supports iCloud, Nutstore (WebDAV / folder), Dropbox, and Self-Hosted (WebDAV / folder / Git).
 * - Writes strictly under `devices/<deviceId>/` so concurrent devices never overwrite each other.
 * - Content-hash (SHA-256) diffing skips unchanged files, keeping Nutstore free-tier traffic minimal.
 * - Syncs B-tier matters/conversations/documents, deletion tombstones, optional E2EE secrets vault,
 *   local path preservation, and automation/connector anti-double-run ownership.
 */
export async function runWorkspaceByoSync(
  store: AgentStore,
  action: "push" | "pull" | "both" = "both",
  runtimeOpts?: SyncRuntimeOptions,
): Promise<WorkspaceSyncRunResult> {
  const cfg = getBackupSyncConfig(store);
  const now = Date.now();

  if (cfg.provider === "none") {
    return {
      ok: false,
      mode: "none",
      provider: "none",
      action,
      pushed: false,
      pulled: false,
      message: "跨设备同步当前未开启，请先选择同步云盘（iCloud / 坚果云 / Dropbox / 自建云盘）。",
      syncedAt: now,
    };
  }

  let driver: SyncStorageDriver;
  try {
    driver = await resolveDriverForConfig(cfg, runtimeOpts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    updateBackupSyncConfig(store, {
      lastSyncAt: now,
      lastSyncDirection: action,
      lastSyncStatus: "error",
      lastSyncMessage: msg,
    });
    return {
      ok: false,
      mode: cfg.syncMode,
      provider: cfg.provider,
      action,
      pushed: false,
      pulled: false,
      message: msg,
      syncedAt: now,
    };
  }

  const stats = emptySyncRunStats();
  let pulled = false;
  let pushed = false;
  let lastRestoreResult: FullBackupRestoreResult | undefined;

  try {
    const vaultPassphrase = cfg.syncSecrets
      ? (runtimeOpts?.vaultPassphrase ?? (runtimeOpts?.getVaultPassphrase ? (await runtimeOpts.getVaultPassphrase()) ?? undefined : undefined))
      : undefined;

    const scopeKey = providerScopeKey(cfg);
    const allCursors = store.workspace.getWorkspaceSettingJson<Record<string, PeerPullCursor>>(PEER_CURSORS_SETTING_KEY) ?? {};
    const discoveredDevices = new Map<string, SyncDeviceSummary>();

    // Always include current device in known devices list
    const myIdentity = getOrCreateSyncDeviceIdentity(store);
    discoveredDevices.set(cfg.deviceId, {
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      platform: myIdentity.platform,
      arch: myIdentity.arch,
      updatedAt: cfg.lastSyncAt ?? now,
      isCurrentDevice: true,
    });

    // ---- PULL PHASE ----
    if (action === "pull" || action === "both") {
      await driver.preparePull?.();
      const deviceEntries = await driver.list("devices");
      const peerManifestEntries = deviceEntries.filter((e) => /^devices\/[^/]+\/manifest\.json$/.test(e.path));

      const peerManifests: DeviceSyncManifestV3[] = [];
      for (const entry of peerManifestEntries) {
        const raw = await driver.read(entry.path);
        if (!raw) continue;
        let parsed: DeviceSyncManifestV3;
        try {
          parsed = JSON.parse(raw.toString("utf8")) as DeviceSyncManifestV3;
        } catch {
          continue; /* ignore malformed peer manifest */
        }
        if (!parsed?.deviceId) continue;
        if (parsed.deviceId !== cfg.deviceId) {
          const compat = checkRemoteSyncCompat({
            schemaVersion: parsed.schemaVersion,
            minReaderVersion: parsed.minReaderVersion,
            deviceId: parsed.deviceId,
            deviceName: parsed.deviceName,
            appVersion: parsed.appVersion,
          });
          if (compat.action === "block_upgrade_required") {
            throw compat.error;
          }
          if (compat.action === "skip_legacy") continue;
        } else if (Number(parsed.schemaVersion) < 3) {
          continue;
        }
        discoveredDevices.set(parsed.deviceId, {
          deviceId: parsed.deviceId,
          deviceName: parsed.deviceName || parsed.deviceId,
          platform: parsed.platform || "unknown",
          arch: parsed.arch || "",
          updatedAt: Number(parsed.updatedAt) || 0,
          isCurrentDevice: parsed.deviceId === cfg.deviceId,
          threadCount: parsed.counts?.threads ?? 0,
          includesSecrets: Boolean(parsed.includesSecrets),
        });
        if (parsed.deviceId !== cfg.deviceId) {
          peerManifests.push(parsed);
        }
      }

      // Process peers oldest -> newest so latest edits win
      peerManifests.sort((a, b) => a.updatedAt - b.updatedAt);

      const allBaselines = readEntityBaselinesMap(store);
      const scopeBaselines: Record<string, string> = { ...(allBaselines[scopeKey] ?? {}) };
      const scopeSelfPushedHashes: Record<string, string[]> = { ...(readSelfPushedHashesMap(store)[scopeKey] ?? {}) };
      let mergedResolutions = readConflictResolutions(store);
      let pendingConflicts = listWorkspaceSyncConflicts(store);
      let baselinesDirty = false;
      let resolutionsDirty = false;
      let conflictsDirty = false;
      let tookPreMergeSnapshot = false;

      for (const peer of peerManifests) {
        const cursorKey = `${scopeKey}::${peer.deviceId}`;
        const prevCursor = runtimeOpts?.forcePull ? undefined : allCursors[cursorKey];
        const nextFileHashes: Record<string, string> = {};
        for (const [rel, meta] of Object.entries(peer.files ?? {})) {
          if (meta?.sha256) nextFileHashes[rel] = meta.sha256;
        }

        const threadPaths = cfg.syncThreads
          ? Object.keys(nextFileHashes).filter((rel) => rel.startsWith("threads/") && rel.endsWith(".json"))
          : [];
        const appliedThreadHashes: Record<string, string> = { ...(prevCursor?.appliedThreadHashes ?? {}) };
        const pendingThreadPaths = threadPaths.filter((rel) => appliedThreadHashes[rel] !== nextFileHashes[rel]);
        const manifestUnchanged = Boolean(
          prevCursor
          && pendingThreadPaths.length === 0
          && prevCursor.manifestUpdatedAt === peer.updatedAt
          && Object.keys(nextFileHashes).length === Object.keys(prevCursor.fileHashes ?? {}).length
          && Object.entries(nextFileHashes).every(([k, sha]) => prevCursor.fileHashes?.[k] === sha),
        );
        if (manifestUnchanged) {
          continue;
        }

        const peerPrefix = `devices/${peer.deviceId}/`;
        stats.pulledDevices += 1;

        // 0. Automatic pre-merge safety snapshot before first-ever merge with a new peer device
        if (!prevCursor && !tookPreMergeSnapshot && peer.files["workspace.json"]) {
          tookPreMergeSnapshot = true;
          try {
            const hasExistingData = store.workspace.listAgents(true).length > 0
              || store.workspace.listProjects(true).length > 0
              || store.memory.list().length > 0;
            if (hasExistingData) {
              const recentPreMerge = listLocalSnapshots(store).some(
                (s) => s.id.includes("-presyncmerge") && now - s.createdAt < 5 * 60 * 1000,
              );
              if (!recentPreMerge) {
                await createLocalSnapshot(store, { reason: "presyncmerge" });
              }
            }
          } catch { /* non-fatal safety snapshot */ }
        }

        // 1. Pull & merge peer tombstones first
        let mergedTombstones = listSyncTombstones(store);
        if (peer.files["tombstones.json"]) {
          const tombBuf = await driver.read(`${peerPrefix}tombstones.json`);
          if (tombBuf) {
            stats.downloadedFiles += 1;
            try {
              const parsed = JSON.parse(tombBuf.toString("utf8")) as { items?: SyncTombstoneEntry[] };
              if (Array.isArray(parsed?.items) && parsed.items.length > 0) {
                mergedTombstones = mergeAndSaveTombstones(store, parsed.items);
              }
            } catch { /* ignore */ }
          }
        }
        const tombstoneMap = new Map(mergedTombstones.map((t) => [`${t.entityType}::${t.entityId}`, t]));

        // 1b. Pull & merge causal conflict resolutions before evaluating workspace.json
        const resolutionsChanged = Boolean(
          peer.files["resolutions.json"]
          && (!prevCursor || prevCursor.fileHashes?.["resolutions.json"] !== peer.files["resolutions.json"]?.sha256),
        );
        if (resolutionsChanged) {
          const resBuf = await driver.read(`${peerPrefix}resolutions.json`);
          if (resBuf) {
            stats.downloadedFiles += 1;
            try {
              const parsed = JSON.parse(resBuf.toString("utf8")) as Record<string, SyncConflictResolutionRecord>;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                mergedResolutions = mergeConflictResolutions(mergedResolutions, parsed);
                resolutionsDirty = true;
              }
            } catch { /* ignore */ }
          }
        }

        // 2. Pull workspace brain/assets if any non-thread asset OR causal resolution changed
        const assetRelPaths = Object.keys(peer.files ?? {}).filter(
          (rel) =>
            !rel.startsWith("threads/")
            && rel !== "tombstones.json"
            && rel !== "ownership.json"
            && rel !== "resolutions.json",
        );
        const assetsChanged = !prevCursor || resolutionsChanged || assetRelPaths.some(
          (rel) => prevCursor.fileHashes?.[rel] !== peer.files[rel]?.sha256,
        );

        let threadIdMaps = prevCursor?.threadIdMaps;
        const needsThreadIdMaps = pendingThreadPaths.length > 0 && !threadIdMaps;
        if ((assetsChanged || needsThreadIdMaps) && peer.files["workspace.json"]) {
          const fileMap = new Map<string, Buffer>();
          for (const rel of assetRelPaths) {
            if (rel === "secrets.enc.json" && !cfg.syncSecrets) continue;
            const data = await driver.read(`${peerPrefix}${rel}`);
            if (!data || sha256Hex(data) !== peer.files[rel].sha256) break;
            fileMap.set(rel, data);
            stats.downloadedFiles += 1;
          }
          const expectedAssetCount = assetRelPaths.filter((rel) => rel !== "secrets.enc.json" || cfg.syncSecrets).length;
          // A partially replicated snapshot must not advance the peer cursor or import
          // threads with incomplete workspace ID mappings.
          if (fileMap.size !== expectedAssetCount) continue;
          const filteredMap = buildFilterSafeFileMap(fileMap, tombstoneMap);
          const threeWay: SyncThreeWayContext = {
            sourceDeviceId: peer.deviceId,
            sourceDeviceName: peer.deviceName || peer.deviceId,
            baselines: scopeBaselines,
            selfPushedHashes: scopeSelfPushedHashes,
            resolutions: mergedResolutions,
            detectedConflicts: [],
            convergedLogicalKeys: new Set<string>(),
          };
          lastRestoreResult = await restoreWorkspaceBackupV2FromFileMap(store, {
            fileMap: filteredMap,
            conflictMode: cfg.conflictMode,
            ...(cfg.syncSecrets && vaultPassphrase ? { passphrase: vaultPassphrase } : {}),
            ...(cfg.syncSecrets && runtimeOpts?.secretCallbacks ? { secretCallbacks: runtimeOpts.secretCallbacks } : {}),
            syncOptions: {
              preserveLocalPaths: cfg.preserveLocalPaths,
              disableIncomingAutomations: cfg.preventAutomationDoubleRun,
              wikiConflictDeviceName: peer.deviceName,
              previousRemoteFileHashes: prevCursor?.fileHashes,
              threeWay,
              onIdMaps: (maps) => {
                threadIdMaps = {
                  orgs: [...maps.orgs],
                  projects: [...maps.projects],
                  agents: [...maps.agents],
                };
              },
            },
          });
          baselinesDirty = true;
          if (threeWay.convergedLogicalKeys.size > 0) {
            const beforeLen = pendingConflicts.length;
            pendingConflicts = pendingConflicts.filter(
              (c) => !(c.sourceDeviceId === peer.deviceId && threeWay.convergedLogicalKeys.has(c.logicalKey))
                && !threeWay.convergedLogicalKeys.has(c.logicalKey),
            );
            if (pendingConflicts.length !== beforeLen) conflictsDirty = true;
          }
          if (threeWay.detectedConflicts.length > 0) {
            const byId = new Map(pendingConflicts.map((c) => [c.id, c]));
            for (const c of threeWay.detectedConflicts) {
              byId.set(c.id, c);
            }
            pendingConflicts = [...byId.values()];
            stats.detectedConflicts += threeWay.detectedConflicts.length;
            conflictsDirty = true;
          }
          pulled = true;
        }

        // The provider can publish a manifest before the files reach this device.
        // Only record a thread hash once its contents have been applied.
        const idMaps = threadIdMaps && {
          orgs: new Map(threadIdMaps.orgs),
          projects: new Map(threadIdMaps.projects),
          agents: new Map(threadIdMaps.agents),
        };
        for (const rel of pendingThreadPaths) {
          const rawShard = await driver.read(`${peerPrefix}${rel}`);
          if (!rawShard || sha256Hex(rawShard) !== nextFileHashes[rel]) continue;
          stats.downloadedFiles += 1;
          try {
            const parsed = JSON.parse(rawShard.toString("utf8")) as SyncThreadShardV3 & { minReaderVersion?: number };
            if (!parsed) continue;
            const shardCompat = checkRemoteSyncCompat({
              schemaVersion: parsed.schemaVersion,
              minReaderVersion: parsed.minReaderVersion,
              deviceId: peer.deviceId,
              deviceName: peer.deviceName,
              appVersion: peer.appVersion,
            });
            if (shardCompat.action === "block_upgrade_required") {
              throw shardCompat.error;
            }
            if (shardCompat.action === "skip_legacy") {
              appliedThreadHashes[rel] = nextFileHashes[rel];
              continue;
            }
            const filteredShard = filterShardByTombstones(parsed, tombstoneMap);
            const imp: SyncThreadImportResult = store.importSyncThreadShard(filteredShard, {
              sourceDeviceId: peer.deviceId,
              sourceDeviceName: peer.deviceName,
              ...(idMaps ? { idMaps } : {}),
            });
            stats.importedTasks += imp.importedTasks;
            stats.updatedTasks += imp.updatedTasks;
            stats.importedMessages += imp.importedMessages;
            stats.importedDocuments += imp.importedDocuments;
            stats.conflictDocuments += imp.conflictDocuments;
            appliedThreadHashes[rel] = nextFileHashes[rel];
            pulled = true;
          } catch (err) {
            if (err instanceof SyncSchemaTooNewError) throw err;
            /* ignore malformed shard */
          }
        }

        // 4. Apply peer tombstones locally (prevents deleted items from resurrecting)
        for (const tomb of mergedTombstones) {
          if (tomb.deletedByDeviceId === cfg.deviceId) continue;
          if (store.applySyncTombstone(tomb)) {
            stats.appliedTombstones += 1;
            pulled = true;
          }
        }

        // 5. Pull & merge execution ownerships (prevents automation/connector double-run)
        if (peer.files["ownership.json"]) {
          const ownBuf = await driver.read(`${peerPrefix}ownership.json`);
          if (ownBuf) {
            stats.downloadedFiles += 1;
            try {
              const parsed = JSON.parse(ownBuf.toString("utf8")) as Record<string, SyncExecutionOwnerRecord>;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const yielded = mergeOwnershipRecords(store, parsed, cfg);
                stats.yieldedAutomations += yielded;
                if (yielded > 0) pulled = true;
              }
            } catch { /* ignore */ }
          }
        }

        allCursors[cursorKey] = {
          manifestUpdatedAt: peer.updatedAt,
          fileHashes: nextFileHashes,
          ...(threadIdMaps ? { threadIdMaps } : {}),
          appliedThreadHashes: Object.fromEntries(
            Object.entries(appliedThreadHashes).filter(([rel]) => Object.hasOwn(nextFileHashes, rel)),
          ),
        };
      }

      // Legacy fallback: seamlessly import pre-v3 single archive if no sharded peers exist yet
      if (peerManifests.length === 0) {
        const legacyArchive = await driver.read(LEGACY_FOLDER_SYNC_ARCHIVE_NAME);
        if (legacyArchive) {
          lastRestoreResult = await restoreFullWorkspaceBackupArchive(store, {
            buffer: legacyArchive,
            conflictMode: cfg.conflictMode,
            syncOptions: {
              preserveLocalPaths: cfg.preserveLocalPaths,
              disableIncomingAutomations: cfg.preventAutomationDoubleRun,
            },
          });
          pulled = true;
        }
      }

      if (baselinesDirty) {
        allBaselines[scopeKey] = scopeBaselines;
        saveEntityBaselinesMap(store, allBaselines);
      }
      if (resolutionsDirty) {
        saveConflictResolutions(store, mergedResolutions);
      }
      if (conflictsDirty) {
        saveWorkspaceSyncConflicts(store, pendingConflicts);
      }

      store.workspace.setWorkspaceSettingJson(PEER_CURSORS_SETTING_KEY, allCursors);
    }

    // ---- PUSH PHASE ----
    if (action === "push" || action === "both") {
      const myPrefix = `devices/${cfg.deviceId}/`;

      // Read our previous remote manifest (1 tiny read) to compute SHA-256 incremental diff
      let prevManifest: DeviceSyncManifestV3 | null = null;
      try {
        const rawPrev = await driver.read(`${myPrefix}manifest.json`);
        if (rawPrev) {
          const parsed = JSON.parse(rawPrev.toString("utf8")) as DeviceSyncManifestV3;
          if (Number(parsed?.schemaVersion) >= 3 && parsed.deviceId === cfg.deviceId) {
            prevManifest = parsed;
          }
        }
      } catch { /* first push */ }

      const prevFiles = prevManifest?.files ?? {};

      // Collect workspace brain/assets entries (without secrets first so secrets caching avoids salt churn)
      const collected = await collectWorkspaceBackupV2Entries(store, {
        includeToolData: cfg.includeToolData,
      });

      const desiredFiles = new Map<string, Buffer>();
      for (const entry of collected.entries) {
        desiredFiles.set(entry.name, entry.data);
      }

      // Tombstones file
      const tombstones = listSyncTombstones(store);
      desiredFiles.set("tombstones.json", Buffer.from(JSON.stringify({ items: tombstones }, null, 2), "utf8"));

      // Execution ownership file
      const ownerships = refreshLocalOwnershipClaims(store, cfg);
      desiredFiles.set("ownership.json", Buffer.from(JSON.stringify(ownerships, null, 2), "utf8"));

      // Causal conflict resolutions file (propagates keep_local / use_remote / keep_both decisions cleanly)
      const currentResolutions = readConflictResolutions(store);
      if (Object.keys(currentResolutions).length > 0) {
        desiredFiles.set("resolutions.json", Buffer.from(JSON.stringify(currentResolutions, null, 2), "utf8"));
      }

      // Optional E2EE encrypted secrets vault (re-encrypt ONLY when plaintext secrets actually change)
      let includesSecrets = false;
      let secretCount = 0;
      let reusedRemoteSecretsMeta: SyncManifestFileMeta | undefined;
      if (cfg.syncSecrets && vaultPassphrase?.trim() && runtimeOpts?.secretCallbacks?.collectSecrets) {
        const secrets = await runtimeOpts.secretCallbacks.collectSecrets();
        if (secrets.length > 0) {
          secretCount = secrets.length;
          includesSecrets = true;
          const plainHash = sha256Hex(Buffer.from(JSON.stringify(secrets), "utf8"));
          const cachedSecretHash = store.workspace.getWorkspaceSettingJson<SecretsHashCache>(SECRETS_HASH_SETTING_KEY);
          if (
            cachedSecretHash?.plainHash === plainHash
            && prevFiles["secrets.enc.json"]?.sha256 === cachedSecretHash.cipherSha256
          ) {
            // Plaintext secrets unchanged and remote ciphertext matches -> skip re-encrypt & upload!
            reusedRemoteSecretsMeta = prevFiles["secrets.enc.json"];
            stats.skippedUnchangedFiles += 1;
          } else {
            const envelope = encryptSecretsPayload(secrets, vaultPassphrase);
            const buf = Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
            desiredFiles.set("secrets.enc.json", buf);
            store.workspace.setWorkspaceSettingJson(SECRETS_HASH_SETTING_KEY, {
              plainHash,
              cipherSha256: sha256Hex(buf),
            });
          }
        }
      }

      // Optional B-tier conversation & matter thread shards
      let threadCount = 0;
      let messageCount = 0;
      let documentCount = 0;
      if (cfg.syncThreads) {
        const shards = store.exportSyncThreadShards();
        threadCount = shards.length;
        for (const shard of shards) {
          messageCount += shard.messages.length;
          documentCount += shard.documents.length;
          const rel = `threads/${shard.threadId}.json`;
          desiredFiles.set(rel, Buffer.from(JSON.stringify(shard), "utf8"));
        }
      }

      // Diff against prevFiles & upload ONLY changed files
      const nextManifestFiles: Record<string, SyncManifestFileMeta> = {};
      if (reusedRemoteSecretsMeta) {
        nextManifestFiles["secrets.enc.json"] = reusedRemoteSecretsMeta;
      }

      for (const [relPath, data] of desiredFiles) {
        const hash = sha256Hex(data);
        nextManifestFiles[relPath] = { sha256: hash, size: data.length };
        if (prevFiles[relPath]?.sha256 === hash) {
          stats.skippedUnchangedFiles += 1;
          continue;
        }
        await driver.write(`${myPrefix}${relPath}`, data);
        stats.uploadedFiles += 1;
      }

      // Remove stale files from THIS device's shard only
      for (const oldRel of Object.keys(prevFiles)) {
        if (!Object.hasOwn(nextManifestFiles, oldRel)) {
          await driver.delete(`${myPrefix}${oldRel}`);
          stats.deletedRemoteFiles += 1;
        }
      }

      const manifestChanged = !prevManifest
        || stats.uploadedFiles > 0
        || stats.deletedRemoteFiles > 0
        || prevManifest.schemaVersion !== CURRENT_SYNC_SCHEMA_VERSION
        || prevManifest.minReaderVersion !== CURRENT_SYNC_MAX_READER_VERSION
        || prevManifest.deviceName !== cfg.deviceName
        || prevManifest.includesThreads !== cfg.syncThreads
        || prevManifest.includesSecrets !== includesSecrets;

      if (manifestChanged) {
        const manifest: DeviceSyncManifestV3 = {
          schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
          minReaderVersion: CURRENT_SYNC_MAX_READER_VERSION,
          appVersion: KEYLINE_APP_VERSION,
          app: "keyline",
          deviceId: cfg.deviceId,
          deviceName: cfg.deviceName,
          platform: myIdentity.platform,
          arch: myIdentity.arch,
          updatedAt: now,
          includesThreads: cfg.syncThreads,
          includesSecrets,
          counts: {
            ...collected.manifest.counts,
            encryptedSecrets: secretCount,
            threads: threadCount,
            messages: messageCount,
            documents: documentCount,
            tombstones: tombstones.length,
          },
          files: nextManifestFiles,
        };
        await driver.write(`${myPrefix}manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
        await driver.finalizePush?.(
          `keyline sync (${cfg.deviceName}): +${stats.uploadedFiles} -${stats.deletedRemoteFiles}`,
        );
        recordSelfPushedEntityHashes(store, scopeKey, collected);
        pushed = true;
      } else {
        // Nothing changed locally -> zero upload! Still mark pushed=true for explicit push calls if repo already up to date.
        await driver.finalizePush?.(`keyline sync (${cfg.deviceName})`);
        recordSelfPushedEntityHashes(store, scopeKey, collected);
        pushed = true;
      }

      discoveredDevices.set(cfg.deviceId, {
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        platform: myIdentity.platform,
        arch: myIdentity.arch,
        updatedAt: now,
        isCurrentDevice: true,
        threadCount,
        includesSecrets,
      });
    }

    const knownDevices = [...discoveredDevices.values()].sort((a, b) => {
      if (a.isCurrentDevice && !b.isCurrentDevice) return -1;
      if (!a.isCurrentDevice && b.isCurrentDevice) return 1;
      return b.updatedAt - a.updatedAt;
    });

    const currentConflicts = listWorkspaceSyncConflicts(store);
    const summaryParts: string[] = [];
    if (pushed) {
      summaryParts.push(
        stats.uploadedFiles > 0
          ? `推送 ${stats.uploadedFiles} 个变更文件（跳过 ${stats.skippedUnchangedFiles} 个未变）`
          : `本地无新增变更（已跳过 ${stats.skippedUnchangedFiles} 个未变文件）`,
      );
    }
    if (pulled || action === "pull" || action === "both") {
      if (stats.pulledDevices > 0) {
        const detail = [
          stats.importedTasks + stats.updatedTasks > 0 ? `${stats.importedTasks + stats.updatedTasks} 事项` : "",
          stats.importedMessages > 0 ? `${stats.importedMessages} 条消息` : "",
          stats.importedDocuments > 0 ? `${stats.importedDocuments} 篇文档` : "",
          stats.appliedTombstones > 0 ? `${stats.appliedTombstones} 项删除` : "",
          stats.yieldedAutomations > 0 ? `${stats.yieldedAutomations} 项自动化已让渡` : "",
          stats.detectedConflicts > 0 ? `${stats.detectedConflicts} 项双端冲突待确认` : "",
        ].filter(Boolean).join("、");
        summaryParts.push(`合并 ${stats.pulledDevices} 台设备${detail ? `（${detail}）` : ""}`);
      } else if (action === "pull") {
        summaryParts.push("已是最新状态");
      }
    }
    if (stats.detectedConflicts === 0 && currentConflicts.length > 0) {
      summaryParts.push(`尚有 ${currentConflicts.length} 项同步冲突待处理`);
    }
    const message = summaryParts.join("；") || "同步完成。";

    updateBackupSyncConfig(store, {
      lastSyncAt: now,
      lastSyncDirection: action,
      lastSyncStatus: "ok",
      lastSyncMessage: message,
      lastSyncStats: stats,
      knownDevices,
    });

    return {
      ok: true,
      mode: cfg.syncMode,
      provider: cfg.provider,
      transport: driver.transport,
      action,
      pushed,
      pulled,
      ...(lastRestoreResult ? { restoreResult: lastRestoreResult } : {}),
      stats,
      knownDevices,
      pendingConflicts: currentConflicts,
      message,
      syncedAt: now,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const errorCode = err instanceof SyncSchemaTooNewError ? err.code : undefined;
    updateBackupSyncConfig(store, {
      lastSyncAt: now,
      lastSyncDirection: action,
      lastSyncStatus: "error",
      lastSyncMessage: msg,
    });
    return {
      ok: false,
      mode: cfg.syncMode,
      provider: cfg.provider,
      transport: driver.transport,
      action,
      pushed,
      pulled,
      stats,
      message: msg,
      ...(errorCode ? { errorCode } : {}),
      syncedAt: now,
    };
  }
}
