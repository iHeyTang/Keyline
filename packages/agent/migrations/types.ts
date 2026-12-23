import type { DatabaseSync } from "node:sqlite";

/**
 * Latest local SQLite schema version supported by this Keyline build.
 * Every new schema change, table rebuild, or persisted data migration MUST add
 * a numbered entry in `packages/agent/migrations/registry.ts` and bump this constant.
 */
export const LATEST_LOCAL_SCHEMA_VERSION = 28;

export type LocalMigrationMode = "transactional" | "fk_off_rebuild";

export class DatabaseSchemaTooNewError extends Error {
  readonly code = "DB_SCHEMA_TOO_NEW" as const;
  readonly dbVersion: number;
  readonly supportedVersion: number;
  readonly dbAppVersion?: string;
  readonly currentAppVersion: string;

  constructor(params: {
    dbVersion: number;
    supportedVersion: number;
    dbAppVersion?: string;
    currentAppVersion: string;
  }) {
    const origin = params.dbAppVersion ? `（曾由 Keyline ${params.dbAppVersion} 升级）` : "";
    super(
      `本地工作区数据库版本（v${params.dbVersion}）高于当前 Keyline（${params.currentAppVersion}，最高支持 v${params.supportedVersion}）${origin}。为防止数据损坏，已阻止旧版打开；请升级到最新版 Keyline 后重试。`,
    );
    this.name = "DatabaseSchemaTooNewError";
    this.dbVersion = params.dbVersion;
    this.supportedVersion = params.supportedVersion;
    this.dbAppVersion = params.dbAppVersion;
    this.currentAppVersion = params.currentAppVersion;
  }
}

export class DatabaseMigrationError extends Error {
  readonly code = "DB_MIGRATION_FAILED" as const;
  readonly migrationVersion?: number;
  readonly migrationName?: string;
  readonly backupPath?: string;

  constructor(params: {
    message: string;
    migrationVersion?: number;
    migrationName?: string;
    backupPath?: string;
    cause?: unknown;
  }) {
    const label = params.migrationVersion !== undefined
      ? `迁移 v${params.migrationVersion}${params.migrationName ? ` (${params.migrationName})` : ""}`
      : "数据库迁移";
    const backupHint = params.backupPath ? `；升级前已自动备份至：${params.backupPath}` : "";
    super(`本地工作区${label}失败：${params.message}${backupHint}`, params.cause ? { cause: params.cause } : undefined);
    this.name = "DatabaseMigrationError";
    this.migrationVersion = params.migrationVersion;
    this.migrationName = params.migrationName;
    this.backupPath = params.backupPath;
  }
}

export interface LocalMigrationStores {
  workspace: {
    seedDefaults(at: number): void;
    touchChannel(id: string, at: number): void;
    seedQuickActions(at: number, resetBuiltin?: boolean): void;
    backfillPaperclipFields(): void;
    backfillV2SecretaryAndMatters(at: number): void;
    migrateLegacyDataToDefaultOrgIfNeeded(at: number): void;
    backfillOrgWorkspaceDirs(at: number): void;
  };
  memory: {
    migrateLegacyFlatTable(): void;
  };
  skills: {
    migrateDbOnlySkillsToDisk(): void;
  };
  wikiVersions: {
    migrateLegacyWikiTrustLevelsInCurrentTx(): void;
  };
}

export interface LocalMigrationContext {
  db: DatabaseSync;
  dataDir: string;
  now: number;
  stores: LocalMigrationStores;
  flags: {
    migratedTopicsColumn: boolean;
    needsMemoryEpisodesBackfill: boolean;
  };
}

export interface LocalMigration {
  version: number;
  name: string;
  mode: LocalMigrationMode;
  up(ctx: LocalMigrationContext): void;
}

export interface MigrationRunReport {
  isFreshDb: boolean;
  fromVersion: number;
  toVersion: number;
  appliedVersions: number[];
  backupPath?: string;
}
