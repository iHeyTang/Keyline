import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DEV_IDENTIFIER, migrateKeylineData, RELEASE_IDENTIFIER, remapPathPrefix } from "./migrate-dev-to-release.mjs";

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-migrate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedDevFixture(sourceDir, externalProjectDir) {
  mkdirSync(join(sourceDir, "agent", "workspaces", "org-main", ".agents", "skills", "custom-skill"), { recursive: true });
  mkdirSync(join(sourceDir, "agent", "runtime-state", "orgs", "org-main"), { recursive: true });
  mkdirSync(join(sourceDir, "agent", "micro-tools", "my-tool"), { recursive: true });
  mkdirSync(join(sourceDir, "keyline-extensions", "extension-keyline.snippets"), { recursive: true });

  writeFileSync(
    join(sourceDir, "agent", "workspaces", "org-main", ".agents", "skills", "custom-skill", ".keyline-managed"),
    `managed-by:${DEV_IDENTIFIER}\n`,
  );
  writeFileSync(join(sourceDir, "launcher-shortcut.json"), JSON.stringify({ kind: "doubleCommand" }));

  const dbPath = join(sourceDir, "agent", "agent.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE organizations (id TEXT PRIMARY KEY, workspace_dir TEXT, state_dir TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY, default_cwd TEXT);
    CREATE TABLE channels (id TEXT PRIMARY KEY, default_cwd TEXT);
    CREATE TABLE task_projects (id TEXT PRIMARY KEY, default_cwd TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, workspace_path TEXT);
    CREATE TABLE background_tasks (id TEXT PRIMARY KEY, workspace_path TEXT);
    CREATE TABLE tool_registry (id TEXT PRIMARY KEY, package_dir TEXT, source_ref TEXT);
    CREATE TABLE tool_drafts (id TEXT PRIMARY KEY, staging_dir TEXT);
    CREATE TABLE folder_watchers (id TEXT PRIMARY KEY, folder_path TEXT, enabled INTEGER NOT NULL);
    CREATE TABLE task_schedules (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
    CREATE TABLE platform_endpoints (id TEXT PRIMARY KEY, credential_key TEXT NOT NULL, status TEXT NOT NULL, last_error TEXT);
    CREATE TABLE partner_bindings (id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL, enabled INTEGER NOT NULL);
    CREATE TABLE agent_workspace_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
  `);

  db.prepare("INSERT INTO organizations VALUES (?, ?, ?)").run(
    "org:main",
    join(sourceDir, "agent", "workspaces", "org-main"),
    join(sourceDir, "agent", "runtime-state", "orgs", "org-main"),
  );
  db.prepare("INSERT INTO organizations VALUES (?, ?, ?)").run(
    "org:external",
    externalProjectDir,
    join(sourceDir, "agent", "runtime-state", "orgs", "org-ext"),
  );
  db.prepare("INSERT INTO agents VALUES (?, ?)").run("agent:coder", externalProjectDir);
  db.prepare("INSERT INTO agents VALUES (?, ?)").run("agent:writer", join(sourceDir, "agent", "workspaces", "org-main", "agents", "writer"));
  db.prepare("INSERT INTO channels VALUES (?, ?)").run("ch:1", externalProjectDir);
  db.prepare("INSERT INTO task_projects VALUES (?, ?)").run("proj:1", externalProjectDir);
  db.prepare("INSERT INTO runs VALUES (?, ?)").run("run:1", join(sourceDir, "agent", "runtime-state", "orgs", "org-main", "worktrees", "run-1"));
  db.prepare("INSERT INTO background_tasks VALUES (?, ?)").run("task:1", join(sourceDir, "agent", "workspaces", "org-main", "matters", "t1"));
  db.prepare("INSERT INTO tool_registry VALUES (?, ?, ?)").run(
    "tool:1",
    join(sourceDir, "agent", "micro-tools", "my-tool"),
    "local",
  );
  db.prepare("INSERT INTO tool_drafts VALUES (?, ?)").run("draft:1", join(sourceDir, "agent", "drafts", "d1"));
  db.prepare("INSERT INTO folder_watchers VALUES (?, ?, ?)").run("fw:1", externalProjectDir, 1);
  db.prepare("INSERT INTO task_schedules VALUES (?, ?)").run("sch:1", 1);
  db.prepare("INSERT INTO platform_endpoints VALUES (?, ?, ?, ?)").run("ep:feishu", "connector:ep:feishu", "connected", null);
  db.prepare("INSERT INTO platform_endpoints VALUES (?, ?, ?, ?)").run("ep:wechat", "connector:ep:wechat", "connected", "retry");
  db.prepare("INSERT INTO partner_bindings VALUES (?, ?, ?)").run("pb:1", "ep:feishu", 1);
  db.prepare("INSERT INTO partner_bindings VALUES (?, ?, ?)").run("pb:2", "ep:wechat", 1);
  db.prepare("INSERT INTO agent_workspace_settings VALUES (?, ?)").run(
    "custom_paths",
    JSON.stringify({ internal: join(sourceDir, "agent", "cache"), external: externalProjectDir }),
  );
  db.close();
}

test("remapPathPrefix rewrites only exact source root prefix and ignores external paths", () => {
  const oldRoot = "/Users/demo/Library/Application Support/dev.keyline.launcher.dev";
  const newRoot = "/Users/demo/Library/Application Support/dev.keyline.launcher";
  assert.equal(remapPathPrefix(oldRoot, [oldRoot], newRoot), newRoot);
  assert.equal(
    remapPathPrefix(`${oldRoot}/agent/workspaces/main`, [oldRoot], newRoot),
    `${newRoot}/agent/workspaces/main`,
  );
  assert.equal(remapPathPrefix(`${oldRoot}.extra/foo`, [oldRoot], newRoot), null);
  assert.equal(remapPathPrefix("/Users/demo/Code/Keyline", [oldRoot], newRoot), null);
});

test("migrateKeylineData supports dry-run, remaps internal SQLite paths, copies keychain, and pauses Dev automations", (t) => {
  const root = tempRoot(t);
  const sourceDir = join(root, DEV_IDENTIFIER);
  const targetDir = join(root, RELEASE_IDENTIFIER);
  const externalProjectDir = join(root, "CodeRepo", "Keyline");
  mkdirSync(externalProjectDir, { recursive: true });
  seedDevFixture(sourceDir, externalProjectDir);

  const keychainStore = new Map([
    [`${DEV_IDENTIFIER}.connector::connector:ep:feishu`, '{"appSecret":"sec-feishu"}'],
    [`${DEV_IDENTIFIER}.connector::connector:ep:wechat`, '{"botToken":"tok-wechat"}'],
  ]);
  const keychain = {
    get: (service, account) => keychainStore.get(`${service}::${account}`) ?? null,
    set: (service, account, value) => { keychainStore.set(`${service}::${account}`, value); },
  };

  // 1. Dry-run makes zero changes
  const preview = migrateKeylineData({
    sourceDir,
    targetDir,
    dryRun: true,
    skipProcessCheck: true,
    keychain,
  });
  assert.equal(preview.dryRun, true);
  assert.equal(existsSync(targetDir), false);
  assert.ok(preview.totalPathRewrites >= 8);
  assert.deepEqual(preview.credentialKeysFound.sort(), ["connector:ep:feishu", "connector:ep:wechat"]);
  assert.deepEqual(preview.devDisabled, { connectorBindings: 2, schedules: 1, folderWatchers: 1 });

  // 2. Real migration copies files, remaps internal paths, copies keychain, and pauses Dev side only
  const result = migrateKeylineData({
    sourceDir,
    targetDir,
    skipProcessCheck: true,
    keychain,
  });
  assert.equal(result.dryRun, false);
  assert.equal(result.backupDir, null);
  assert.equal(result.keychainCopied, 2);
  assert.equal(result.skillMarkersUpdated, 1);
  assert.deepEqual(result.devDisabled, { connectorBindings: 2, schedules: 1, folderWatchers: 1 });
  assert.equal(
    keychainStore.get(`${RELEASE_IDENTIFIER}.connector::connector:ep:feishu`),
    '{"appSecret":"sec-feishu"}',
  );
  assert.equal(
    keychainStore.get(`${RELEASE_IDENTIFIER}.connector::connector:ep:wechat`),
    '{"botToken":"tok-wechat"}',
  );
  // Original Dev keychain entries stay intact
  assert.equal(
    keychainStore.get(`${DEV_IDENTIFIER}.connector::connector:ep:feishu`),
    '{"appSecret":"sec-feishu"}',
  );

  // Check migrated Release skill marker
  const migratedMarker = readFileSync(
    join(targetDir, "agent", "workspaces", "org-main", ".agents", "skills", "custom-skill", ".keyline-managed"),
    "utf8",
  ).trim();
  assert.equal(migratedMarker, `managed-by:${RELEASE_IDENTIFIER}`);

  // Check migrated Release SQLite DB
  const releaseDb = new DatabaseSync(join(targetDir, "agent", "agent.sqlite"), { readOnly: true });
  try {
    const orgMain = releaseDb.prepare("SELECT workspace_dir, state_dir FROM organizations WHERE id = 'org:main'").get();
    assert.equal(orgMain.workspace_dir, join(targetDir, "agent", "workspaces", "org-main"));
    assert.equal(orgMain.state_dir, join(targetDir, "agent", "runtime-state", "orgs", "org-main"));

    const orgExt = releaseDb.prepare("SELECT workspace_dir, state_dir FROM organizations WHERE id = 'org:external'").get();
    assert.equal(orgExt.workspace_dir, externalProjectDir);
    assert.equal(orgExt.state_dir, join(targetDir, "agent", "runtime-state", "orgs", "org-ext"));

    const coder = releaseDb.prepare("SELECT default_cwd FROM agents WHERE id = 'agent:coder'").get();
    assert.equal(coder.default_cwd, externalProjectDir);
    const writer = releaseDb.prepare("SELECT default_cwd FROM agents WHERE id = 'agent:writer'").get();
    assert.equal(writer.default_cwd, join(targetDir, "agent", "workspaces", "org-main", "agents", "writer"));

    const settings = JSON.parse(
      releaseDb.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'custom_paths'").get().value_json,
    );
    assert.equal(settings.internal, join(targetDir, "agent", "cache"));
    assert.equal(settings.external, externalProjectDir);

    // Release keeps all bindings, schedules, and watchers ACTIVE
    assert.equal(releaseDb.prepare("SELECT COUNT(*) AS c FROM partner_bindings WHERE enabled = 1").get().c, 2);
    assert.equal(releaseDb.prepare("SELECT COUNT(*) AS c FROM task_schedules WHERE enabled = 1").get().c, 1);
    assert.equal(releaseDb.prepare("SELECT COUNT(*) AS c FROM folder_watchers WHERE enabled = 1").get().c, 1);
  } finally {
    releaseDb.close();
  }

  // Check source Dev SQLite DB: history/paths preserved, automations safely paused
  const devDb = new DatabaseSync(join(sourceDir, "agent", "agent.sqlite"), { readOnly: true });
  try {
    const orgMain = devDb.prepare("SELECT workspace_dir FROM organizations WHERE id = 'org:main'").get();
    assert.equal(orgMain.workspace_dir, join(sourceDir, "agent", "workspaces", "org-main"));
    assert.equal(devDb.prepare("SELECT COUNT(*) AS c FROM partner_bindings WHERE enabled = 1").get().c, 0);
    assert.equal(devDb.prepare("SELECT COUNT(*) AS c FROM task_schedules WHERE enabled = 1").get().c, 0);
    assert.equal(devDb.prepare("SELECT COUNT(*) AS c FROM folder_watchers WHERE enabled = 1").get().c, 0);
    assert.equal(devDb.prepare("SELECT COUNT(*) AS c FROM platform_endpoints WHERE status = 'idle'").get().c, 2);
  } finally {
    devDb.close();
  }

  // 3. Running again without --force refuses to overwrite existing Release directory
  assert.throws(
    () => migrateKeylineData({ sourceDir, targetDir, skipProcessCheck: true, keychain }),
    /正式版数据目录已存在且非空/,
  );

  // 4. With --force, creates automatic backup before replacing
  const forced = migrateKeylineData({
    sourceDir,
    targetDir,
    force: true,
    skipProcessCheck: true,
    keychain,
  });
  assert.ok(forced.backupDir && existsSync(forced.backupDir));
  assert.ok(existsSync(join(targetDir, "agent", "agent.sqlite")));
});
