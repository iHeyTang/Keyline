export {
  DatabaseMigrationError,
  DatabaseSchemaTooNewError,
  LATEST_LOCAL_SCHEMA_VERSION,
  type LocalMigration,
  type LocalMigrationContext,
  type LocalMigrationMode,
  type LocalMigrationStores,
  type MigrationRunReport,
} from "./types.ts";
export {
  createPreMigrationBackup,
  MAX_PRE_MIGRATION_BACKUPS,
  PRE_MIGRATION_BACKUP_DIR_NAME,
} from "./backup.ts";
export {
  ensureLegacyColumnsForExistingTables,
  runConsolidatedLegacyDataRepairs,
  runLegacyTableRebuildsFkOff,
} from "./legacy-schema.ts";
export { LOCAL_MIGRATIONS } from "./registry.ts";
export { checkDatabaseDowngradeGuard, runLocalMigrations } from "./runner.ts";
