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
import { join } from "node:path";
import type {
  AgentStore,
  SyncThreadImportResult,
  SyncThreadShardV3,
  SyncTombstoneEntityType,
  SyncTombstoneEntry,
} from "./store.ts";
import { sha256Hex } from "./kltool-zip.ts";
import {
  createSyncStorageDriver,
  DEFAULT_SYNC_SUBDIR,
  detectSyncProviderEnvironments,
  NUTSTORE_WEBDAV_DEFAULT_URL,
  type KeylineCloudDriverTransport,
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
  type WorkspaceBackupV2IdMaps,
} from "./workspace-backup-v2.ts";

const BACKUP_SYNC_SETTING_KEY = "backup_sync_config";
const DEVICE_IDENTITY_SETTING_KEY = "sync_device_identity";
const TOMBSTONES_SETTING_KEY = "sync_tombstones_v1";
const OWNERSHIP_SETTING_KEY = "sync_execution_owners_v1";
const PEER_CURSORS_SETTING_KEY = "sync_peer_cursors_v1";
const SECRETS_HASH_SETTING_KEY = "sync_last_secrets_hash_v1";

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
  /** Unified multi-cloud provider slot (4 active BYO channels + reserved `keyline_cloud`). */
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
  /** Reserved server endpoint for future Official Keyline Cloud (`keyline_cloud`). */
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
  message: string;
  syncedAt: number;
}

export interface SyncRuntimeOptions {
  webdavPassword?: string;
  getWebdavPassword?: () => Promise<string | null>;
  vaultPassphrase?: string;
  getVaultPassphrase?: () => Promise<string | null>;
  secretCallbacks?: BackupSecretVaultCallbacks;
  cloudTransport?: KeylineCloudDriverTransport;
  fetchImpl?: typeof fetch;
  forcePull?: boolean;
  driverOverride?: SyncStorageDriver;
}

interface SyncManifestFileMeta {
  sha256: string;
  size: number;
}

interface DeviceSyncManifestV3 {
  schemaVersion: 3;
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
  try {
    const raw = hostname().trim().replace(/\.local$/i, "");
    if (raw) return raw.slice(0, 48);
  } catch { /* ignore */ }
  return process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "Windows PC" : "Keyline 设备";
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
    || saved?.provider === "keyline_cloud"
  ) {
    return saved.provider;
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
  if (provider === "none" || provider === "keyline_cloud") return "none";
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
    || patch.provider === "keyline_cloud"
  ) {
    nextProvider = patch.provider;
  } else if (patch.syncMode === "none") {
    nextProvider = "none";
  } else if (patch.syncMode === "git") {
    nextProvider = "self_hosted";
    nextSelfHostedTransport = "git";
  } else if (patch.syncMode === "folder") {
    if (current.provider === "none" || current.provider === "keyline_cloud" || current.selfHostedTransport === "git") {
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
    cloudServerUrl: cfg.cloudServerUrl,
    cloudTransport: opts?.cloudTransport,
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
    appliedTombstones: 0,
    yieldedAutomations: 0,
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
 * - Supports iCloud, Nutstore (WebDAV / folder), Dropbox, Self-Hosted (WebDAV / folder / Git),
 *   plus the reserved `keyline_cloud` driver slot.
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
        try {
          const parsed = JSON.parse(raw.toString("utf8")) as DeviceSyncManifestV3;
          if (!parsed?.deviceId || parsed.schemaVersion !== 3) continue;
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
        } catch { /* ignore malformed peer manifest */ }
      }

      // Process peers oldest -> newest so latest edits win
      peerManifests.sort((a, b) => a.updatedAt - b.updatedAt);

      for (const peer of peerManifests) {
        const cursorKey = `${scopeKey}::${peer.deviceId}`;
        const prevCursor = runtimeOpts?.forcePull ? undefined : allCursors[cursorKey];
        const nextFileHashes: Record<string, string> = {};
        for (const [rel, meta] of Object.entries(peer.files ?? {})) {
          if (meta?.sha256) nextFileHashes[rel] = meta.sha256;
        }

        const manifestUnchanged = Boolean(
          prevCursor
          && prevCursor.manifestUpdatedAt === peer.updatedAt
          && Object.keys(nextFileHashes).length === Object.keys(prevCursor.fileHashes ?? {}).length
          && Object.entries(nextFileHashes).every(([k, sha]) => prevCursor.fileHashes?.[k] === sha),
        );
        if (manifestUnchanged) {
          continue;
        }

        const peerPrefix = `devices/${peer.deviceId}/`;
        stats.pulledDevices += 1;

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

        // 2. Pull workspace brain/assets if any non-thread file changed
        const assetRelPaths = Object.keys(peer.files ?? {}).filter(
          (rel) => !rel.startsWith("threads/") && rel !== "tombstones.json" && rel !== "ownership.json",
        );
        const assetsChanged = !prevCursor || assetRelPaths.some(
          (rel) => prevCursor.fileHashes?.[rel] !== peer.files[rel]?.sha256,
        );

        let idMaps: WorkspaceBackupV2IdMaps | undefined;
        if (assetsChanged && peer.files["workspace.json"]) {
          const fileMap = new Map<string, Buffer>();
          for (const rel of assetRelPaths) {
            if (rel === "secrets.enc.json" && !cfg.syncSecrets) continue;
            const data = await driver.read(`${peerPrefix}${rel}`);
            if (data) {
              fileMap.set(rel, data);
              stats.downloadedFiles += 1;
            }
          }
          const filteredMap = buildFilterSafeFileMap(fileMap, tombstoneMap);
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
              onIdMaps: (maps) => { idMaps = maps; },
            },
          });
          pulled = true;
        }

        // 3. Pull B-tier conversation & matter thread shards incrementally (only changed thread hashes)
        if (cfg.syncThreads) {
          const threadRelPaths = Object.keys(peer.files ?? {}).filter((rel) => rel.startsWith("threads/") && rel.endsWith(".json"));
          for (const rel of threadRelPaths) {
            const remoteSha = peer.files[rel]?.sha256;
            if (prevCursor && remoteSha && prevCursor.fileHashes?.[rel] === remoteSha) {
              continue;
            }
            const rawShard = await driver.read(`${peerPrefix}${rel}`);
            if (!rawShard) continue;
            stats.downloadedFiles += 1;
            try {
              const parsed = JSON.parse(rawShard.toString("utf8")) as SyncThreadShardV3;
              if (!parsed || parsed.schemaVersion !== 3) continue;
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
              pulled = true;
            } catch { /* ignore malformed shard */ }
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
          if (parsed?.schemaVersion === 3 && parsed.deviceId === cfg.deviceId) {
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
        || prevManifest.deviceName !== cfg.deviceName
        || prevManifest.includesThreads !== cfg.syncThreads
        || prevManifest.includesSecrets !== includesSecrets;

      if (manifestChanged) {
        const manifest: DeviceSyncManifestV3 = {
          schemaVersion: 3,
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
        pushed = true;
      } else {
        // Nothing changed locally -> zero upload! Still mark pushed=true for explicit push calls if repo already up to date.
        await driver.finalizePush?.(`keyline sync (${cfg.deviceName})`);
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
        ].filter(Boolean).join("、");
        summaryParts.push(`合并 ${stats.pulledDevices} 台设备${detail ? `（${detail}）` : ""}`);
      } else if (action === "pull") {
        summaryParts.push("已是最新状态");
      }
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
      message,
      syncedAt: now,
    };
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
      transport: driver.transport,
      action,
      pushed,
      pulled,
      stats,
      message: msg,
      syncedAt: now,
    };
  }
}
