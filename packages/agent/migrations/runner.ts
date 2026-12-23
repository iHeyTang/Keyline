import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createPreMigrationBackup } from "./backup.ts";
import { ensureLegacyColumnsForExistingTables, runLegacyTableRebuildsFkOff } from "./legacy-schema.ts";
import { LOCAL_MIGRATIONS } from "./registry.ts";
import {
  DatabaseMigrationError,
  DatabaseSchemaTooNewError,
  LATEST_LOCAL_SCHEMA_VERSION,
  type LocalMigration,
  type LocalMigrationContext,
  type LocalMigrationStores,
  type MigrationRunReport,
} from "./types.ts";

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function hasAnyUserTables(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get(),
  );
}

function migrationChecksum(migration: LocalMigration): string {
  return createHash("sha256")
    .update(`${migration.version}:${migration.name}:${migration.mode}`)
    .digest("hex")
    .slice(0, 16);
}

function ensureMigrationMetaTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);
}

function readSchemaMetaValue(db: DatabaseSync, key: string): string | undefined {
  if (!hasTable(db, "schema_meta")) return undefined;
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(key) as { value?: string } | undefined;
  return typeof row?.value === "string" && row.value.trim() ? row.value.trim() : undefined;
}

function writeSchemaMetaValue(db: DatabaseSync, key: string, value: string, now: number): void {
  db.prepare(`
    INSERT INTO schema_meta (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

/**
 * Strict downgrade guard: checks `PRAGMA user_version`, `schema_migrations`, and `schema_meta`
 * BEFORE any DDL or write touches the database. If the database version exceeds what this
 * Keyline build supports, immediately throws `DatabaseSchemaTooNewError`.
 */
export function checkDatabaseDowngradeGuard(
  db: DatabaseSync,
  currentAppVersion: string,
  supportedVersion = LATEST_LOCAL_SCHEMA_VERSION,
): { detectedVersion: number; userVersion: number; dbAppVersion?: string } {
  const userVersion = Number(
    (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0,
  );
  let maxApplied = 0;
  if (hasTable(db, "schema_migrations")) {
    const row = db.prepare("SELECT MAX(version) AS maxVer FROM schema_migrations").get() as { maxVer?: number | null } | undefined;
    if (typeof row?.maxVer === "number" && Number.isFinite(row.maxVer)) {
      maxApplied = row.maxVer;
    }
  }
  const metaVersionRaw = readSchemaMetaValue(db, "schema_version");
  const metaVersion = metaVersionRaw ? Number.parseInt(metaVersionRaw, 10) : 0;
  const dbAppVersion = readSchemaMetaValue(db, "app_version");

  const detectedVersion = Math.max(
    Number.isFinite(userVersion) ? userVersion : 0,
    maxApplied,
    Number.isFinite(metaVersion) ? metaVersion : 0,
  );

  if (detectedVersion > supportedVersion) {
    throw new DatabaseSchemaTooNewError({
      dbVersion: detectedVersion,
      supportedVersion,
      dbAppVersion,
      currentAppVersion,
    });
  }

  return { detectedVersion, userVersion: Number.isFinite(userVersion) ? userVersion : 0, dbAppVersion };
}

function runTransactional(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure
    }
    throw err;
  }
}

export function runLocalMigrations(params: {
  db: DatabaseSync;
  dbPath: string;
  dataDir: string;
  currentAppVersion: string;
  ensureLatestBaseSchema: (options?: { preMigration?: boolean }) => void;
  stores: LocalMigrationStores;
  migrations?: readonly LocalMigration[];
  targetVersion?: number;
  now?: number;
}): MigrationRunReport {
  const {
    db,
    dbPath,
    dataDir,
    currentAppVersion,
    ensureLatestBaseSchema,
    stores,
  } = params;
  const now = params.now ?? Date.now();
  const migrations = params.migrations ?? LOCAL_MIGRATIONS;
  const targetVersion = params.targetVersion ?? LATEST_LOCAL_SCHEMA_VERSION;

  // 1. Strict downgrade guard BEFORE any writes or backups.
  const { userVersion } = checkDatabaseDowngradeGuard(db, currentAppVersion, targetVersion);

  const isFreshDb = !hasAnyUserTables(db) && userVersion === 0;

  // 2. Fresh database fast-path: create latest tables directly, seed defaults, stamp all migrations.
  if (isFreshDb) {
    runTransactional(db, () => {
      ensureLatestBaseSchema();
      ensureMigrationMetaTables(db);
      stores.workspace.seedDefaults(now);
      stores.workspace.seedQuickActions(now, true);
      stores.workspace.backfillPaperclipFields();
      stores.workspace.backfillV2SecretaryAndMatters(now);
      const recordStmt = db.prepare(
        "INSERT OR REPLACE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      );
      for (const m of migrations) {
        recordStmt.run(m.version, m.name, migrationChecksum(m), now);
      }
      writeSchemaMetaValue(db, "schema_version", String(targetVersion), now);
      writeSchemaMetaValue(db, "app_version", currentAppVersion, now);
      db.exec(`PRAGMA user_version = ${targetVersion};`);
    });
    return {
      isFreshDb: true,
      fromVersion: 0,
      toVersion: targetVersion,
      appliedVersions: migrations.map((m) => m.version),
    };
  }

  // 3. Existing database: compute pending migrations without modifying the DB yet.
  const hasMigrationsTable = hasTable(db, "schema_migrations");
  const appliedSet = new Set<number>();
  if (hasMigrationsTable) {
    const rows = db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>;
    for (const row of rows) {
      // Honor explicit test/debug PRAGMA user_version rewind (only when userVersion < targetVersion)
      if (row.version <= userVersion) {
        appliedSet.add(Number(row.version));
      }
    }
  } else {
    // Legacy pre-runner DB: versions 1..min(userVersion, 10) already ran under the old loop.
    const legacyFloor = Math.min(userVersion, 10);
    for (let v = 1; v <= legacyFloor; v += 1) {
      appliedSet.add(v);
    }
  }

  const pending = migrations
    .filter((m) => !appliedSet.has(m.version))
    .sort((a, b) => a.version - b.version);

  const fromVersion = appliedSet.size > 0 ? Math.max(...appliedSet) : userVersion;

  // 4. Up-to-date fast path: zero ALTER TABLEs, zero PRAGMA table_info probes, zero backups!
  if (pending.length === 0) {
    runTransactional(db, () => {
      ensureLatestBaseSchema();
      ensureMigrationMetaTables(db);
      if (readSchemaMetaValue(db, "app_version") !== currentAppVersion) {
        writeSchemaMetaValue(db, "app_version", currentAppVersion, now);
      }
      if (readSchemaMetaValue(db, "schema_version") !== String(targetVersion)) {
        writeSchemaMetaValue(db, "schema_version", String(targetVersion), now);
      }
      if (userVersion !== targetVersion) {
        db.exec(`PRAGMA user_version = ${targetVersion};`);
      }
    });
    return {
      isFreshDb: false,
      fromVersion: targetVersion,
      toVersion: targetVersion,
      appliedVersions: [],
    };
  }

  // 5. Automatic rolling pre-migration snapshot before touching an existing database.
  const backupPath = createPreMigrationBackup({
    db,
    dbPath,
    dataDir,
    fromVersion,
    toVersion: targetVersion,
    now,
  });

  const needsLegacyPreV11Convergence = pending.some((m) => m.version <= 11);
  const needsMemoryEpisodesBackfill = needsLegacyPreV11Convergence && !hasTable(db, "memory_episodes");
  let migratedTopicsColumn = false;

  try {
    // 6a. Pre-v11 legacy table rebuilds must execute outside an active transaction with FK OFF.
    if (needsLegacyPreV11Convergence) {
      db.exec("PRAGMA foreign_keys = OFF;");
      try {
        runLegacyTableRebuildsFkOff(db);
      } finally {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }

    // 6b. Prepare migration metadata (and pre-v11 base tables/columns when upgrading from < v11).
    // Post-v11 upgrades MUST run pending migrations before `ensureLatestBaseSchema()` so newly added
    // columns exist before latest-schema indexes (e.g. `channels_parent_task_idx`) are created.
    runTransactional(db, () => {
      if (needsLegacyPreV11Convergence) {
        const res = ensureLegacyColumnsForExistingTables(db);
        migratedTopicsColumn = res.migratedTopicsColumn;
        ensureLatestBaseSchema({ preMigration: true });
      }
      ensureMigrationMetaTables(db);
      // Sync historical floor entries into schema_migrations when upgrading from pre-runner DBs
      // or when PRAGMA user_version was explicitly rewound below recorded entries.
      if (hasMigrationsTable) {
        db.prepare("DELETE FROM schema_migrations WHERE version > ?").run(userVersion);
      } else {
        const seedStmt = db.prepare(
          "INSERT OR IGNORE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
        );
        for (const m of migrations) {
          if (appliedSet.has(m.version)) {
            seedStmt.run(m.version, m.name, migrationChecksum(m), now);
          }
        }
      }
    });

    // 6c. Execute each pending migration in strict order according to its declared mode.
    const appliedVersions: number[] = [];
    const ctx: LocalMigrationContext = {
      db,
      dataDir,
      now,
      stores,
      flags: {
        migratedTopicsColumn,
        needsMemoryEpisodesBackfill,
      },
    };

    for (const migration of pending) {
      try {
        if (migration.mode === "fk_off_rebuild") {
          db.exec("PRAGMA foreign_keys = OFF;");
          try {
            runTransactional(db, () => {
              migration.up(ctx);
              db.prepare(
                "INSERT OR REPLACE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
              ).run(migration.version, migration.name, migrationChecksum(migration), now);
              writeSchemaMetaValue(db, "schema_version", String(migration.version), now);
              writeSchemaMetaValue(db, "app_version", currentAppVersion, now);
              db.exec(`PRAGMA user_version = ${migration.version};`);
            });
          } finally {
            db.exec("PRAGMA foreign_keys = ON;");
          }
          const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
          if (fkViolations.length > 0) {
            throw new Error(`外键完整性校验失败（${fkViolations.length} 条异常引用）。`);
          }
        } else {
          runTransactional(db, () => {
            migration.up(ctx);
            db.prepare(
              "INSERT OR REPLACE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
            ).run(migration.version, migration.name, migrationChecksum(migration), now);
            writeSchemaMetaValue(db, "schema_version", String(migration.version), now);
            writeSchemaMetaValue(db, "app_version", currentAppVersion, now);
            db.exec(`PRAGMA user_version = ${migration.version};`);
          });
        }
        appliedVersions.push(migration.version);
      } catch (err) {
        throw new DatabaseMigrationError({
          message: err instanceof Error ? err.message : String(err),
          migrationVersion: migration.version,
          migrationName: migration.name,
          backupPath,
          cause: err,
        });
      }
    }

    // 6d. Converge all latest base tables, indexes, and triggers after pending migrations complete.
    runTransactional(db, () => {
      ensureLatestBaseSchema();
    });

    return {
      isFreshDb: false,
      fromVersion,
      toVersion: targetVersion,
      appliedVersions,
      backupPath,
    };
  } catch (err) {
    if (err instanceof DatabaseMigrationError || err instanceof DatabaseSchemaTooNewError) {
      throw err;
    }
    throw new DatabaseMigrationError({
      message: err instanceof Error ? err.message : String(err),
      backupPath,
      cause: err,
    });
  }
}
