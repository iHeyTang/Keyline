import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const DEV_IDENTIFIER = "dev.keyline.launcher.dev";
export const RELEASE_IDENTIFIER = "dev.keyline.launcher";

const SKILL_MARKER = ".keyline-managed";
const SKILL_OWNER_PREFIX = "managed-by:";

/**
 * Tables and columns in `agent.sqlite` that may persist internal absolute paths
 * under Keyline's `app_data_dir`. Only values whose prefix matches the source
 * data root are rewritten; external user project folders are never modified.
 */
const SQLITE_PATH_TARGETS = [
  { table: "organizations", columns: ["workspace_dir", "state_dir"] },
  { table: "agents", columns: ["default_cwd"] },
  { table: "channels", columns: ["default_cwd"] },
  { table: "task_projects", columns: ["default_cwd"] },
  { table: "runs", columns: ["workspace_path"] },
  { table: "background_tasks", columns: ["workspace_path"] },
  { table: "tool_registry", columns: ["package_dir", "source_ref"] },
  { table: "tool_drafts", columns: ["staging_dir"] },
  { table: "folder_watchers", columns: ["folder_path"] },
];

export function defaultDataDir(identifier) {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", identifier);
  }
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), identifier);
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), identifier);
}

export function remapPathPrefix(value, oldRoots, newRoot) {
  if (typeof value !== "string" || value.length === 0) return null;
  for (const oldRoot of oldRoots) {
    if (value === oldRoot) return newRoot;
    if (value.startsWith(`${oldRoot}/`) || value.startsWith(`${oldRoot}\\`)) {
      return `${newRoot}${value.slice(oldRoot.length)}`;
    }
  }
  return null;
}

function remapJsonValue(value, oldRoots, newRoot) {
  if (typeof value === "string") {
    const next = remapPathPrefix(value, oldRoots, newRoot);
    return next === null ? { changed: false, value } : { changed: true, value: next };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const res = remapJsonValue(item, oldRoots, newRoot);
      if (res.changed) changed = true;
      return res.value;
    });
    return { changed, value: changed ? mapped : value };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const res = remapJsonValue(v, oldRoots, newRoot);
      if (res.changed) changed = true;
      out[k] = res.value;
    }
    return { changed, value: changed ? out : value };
  }
  return { changed: false, value };
}

function listTableColumns(db, table) {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (!exists) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((r) => String(r.name)));
}

function countFilesRecursive(root) {
  let count = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        count += 1;
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        count += 1;
      }
    }
  };
  walk(root);
  return count;
}

function rewriteManagedSkillMarkers(root, fromOwner, toOwner) {
  let updated = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === SKILL_MARKER) {
        try {
          const content = readFileSync(full, "utf8").trim();
          if (content === `${SKILL_OWNER_PREFIX}${fromOwner}` || content === "managed-by-keyline") {
            writeFileSync(full, `${SKILL_OWNER_PREFIX}${toOwner}\n`, { encoding: "utf8", mode: 0o600 });
            updated += 1;
          }
        } catch { /* non-fatal */ }
      }
    }
  };
  walk(root);
  return updated;
}

function detectRunningKeylineProcesses(sourceDir, targetDir) {
  if (process.platform !== "darwin") return [];
  const raw = execFileSync("/bin/ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" });
  const hits = [];
  for (const line of raw.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[2];
    if (pid === process.pid) continue;
    const isAppBinary =
      cmd.includes("/Keyline.app/Contents/MacOS/")
      || cmd.includes("/Keyline Dev.app/Contents/MacOS/");
    const isAgentWorker =
      cmd.includes("agent-runner.mjs")
      && (cmd.includes(sourceDir) || cmd.includes(targetDir));
    if (isAppBinary || isAgentWorker) {
      hits.push({ pid, cmd });
    }
  }
  return hits;
}

function createMacKeychainAdapter(releaseAppPath) {
  const quoteSecurityArg = (value) => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return {
    get(service, account) {
      const result = spawnSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account, "-w"],
        { encoding: "utf8" },
      );
      if (result.status !== 0) return null;
      return result.stdout.replace(/\r?\n$/, "");
    },
    set(service, account, secret) {
      const hex = Buffer.from(secret, "utf8").toString("hex");
      const trusted = releaseAppPath && existsSync(releaseAppPath)
        ? ` -T ${quoteSecurityArg(releaseAppPath)}`
        : "";
      const command = `add-generic-password -U -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(account)} -X ${hex}${trusted}\n`;
      const result = spawnSync("/usr/bin/security", ["-i"], {
        input: command,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`写入正式版钥匙串凭据 ${account} 失败：${(result.stderr || "").trim() || result.status}`);
      }
    },
  };
}

function collectCredentialKeys(db) {
  const cols = listTableColumns(db, "platform_endpoints");
  if (!cols.has("credential_key")) return [];
  const rows = db
    .prepare("SELECT DISTINCT credential_key FROM platform_endpoints WHERE credential_key IS NOT NULL AND trim(credential_key) != ''")
    .all();
  return rows.map((row) => String(row.credential_key).trim()).filter(Boolean);
}

function inspectOrRemapSqlite(db, oldRoots, newRoot, dryRun) {
  const pathRemaps = {};
  let totalPathRewrites = 0;

  const apply = () => {
    for (const { table, columns } of SQLITE_PATH_TARGETS) {
      const available = listTableColumns(db, table);
      const activeCols = columns.filter((c) => available.has(c));
      if (activeCols.length === 0) continue;

      const rows = db.prepare(`SELECT rowid AS _rid, ${activeCols.join(", ")} FROM ${table}`).all();
      for (const row of rows) {
        const updates = [];
        const params = [];
        for (const col of activeCols) {
          const next = remapPathPrefix(row[col], oldRoots, newRoot);
          if (next !== null) {
            updates.push(`${col} = ?`);
            params.push(next);
            const key = `${table}.${col}`;
            pathRemaps[key] = (pathRemaps[key] ?? 0) + 1;
            totalPathRewrites += 1;
          }
        }
        if (!dryRun && updates.length > 0) {
          params.push(row._rid);
          db.prepare(`UPDATE ${table} SET ${updates.join(", ")} WHERE rowid = ?`).run(...params);
        }
      }
    }

    const settingsCols = listTableColumns(db, "agent_workspace_settings");
    if (settingsCols.has("key") && settingsCols.has("value_json")) {
      const rows = db.prepare("SELECT key, value_json FROM agent_workspace_settings").all();
      for (const row of rows) {
        if (typeof row.value_json !== "string") continue;
        try {
          const parsed = JSON.parse(row.value_json);
          const mapped = remapJsonValue(parsed, oldRoots, newRoot);
          if (mapped.changed) {
            pathRemaps["agent_workspace_settings.value_json"] =
              (pathRemaps["agent_workspace_settings.value_json"] ?? 0) + 1;
            totalPathRewrites += 1;
            if (!dryRun) {
              db.prepare("UPDATE agent_workspace_settings SET value_json = ? WHERE key = ?")
                .run(JSON.stringify(mapped.value), row.key);
            }
          }
        } catch { /* ignore non-JSON rows */ }
      }
    }
  };

  if (dryRun) {
    apply();
  } else {
    db.exec("BEGIN IMMEDIATE");
    try {
      apply();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return { totalPathRewrites, pathRemaps };
}

function inspectActiveDevAutomations(db) {
  const count = (table, whereSql) => {
    const cols = listTableColumns(db, table);
    if (!cols.has("enabled")) return 0;
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${whereSql}`).get();
    return Number(row?.cnt ?? 0);
  };
  return {
    connectorBindings: count("partner_bindings", "enabled != 0"),
    schedules: count("task_schedules", "enabled != 0"),
    folderWatchers: count("folder_watchers", "enabled != 0"),
  };
}

function disableDevAutomations(db) {
  const disabled = { connectorBindings: 0, schedules: 0, folderWatchers: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    if (listTableColumns(db, "partner_bindings").has("enabled")) {
      const res = db.prepare("UPDATE partner_bindings SET enabled = 0 WHERE enabled != 0").run();
      disabled.connectorBindings = Number(res.changes ?? 0);
    }
    if (listTableColumns(db, "platform_endpoints").has("status")) {
      db.prepare("UPDATE platform_endpoints SET status = 'idle', last_error = NULL").run();
    }
    if (listTableColumns(db, "task_schedules").has("enabled")) {
      const res = db.prepare("UPDATE task_schedules SET enabled = 0 WHERE enabled != 0").run();
      disabled.schedules = Number(res.changes ?? 0);
    }
    if (listTableColumns(db, "folder_watchers").has("enabled")) {
      const res = db.prepare("UPDATE folder_watchers SET enabled = 0 WHERE enabled != 0").run();
      disabled.folderWatchers = Number(res.changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return disabled;
}

function hasNonEmptyDirectory(dir) {
  if (!existsSync(dir)) return false;
  try {
    return statSync(dir).isDirectory() && readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export function migrateKeylineData(options = {}) {
  const sourceDir = resolve(options.sourceDir ?? defaultDataDir(DEV_IDENTIFIER));
  const targetDir = resolve(options.targetDir ?? defaultDataDir(RELEASE_IDENTIFIER));
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const keepDevActive = Boolean(options.keepDevActive);
  const skipKeychain = Boolean(options.skipKeychain);
  const skipProcessCheck = Boolean(options.skipProcessCheck);
  const sourceKeychainService = options.sourceKeychainService ?? `${DEV_IDENTIFIER}.connector`;
  const targetKeychainService = options.targetKeychainService ?? `${RELEASE_IDENTIFIER}.connector`;
  const releaseAppPath = options.releaseAppPath ?? "/Applications/Keyline.app";

  if (sourceDir === targetDir) {
    throw new Error("源目录与目标目录相同，取消迁移。");
  }
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`找不到 Keyline Dev 数据目录：${sourceDir}`);
  }
  if (!skipProcessCheck) {
    const running = detectRunningKeylineProcesses(sourceDir, targetDir);
    if (running.length > 0) {
      const details = running.map((item) => `PID ${item.pid}`).join("、");
      throw new Error(`检测到 Keyline 或 Keyline Dev 仍在运行（${details}）。请先完全退出两个应用后再执行迁移，以避免 SQLite 数据损坏。`);
    }
  }
  const targetAlreadyHasData = hasNonEmptyDirectory(targetDir);
  if (targetAlreadyHasData && !force) {
    throw new Error(
      `正式版数据目录已存在且非空：${targetDir}\n为防止误覆盖正式数据，已中止迁移。如确认要用 Keyline Dev 数据替换（会自动备份旧目录），请追加 --force。`,
    );
  }

  const oldRoots = [...new Set([sourceDir, realpathSync(sourceDir)])].sort((a, b) => b.length - a.length);
  const newRoot = targetDir;
  const sourceDbPath = join(sourceDir, "agent", "agent.sqlite");
  const hasAgentDb = existsSync(sourceDbPath);
  const fileCount = countFilesRecursive(sourceDir);

  if (dryRun) {
    let pathSummary = { totalPathRewrites: 0, pathRemaps: {} };
    let credentialKeys = [];
    let devActive = { connectorBindings: 0, schedules: 0, folderWatchers: 0 };
    if (hasAgentDb) {
      const db = new DatabaseSync(sourceDbPath, { readOnly: true });
      try {
        pathSummary = inspectOrRemapSqlite(db, oldRoots, newRoot, true);
        credentialKeys = collectCredentialKeys(db);
        devActive = inspectActiveDevAutomations(db);
      } finally {
        db.close();
      }
    }
    return {
      dryRun: true,
      sourceDir,
      targetDir,
      backupDir: null,
      fileCount,
      hasAgentDb,
      totalPathRewrites: pathSummary.totalPathRewrites,
      pathRemaps: pathSummary.pathRemaps,
      skillMarkersUpdated: 0,
      credentialKeysFound: credentialKeys,
      keychainCopied: 0,
      keychainMissing: [],
      devDisabled: keepDevActive ? { connectorBindings: 0, schedules: 0, folderWatchers: 0 } : devActive,
      devWouldPause: !keepDevActive,
    };
  }

  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stagingDir = join(parentDir, `.keyline-migrate-staging-${process.pid}-${Date.now()}`);
  let backupDir = null;
  let promoted = false;

  try {
    cpSync(sourceDir, stagingDir, { recursive: true, preserveTimestamps: true });

    let pathSummary = { totalPathRewrites: 0, pathRemaps: {} };
    let credentialKeys = [];
    const stagedDbPath = join(stagingDir, "agent", "agent.sqlite");
    if (hasAgentDb && existsSync(stagedDbPath)) {
      const db = new DatabaseSync(stagedDbPath);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        pathSummary = inspectOrRemapSqlite(db, oldRoots, newRoot, false);
        credentialKeys = collectCredentialKeys(db);
        const integrity = db.prepare("PRAGMA integrity_check").get();
        const integrityValue = integrity ? Object.values(integrity)[0] : null;
        if (integrityValue !== "ok") {
          throw new Error(`迁移后的 agent.sqlite 完整性校验未通过：${String(integrityValue)}`);
        }
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }
      rmSync(`${stagedDbPath}-wal`, { force: true });
      rmSync(`${stagedDbPath}-shm`, { force: true });
    }

    const skillMarkersUpdated = rewriteManagedSkillMarkers(stagingDir, DEV_IDENTIFIER, RELEASE_IDENTIFIER);

    let keychainCopied = 0;
    const keychainMissing = [];
    if (!skipKeychain && credentialKeys.length > 0 && (options.keychain || process.platform === "darwin")) {
      const keychain = options.keychain ?? createMacKeychainAdapter(releaseAppPath);
      for (const account of credentialKeys) {
        const secret = keychain.get(sourceKeychainService, account);
        if (secret === null || secret === undefined || secret === "") {
          keychainMissing.push(account);
          continue;
        }
        keychain.set(targetKeychainService, account, secret);
        keychainCopied += 1;
      }
    }

    if (existsSync(targetDir)) {
      backupDir = join(parentDir, `${RELEASE_IDENTIFIER}.backup-${stamp}`);
      renameSync(targetDir, backupDir);
    }
    try {
      renameSync(stagingDir, targetDir);
      promoted = true;
    } catch (error) {
      if (backupDir && existsSync(backupDir) && !existsSync(targetDir)) {
        try {
          renameSync(backupDir, targetDir);
          backupDir = null;
        } catch { /* retain backupDir path in error context */ }
      }
      throw error;
    }

    let devDisabled = { connectorBindings: 0, schedules: 0, folderWatchers: 0 };
    if (!keepDevActive && hasAgentDb) {
      const devDb = new DatabaseSync(sourceDbPath);
      try {
        devDisabled = disableDevAutomations(devDb);
        devDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        devDb.close();
      }
    }

    return {
      dryRun: false,
      sourceDir,
      targetDir,
      backupDir,
      fileCount,
      hasAgentDb,
      totalPathRewrites: pathSummary.totalPathRewrites,
      pathRemaps: pathSummary.pathRemaps,
      skillMarkersUpdated,
      credentialKeysFound: credentialKeys,
      keychainCopied,
      keychainMissing,
      devDisabled,
      devWouldPause: !keepDevActive,
    };
  } finally {
    if (!promoted && existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

function printHelp() {
  console.log([
    "用法：npm run migrate:dev-to-release -- [选项]",
    "",
    "将当前 Keyline Dev（dev.keyline.launcher.dev）的数据安全迁移到正式版（dev.keyline.launcher）：",
    "  1. 完整复制数据目录（对话、伙伴、记忆、技能、小工具、快记、剪贴板历史、快捷键/手势配置）",
    "  2. 自动将正式版 agent.sqlite 中的内部路径从 dev 目录重映射到正式版目录（不改动外部项目目录）",
    "  3. 复制 macOS 钥匙串中的连接器密钥（dev.keyline.launcher.dev.connector → dev.keyline.launcher.connector）",
    "  4. 保留 Keyline Dev 全部历史数据，但默认暂停 Dev 中的外部连接器、定时任务与目录监听，避免与正式版双发",
    "",
    "选项：",
    "  --dry-run          预演检查，只输出迁移报告，不做任何写入",
    "  --force            若正式版目录已存在，先自动备份后再覆盖写入",
    "  --keep-dev-active  迁移后不暂停 Keyline Dev 里的连接器/定时任务/监听（谨慎使用）",
    "  --skip-keychain    跳过 macOS 钥匙串凭据复制",
    "  --help             显示帮助信息",
  ].join("\n"));
}

function main() {
  const args = process.argv.slice(2);
  const allowed = new Set(["--dry-run", "--force", "--keep-dev-active", "--skip-keychain", "--help"]);
  for (const arg of args) {
    if (!allowed.has(arg)) {
      throw new Error(`不支持的参数：${arg}。运行 --help 查看支持的选项。`);
    }
  }
  if (args.includes("--help")) {
    printHelp();
    return;
  }

  const summary = migrateKeylineData({
    dryRun: args.includes("--dry-run"),
    force: args.includes("--force"),
    keepDevActive: args.includes("--keep-dev-active"),
    skipKeychain: args.includes("--skip-keychain"),
  });

  const prefix = summary.dryRun ? "[预演 Dry-Run]" : "[迁移完成]";
  console.log(`${prefix} 源目录：${summary.sourceDir}`);
  console.log(`${prefix} 目标目录：${summary.targetDir}`);
  if (summary.backupDir) {
    console.log(`${prefix} 原正式版目录已备份至：${summary.backupDir}`);
  }
  console.log(`${prefix} 数据文件数：${summary.fileCount}`);
  console.log(`${prefix} SQLite 内部路径重映射：${summary.totalPathRewrites} 处`);
  for (const [field, count] of Object.entries(summary.pathRemaps)) {
    console.log(`  - ${field}: ${count}`);
  }
  if (summary.skillMarkersUpdated > 0) {
    console.log(`${prefix} 受管技能归属标记已更新：${summary.skillMarkersUpdated} 处`);
  }
  console.log(
    `${prefix} 钥匙串连接器凭据：发现 ${summary.credentialKeysFound.length} 项`
    + (summary.dryRun ? "" : `，已复制 ${summary.keychainCopied} 项`),
  );
  if (summary.keychainMissing.length > 0) {
    console.log(`  - 未在开发版钥匙串中找到（已跳过）：${summary.keychainMissing.join(", ")}`);
  }
  if (summary.devWouldPause) {
    const action = summary.dryRun ? "将自动暂停" : "已自动暂停";
    console.log(
      `${prefix} Keyline Dev 防双发：${action} 连接器绑定 ${summary.devDisabled.connectorBindings} 个、`
      + `定时任务 ${summary.devDisabled.schedules} 个、目录监听 ${summary.devDisabled.folderWatchers} 个（历史数据完整保留）。`,
    );
  } else {
    console.log(`${prefix} 已按 --keep-dev-active 保留 Keyline Dev 的连接器与自动化激活状态。`);
  }
  if (!summary.dryRun) {
    console.log("提示：内置浏览器 Cookie 按 Bundle ID 存放在系统 WebKit 中，正式版首次打开内嵌网页时按需重新登录即可。");
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
