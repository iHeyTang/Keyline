import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const PRE_MIGRATION_BACKUP_DIR_NAME = "db-backups";
export const MAX_PRE_MIGRATION_BACKUPS = 3;

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function pruneOldMigrationBackups(backupDir: string, keepCount = MAX_PRE_MIGRATION_BACKUPS): void {
  try {
    const entries = readdirSync(backupDir)
      .filter((name) => /^agent-pre-v\d+.*\.sqlite$/.test(name))
      .map((name) => {
        const fullPath = join(backupDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name, fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    for (const stale of entries.slice(keepCount)) {
      try {
        rmSync(stale.fullPath, { force: true });
      } catch {
        // Best-effort pruning
      }
    }
  } catch {
    // Ignore directory read error
  }
}

/**
 * Creates a self-contained SQLite snapshot before executing any schema/data migrations
 * on an existing database, keeping a rolling window of the most recent backups.
 */
export function createPreMigrationBackup(params: {
  db: DatabaseSync;
  dbPath: string;
  dataDir: string;
  fromVersion: number;
  toVersion: number;
  now?: number;
  keepCount?: number;
}): string | undefined {
  const { db, dbPath, dataDir, fromVersion, toVersion } = params;
  const now = params.now ?? Date.now();
  if (!existsSync(dbPath)) return undefined;
  try {
    if (statSync(dbPath).size === 0) return undefined;
  } catch {
    return undefined;
  }

  const backupDir = join(dataDir, PRE_MIGRATION_BACKUP_DIR_NAME);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const filename = `agent-pre-v${toVersion}-from-v${fromVersion}-${stamp}-${now}.sqlite`;
  const backupPath = join(backupDir, filename);

  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // Checkpoint is best-effort before VACUUM INTO / copy
  }

  try {
    db.exec(`VACUUM INTO '${escapeSqlStringLiteral(backupPath)}'`);
  } catch {
    copyFileSync(dbPath, backupPath);
  }

  try {
    chmodSync(backupPath, 0o600);
  } catch {
    // Ignore chmod error on non-POSIX filesystems
  }

  pruneOldMigrationBackups(backupDir, params.keepCount ?? MAX_PRE_MIGRATION_BACKUPS);
  return backupPath;
}
