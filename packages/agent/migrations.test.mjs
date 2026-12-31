import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DatabaseSchemaTooNewError,
  LATEST_LOCAL_SCHEMA_VERSION,
  LOCAL_MIGRATIONS,
  MAX_PRE_MIGRATION_BACKUPS,
  PRE_MIGRATION_BACKUP_DIR_NAME,
} from "./migrations/index.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";


test("fresh AgentStore bootstraps latest schema cleanly with zero pre-migration backups and full metadata", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const store = new AgentStore(dir);
  const unregisterStoreCleanup = onCleanup(() => store.close());
  try {
    assert.equal(store.migrationReport.isFreshDb, true);
    assert.equal(store.migrationReport.fromVersion, 0);
    assert.equal(store.migrationReport.toVersion, LATEST_LOCAL_SCHEMA_VERSION);
    assert.equal(store.migrationReport.backupPath, undefined);

    const userVer = Number(store.db.prepare("PRAGMA user_version").get().user_version);
    assert.equal(userVer, LATEST_LOCAL_SCHEMA_VERSION);

    const appliedRows = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version ASC").all();
    assert.equal(appliedRows.length, LATEST_LOCAL_SCHEMA_VERSION);
    assert.equal(appliedRows[appliedRows.length - 1].version, LATEST_LOCAL_SCHEMA_VERSION);

    const metaRows = Object.fromEntries(
      store.db.prepare("SELECT key, value FROM schema_meta").all().map((r) => [r.key, r.value]),
    );
    assert.equal(metaRows.schema_version, String(LATEST_LOCAL_SCHEMA_VERSION));
    assert.ok(metaRows.app_version && metaRows.app_version.length > 0);
  } finally {
    store.close();
    unregisterStoreCleanup();
  }

  // Second open must be a zero-migration fast path with no backups created
  const reopened = new AgentStore(dir);
  const unregisterReopenedCleanup = onCleanup(() => reopened.close());
  try {
    assert.equal(reopened.migrationReport.isFreshDb, false);
    assert.deepEqual(reopened.migrationReport.appliedVersions, []);
    assert.equal(reopened.migrationReport.backupPath, undefined);
  } finally {
    reopened.close();
    unregisterReopenedCleanup();
  }
});

test("strict downgrade guard blocks opening DB newer than supported version via user_version, schema_migrations, or schema_meta", (t) => {
  for (const mode of ["user_version", "schema_migrations", "schema_meta"]) {
    const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
    const seed = new AgentStore(dir);
    const unregisterSeedCleanup = onCleanup(() => seed.close());
    seed.close();
    unregisterSeedCleanup();

    const dbPath = join(dir, "agent.sqlite");
    const raw = new DatabaseSync(dbPath);
    const unregisterRawCleanup = onCleanup(() => raw.close());
    const futureVersion = LATEST_LOCAL_SCHEMA_VERSION + 2;
    if (mode === "user_version") {
      raw.exec(`PRAGMA user_version = ${futureVersion};`);
    } else if (mode === "schema_migrations") {
      raw.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(futureVersion, "0099_future_feature", "deadbeef", Date.now());
    } else {
      raw.prepare("UPDATE schema_meta SET value = ? WHERE key = 'schema_version'")
        .run(String(futureVersion));
      raw.prepare("UPDATE schema_meta SET value = ? WHERE key = 'app_version'")
        .run("9.9.0");
    }
    raw.close();
    unregisterRawCleanup();

    const backupDir = join(dir, PRE_MIGRATION_BACKUP_DIR_NAME);
    assert.throws(
      () => new AgentStore(dir),
      (err) => {
        assert.ok(err instanceof DatabaseSchemaTooNewError, `expected DatabaseSchemaTooNewError for ${mode}`);
        assert.equal(err.code, "DB_SCHEMA_TOO_NEW");
        assert.equal(err.dbVersion, futureVersion);
        assert.equal(err.supportedVersion, LATEST_LOCAL_SCHEMA_VERSION);
        assert.match(err.message, /请升级到最新版 Keyline/);
        if (mode === "schema_meta") {
          assert.equal(err.dbAppVersion, "9.9.0");
          assert.match(err.message, /9\.9\.0/);
        }
        return true;
      },
    );

    // Must not create a backup or alter the database when blocked by downgrade guard
    let backupEntries = [];
    try { backupEntries = readdirSync(backupDir); } catch { backupEntries = []; }
    assert.equal(backupEntries.length, 0);
  }
});

test("upgrading an existing pre-v11 database creates a rolling pre-migration backup (capped at 3) and passes FK check", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const dbPath = join(dir, "agent.sqlite");
  const at = 1_700_000_000_000;

  // Build a realistic legacy v10 DB with pre-skillhub table, pre-secret_input approvals, and missing cloud_space_id
  const initial = new AgentStore(dir);
  const unregisterInitialCleanup = onCleanup(() => initial.close());
  const org = initial.workspace.upsertOrganization({ name: "老版本工作区", activate: true }, at);
  initial.workspace.upsertAgent({ orgId: org.id, name: "老伙伴" }, at + 1);
  initial.close();
  unregisterInitialCleanup();

  const backupDir = join(dir, PRE_MIGRATION_BACKUP_DIR_NAME);
  for (let i = 0; i < MAX_PRE_MIGRATION_BACKUPS + 2; i += 1) {
    const raw = new DatabaseSync(dbPath);
    const unregisterRawCleanup = onCleanup(() => raw.close());
    raw.exec("PRAGMA user_version = 10;");
    raw.prepare("UPDATE agents SET fallback_runtime_provider_ids_json = ? WHERE org_id = ?")
      .run(JSON.stringify(["rt:codex"]), org.id);
    raw.exec("DROP TABLE IF EXISTS schema_migrations;");
    raw.exec("DROP TABLE IF EXISTS schema_meta;");
    raw.close();
    unregisterRawCleanup();

    const upgraded = new AgentStore(dir);
    const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
    try {
      assert.equal(upgraded.migrationReport.isFreshDb, false);
      assert.ok(upgraded.migrationReport.appliedVersions.includes(LATEST_LOCAL_SCHEMA_VERSION));
      assert.ok(upgraded.migrationReport.backupPath);
      assert.equal(upgraded.db.prepare("PRAGMA foreign_key_check").all().length, 0);
      assert.equal(upgraded.workspace.findOrganization(org.id)?.name, "老版本工作区");
      const legacyAgent = upgraded.db.prepare("SELECT fallback_runtime_provider_ids_json FROM agents WHERE org_id = ?").get(org.id);
      assert.equal(legacyAgent.fallback_runtime_provider_ids_json, "[]");
      assert.equal(upgraded.workspace.listAgents(false, org.id)[0]?.fallbackRuntimeProviderIds, undefined);
    } finally {
      upgraded.close();
      unregisterUpgradedCleanup();
    }
  }

  const backups = readdirSync(backupDir).filter((f) => f.endsWith(".sqlite"));
  assert.equal(backups.length, MAX_PRE_MIGRATION_BACKUPS);
});

test("architecture guardrail: no sub-store initialize() runs ALTER TABLE or starts a nested BEGIN transaction", () => {
  const storeFiles = [
    "background-store.ts",
    "workspace-store.ts",
    "memory.ts",
    "skills.ts",
    "project-wiki-versions.ts",
    "connectors/connector-store.ts",
    "audit-store.ts",
    "web-watcher.ts",
    "async-wakeup-manager.ts",
    "signal-flow-store.ts",
    "staged-action-store.ts",
    "fts-search.ts",
  ];
  const baseDir = fileURLToPath(new URL("./", import.meta.url));
  for (const rel of storeFiles) {
    const src = readFileSync(join(baseDir, rel), "utf8");
    const initStart = src.indexOf("initialize(");
    assert.ok(initStart >= 0, `${rel} must define initialize()`);
    // Inspect the body of initialize() up to the next 2-space indented method header
    const afterInit = src.slice(initStart);
    const nextMethodMatch = afterInit.slice(20).match(/\n  (?:private |public |protected |async )?[a-zA-Z0-9_]+\(/);
    const initBody = nextMethodMatch ? afterInit.slice(0, 20 + nextMethodMatch.index) : afterInit;
    assert.doesNotMatch(initBody, /ALTER TABLE/i, `${rel} initialize() must not run ALTER TABLE — use packages/agent/migrations/`);
    assert.doesNotMatch(initBody, /BEGIN\s+IMMEDIATE|BEGIN\s+TRANSACTION|"BEGIN"/i, `${rel} initialize() must not start a nested transaction`);
  }
});

test("v22 upgrades rules and older runs without inventing comparison evidence", t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const at = Date.now();
  const rule = before.background.createSchedule({
    requestId: "legacy-rule", title: "旧巡检", text: "核对", startsAt: at + 1,
    cadence: "daily", timeZone: "Asia/Shanghai", onlyNotifyOnChange: true,
  }, at);
  before.background.recordScheduleResultFingerprint(rule.id, "legacy-result", false, at);
  const task = before.background.runScheduleNow(rule.id, at);
  before.db.exec(`
    DROP TABLE schedule_run_results;
    ALTER TABLE task_schedules DROP COLUMN result_config_revision;
    DELETE FROM schema_migrations WHERE version > 21;
    UPDATE schema_meta SET value = '21' WHERE key = 'schema_version';
    PRAGMA user_version = 21;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(upgraded.migrationReport.appliedVersions, LOCAL_MIGRATIONS.filter(m => m.version >= 22).map(m => m.version));
    assert.equal(upgraded.background.schedule(rule.id).lastResultHash, "legacy-result");
    assert.equal(upgraded.background.task(task.id).scheduleId, rule.id);
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS n FROM schedule_run_results").get().n, 0);
    assert.equal(upgraded.materializeSchedules(at + 1), true);
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS n FROM schedule_run_results").get().n, 1);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v23 preserves historical usage and distinguishes missing cache counters from reported zeroes", t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  before.db.exec(`
    ALTER TABLE usage_ledger DROP COLUMN cached_input_tokens;
    ALTER TABLE usage_ledger DROP COLUMN cache_write_tokens;
    INSERT INTO usage_ledger(id, provider_id, input_tokens, output_tokens, created_at)
      VALUES ('legacy', 'rt:codex', 1100, 120, 1);
    DELETE FROM schema_migrations WHERE version > 22;
    UPDATE schema_meta SET value = '22' WHERE key = 'schema_version';
    PRAGMA user_version = 22;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(upgraded.migrationReport.appliedVersions, LOCAL_MIGRATIONS.filter(m => m.version >= 23).map(m => m.version));
    assert.ok(upgraded.migrationReport.backupPath);
    upgraded.workspace.recordUsageLedger({ inputTokens: 1000, outputTokens: 20, cachedInputTokens: 800, cacheWriteTokens: 0 }, 2);
    upgraded.workspace.recordUsageLedger({ inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 75 }, 3);
    upgraded.workspace.recordUsageLedger({ inputTokens: 50 }, 4);
    upgraded.workspace.recordUsageLedger({ inputTokens: 25, cachedInputTokens: 10, cacheWriteTokens: -1 }, 5);
    const rows = upgraded.db.prepare(`SELECT input_tokens, output_tokens, cached_input_tokens, cache_write_tokens
      FROM usage_ledger ORDER BY created_at`).all();
    assert.deepEqual(rows.map(row => Object.values(row)), [
      [1100, 120, null, null],
      [1000, 20, 800, 0],
      [100, 0, 0, 75],
      [50, 0, null, null],
      [25, 0, 10, null],
    ]);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v11 upgrade retires the builtin clipboard tool and preserves unrelated pins", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const store = new AgentStore(dir);
  const unregisterStoreCleanup = onCleanup(() => store.close());
  const toolId = "keyline.clipboard-history";
  store.db.prepare(`INSERT INTO tool_registry (id, slug, title, source_kind, created_at, updated_at)
    VALUES (?, ?, 'Clipboard History', 'builtin', 1, 1)`).run(toolId, toolId);
  store.workspace.setLauncherPins([toolId, "keep-this-pin"]);
  store.db.exec("DELETE FROM schema_migrations WHERE version >= 12; PRAGMA user_version = 11;");
  store.close();
  unregisterStoreCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.equal(upgraded.workspace.findTool(toolId), undefined);
    assert.deepEqual(upgraded.workspace.getLauncherPins(), ["keep-this-pin"]);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v13 to v14 keeps published connector identities, bindings, records and cursors intact with an old-reader backup", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const seed = new AgentStore(dir);
  const unregisterSeedCleanup = onCleanup(() => seed.close());
  const platform = "ext:keyline-connector-notion";
  const ep = seed.connectors.upsertEndpoint({ platform, label: "Notion 1.0" });
  const org = seed.workspace.upsertOrganization({ name: "legacy" });
  const agent = seed.workspace.upsertAgent({ orgId: org.id, name: "legacy" });
  seed.db.prepare("INSERT INTO partner_bindings(id,agent_id,endpoint_id,created_at,updated_at) VALUES('test',?,?,1,1)")
    .run(agent.id, ep.id);
  seed.connectors.setCursor(ep.id, "poll_cursor", "v1-ok");
  const { record } = seed.connectors.recordEventIdempotent({
    endpointId: ep.id, externalEventId: "notion:legacy", sourceKind: "feed", text: "before", triageLevel: "P2",
  });
  seed.db.exec(`DROP TABLE connector_webhooks; DROP TABLE connector_inbox;
    DELETE FROM schema_migrations WHERE version>13;
    UPDATE schema_meta SET value='13' WHERE key='schema_version';
    PRAGMA user_version=13;`);
  seed.close();
  unregisterSeedCleanup();
  const store = new AgentStore(dir);
  const unregisterStoreCleanup = onCleanup(() => store.close());
  try {
    assert.ok(store.migrationReport.appliedVersions.includes(14));
    const before = new DatabaseSync(store.migrationReport.backupPath, { readOnly: true });
    const unregisterBeforeCleanup = onCleanup(() => before.close());
    try {
      assert.equal(before.prepare("PRAGMA user_version").get().user_version, 13);
      assert.equal(before.prepare("SELECT id FROM external_events").get().id, record.id);
    } finally {
      before.close();
      unregisterBeforeCleanup();
    }
    assert.equal(store.connectors.getEndpoint(ep.id).credentialKey, ep.credentialKey);
    assert.equal(store.connectors.listBindingsForEndpoint(ep.id)[0]?.id, "test");
    assert.equal(store.connectors.getCursor(ep.id, "poll_cursor"), "v1-ok");
    assert.equal(store.connectors.listEvents({ endpointId: ep.id })[0].id, record.id);
    assert.equal(store.connectors.inbox.pending(ep.id).length, 0);
    assert.equal(store.connectors.inbox.webhook(ep.id), undefined);
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    store.close();
    unregisterStoreCleanup();
  }
});

test("v14 webhook, cursor, pending event and verified identity survive v15 source migration", async t => {
  const { CONNECTOR_INBOX_V14 } = await import("./connectors/connector-inbox.ts");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const ep = old.connectors.upsertEndpoint({platform:"ext:example",label:"Account"});
  old.connectors.updateEndpointIdentity(ep.id,{externalAppId:"tenant",externalActorId:"actor"});
  old.connectors.setCursor(ep.id,"poll_cursor","2026-01-01");
  old.db.exec(`DROP TABLE connector_webhooks;
    DROP TABLE connector_delivered_flows;
    DROP TABLE connector_resource_heads;
    DELETE FROM schema_migrations WHERE version>14;
    UPDATE schema_meta SET value='14' WHERE key='schema_version';
    PRAGMA user_version=14;`);
  old.db.exec(CONNECTOR_INBOX_V14);
  const sub = {subscription_id:"hook-one", cloud_origin:"https://example.org",cloud_user:"owner",source:"alpha",actor:"actor",workspace:"tenant"};
  old.connectors.inbox.subscribe(ep.id,sub);
  old.connectors.inbox.synced(ep.id,"hook-one",true);
  old.db.prepare("INSERT INTO connector_inbox(endpoint_id,event_id,payload,received_at) VALUES (?,?,?,1)").run(ep.id,"first","{}");
  old.close();
  unregisterOldCleanup();
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  assert.ok(store.migrationReport.appliedVersions.includes(15));
  assert.equal(store.connectors.inbox.webhook(ep.id,"alpha").verified,1);
  assert.equal(store.connectors.getEndpoint(ep.id).externalActorId,"actor");
  assert.equal(store.connectors.getCursor(ep.id,"poll_cursor"),"2026-01-01");
  store.connectors.inbox.subscribe(ep.id,{...sub,source:"beta",subscription_id:"hook-two"});
  assert.equal(store.connectors.inbox.subscriptions(ep.id).length,2);
  assert.equal(store.connectors.inbox.pending(ep.id)[0].event_id,"first");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("v16 recovers plugin rules from their channel, suspends orphans and preserves global rules", async t => {
  const {handleCapabilityFlow} = await import("./plugins/capability-flows.ts");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const org = old.workspace.upsertOrganization({name:"Original workspace"});
  old.workspace.setActiveOrganizationId(org.id);
  const partner = old.workspace.upsertAgent({orgId:org.id,name:"Reader",description:"Read test pages"});
  const channel = old.workspace.ensureAgentDirectChannel(partner);
  const other = old.workspace.upsertOrganization({name:"Another workspace"});
  old.workspace.setActiveOrganizationId(other.id);
  const save = channelId => handleCapabilityFlow(old.signalFlows, "plugin_capability_flow_upsert", {
    agentId:partner.id, channelId, endpointId:"ep:ext:sample:123", slug:"sample", actionId:"page.read",
    enabled:true, paramsTemplate:{pageId:"{{payload.externalMessageId}}"},
  }, () => {}, channel.orgId).id;
  const valid = save(channel.id), orphan = save("channel:gone");
  const global = old.signalFlows.upsertFlow({title:"Shared",source:{kind:"webhook"},target:{kind:"create_matter"}});
  old.db.exec(`UPDATE signal_flow_rules SET org_id=NULL;
    DELETE FROM schema_migrations WHERE version>15;
    UPDATE schema_meta SET value='15' WHERE key='schema_version';
    PRAGMA user_version=15;`);
  old.close();
  unregisterOldCleanup();
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  assert.ok(store.migrationReport.appliedVersions.includes(16));
  assert.ok(store.migrationReport.backupPath);
  assert.equal(store.signalFlows.getFlow(valid).orgId,channel.orgId);
  assert.equal(store.signalFlows.getFlow(valid).enabled,true);
  assert.equal(store.signalFlows.getFlow(orphan).enabled,false);
  assert.deepEqual(store.signalFlows.listFlows({orgId:"unrelated"}).map(r=>r.id),[global.id]);
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(),[]);
});

test("v20 adds empty local delivery receipts without inferring acceptance from v19 result hashes", t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const { id } = old.createSchedule({
    requestId: "legacy", title: "旧规则", text: "检查库存", startsAt: Date.now() + 3600000,
    cadence: "daily", timeZone: "Asia/Shanghai", notifyConnectorBindingId: "old-binding",
  });
  old.background.recordScheduleResultFingerprint(id, "not-a-receipt", false, Date.now());
  const before = old.background.schedule(id);
  old.db.exec(`
    DROP TABLE automation_deliveries;
    DELETE FROM schema_migrations WHERE version > 19;
    UPDATE schema_meta SET value='19' WHERE key='schema_version';
    PRAGMA user_version=19;
  `);
  old.close();
  unregisterOldCleanup();
  const migrated = new AgentStore(dir);
  onCleanup(() => migrated.close());
  assert.ok(migrated.migrationReport.backupPath);
  assert.ok(migrated.migrationReport.appliedVersions.includes(20));
  assert.deepEqual(migrated.background.schedule(id), before);
  assert.deepEqual(migrated.db.prepare("SELECT * FROM automation_deliveries").all(), []);
  assert.deepEqual(migrated.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("v19 keeps v18 paused schedules and change baselines intact", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const { id } = old.createSchedule({
    requestId: "legacy", title: "存量规则", text: "核对库存", startsAt: Date.now() + 3600000,
    cadence: "daily", timeZone: "Asia/Shanghai", onlyNotifyOnChange: true,
  });
  old.setScheduleEnabled(id, false);
  old.background.recordScheduleToolOutputHash(id, "prior", false, Date.now());
  const before = old.background.schedule(id);
  old.db.exec(`
    ALTER TABLE task_schedules DROP COLUMN schedule_config_json;
    DELETE FROM schema_migrations WHERE version > 18;
    UPDATE schema_meta SET value='18' WHERE key='schema_version';
    PRAGMA user_version=18;
  `);
  old.close();
  unregisterOldCleanup();
  const migrated = new AgentStore(dir);
  onCleanup(() => migrated.close());
  assert.ok(migrated.migrationReport.backupPath);
  assert.ok(migrated.migrationReport.appliedVersions.includes(19));
  assert.deepEqual(migrated.background.schedule(id), before);
  assert.deepEqual(migrated.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("v18 adds durable partner creation to v17 without changing existing matter state", t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const task = old.createBackgroundTask({ requestId: "v17-demo", title: "保留", text: "历史事项" });
  old.db.exec(`
    DELETE FROM schema_migrations WHERE version > 17;
    UPDATE schema_meta SET value='17' WHERE key='schema_version';
    PRAGMA user_version=17;
  `);
  old.close();
  unregisterOldCleanup();
  const migrated = new AgentStore(dir);
  onCleanup(() => migrated.close());
  assert.ok(migrated.migrationReport.backupPath);
  assert.ok(migrated.migrationReport.appliedVersions.includes(18));
  assert.deepEqual(migrated.background.task(task.id), task);
  assert.equal(migrated.db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("v17 backs up an older endpoint table, keeps original account across restarts and refuses swapped actors", t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const source = old.connectors.upsertEndpoint({platform:"feishu",identityKind:"bot",label:"Original",
    externalAppId:"app:1",enabled:true,config:{ownerDmChatId:"original-chat"}});
  old.db.exec(`
    DROP TABLE connector_chat_origins;
    ALTER TABLE platform_endpoints RENAME COLUMN external_actor_id TO bot_open_id;
    UPDATE platform_endpoints SET bot_open_id='original-bot';
    DELETE FROM schema_migrations WHERE version>16;
    UPDATE schema_meta SET value='16' WHERE key='schema_version';
    PRAGMA user_version=16;
  `);
  old.close();
  unregisterOldCleanup();
  const migrated = new AgentStore(dir);
  const unregisterMigratedCleanup = onCleanup(() => migrated.close());
  assert.ok(migrated.migrationReport.backupPath);
  assert.ok(migrated.migrationReport.appliedVersions.includes(17));
  assert.equal(migrated.connectors.getEndpoint(source.id).externalActorId,"original-bot");
  assert.equal(migrated.connectors.getEndpoint(source.id).credentialKey,source.credentialKey);
  migrated.connectors.updateEndpointIdentity(source.id,{externalActorId:"replacement-bot"});
  migrated.close();
  unregisterMigratedCleanup();
  const reopened = new AgentStore(dir);
  onCleanup(() => reopened.close());
  assert.deepEqual(reopened.migrationReport.appliedVersions,[]);
  assert.equal(reopened.connectors.matchesChatOrigin(reopened.connectors.getEndpoint(source.id)),false);
  assert.deepEqual(reopened.db.prepare("PRAGMA foreign_key_check").all(),[]);
});

test("v21 indexes legacy task originals without reading blobs, retains inputs and prunes deleted tasks", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const org = old.workspace.upsertOrganization({ name: "在库工作区", activate: true });
  const original = old.createBackgroundTask({
    requestId: "legacy-source", orgId: org.id, title: "报价", text: "比价",
    attachments: [{ name: "供应商.txt", mimeType: "text/plain", base64: "YWJj" }],
  });
  for (const source of ["background_tasks", "agent_mailbox"]) {
    for (const event of ["insert", "update", "delete"]) {
      old.db.exec(`DROP TRIGGER work_history_${source}_${event}`);
    }
  }
  old.db.exec(`
    DROP TABLE work_history_inputs;
    DROP TABLE work_history_terms;
    DROP TABLE work_history_snapshots;
    DROP TABLE work_history_files;
    DELETE FROM schema_migrations WHERE version > 20;
    UPDATE schema_meta SET value='20' WHERE key='schema_version';
    PRAGMA user_version=20;
  `);
  old.close();
  unregisterOldCleanup();
  const migrated = new AgentStore(dir);
  onCleanup(() => migrated.close());
  assert.ok(migrated.migrationReport.backupPath);
  assert.ok(migrated.migrationReport.appliedVersions.includes(21));
  assert.equal(migrated.db.prepare("SELECT COUNT(hash) AS n FROM work_history_files").get().n, 0);
  const link = migrated.db.prepare("SELECT task_id,artifact_id FROM work_history_inputs").get();
  assert.equal(link.task_id, original.id);
  assert.equal(link.artifact_id, original.attachmentIds[0]);
  assert.deepEqual(migrated.background.task(original.id).attachmentIds, original.attachmentIds);
  migrated.db.prepare("DELETE FROM background_tasks WHERE id=?").run(original.id);
  assert.equal(migrated.db.prepare("SELECT COUNT(*) AS n FROM work_history_inputs").get().n, 0);
  assert.deepEqual(migrated.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("v24 unifies legacy official plugin slugs while preserving endpoint IDs, Keychain keys and channels", async (t) => {
  const { handleCapabilityFlow } = await import("./plugins/capability-flows.ts");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const old = new AgentStore(dir);
  const unregisterOldCleanup = onCleanup(() => old.close());
  const org = old.workspace.upsertOrganization({ name: "v23 工作区", activate: true });
  const agent = old.workspace.upsertAgent({ orgId: org.id, name: "协作伙伴" });
  const direct = old.workspace.ensureAgentDirectChannel(agent);

  const wxEp = old.connectors.upsertEndpoint({
    endpointId: "ep:ext:agent-wechat:cd45b243",
    platform: "ext:agent-wechat",
    label: "微信（Agent WeChat）",
    enabled: true,
  });
  const notionEp = old.connectors.upsertEndpoint({
    endpointId: "ep:ext:keyline-connector-notion:11223344",
    platform: "ext:keyline-connector-notion",
    label: "Notion",
    enabled: true,
  });

  const legacyChannelId = "ext:ext:agent-wechat:175e3b0d6d6b98";
  old.workspace.createChannel({
    id: legacyChannelId,
    orgId: org.id,
    title: "[微信插件] 余闲",
    kind: "direct",
    primaryAgentId: agent.id,
  });
  old.connectors.upsertChannelLink({
    channelId: legacyChannelId,
    agentId: agent.id,
    endpointId: wxEp.id,
    platform: "ext:agent-wechat",
    externalChatId: "wxid_7156541565211",
    sourceKind: "peer_dm",
    trustScope: "trusted_external",
    externalTitle: "[微信插件] 余闲",
  });
  old.connectors.upsertActorAlias({
    platform: "ext:agent-wechat",
    endpointId: wxEp.id,
    externalOpenId: "wxid_7156541565211",
    canonicalUserId: "wxid_7156541565211",
    displayName: "余闲",
  });
  const oldFlow = handleCapabilityFlow(old.signalFlows, "plugin_capability_flow_upsert", {
    agentId: agent.id,
    channelId: direct.id,
    endpointId: notionEp.id,
    slug: "keyline-connector-notion",
    actionId: "page.read",
    sourceId: "page.changed",
    enabled: true,
    paramsTemplate: { pageId: "{{payload.externalMessageId}}" },
  }, () => {}, direct.orgId);

  old.workspace.setWorkspaceSettingJson("template_remix_ledger_v1", {
    version: 1,
    records: [
      {
        id: "rec-wx",
        source: "cloud",
        templateSlug: "agent-wechat",
        templateTitle: "微信（Agent WeChat）",
        templateKind: "plugin",
        version: "0.2.7",
        installedAt: 1,
        entityIds: { partners: [], playbooks: [], tools: [], skills: [], automations: [], plugins: ["agent-wechat"] },
        pluginInstallIds: { "agent-wechat": "inst-1" },
      },
    ],
  });

  old.db.exec(`
    DELETE FROM schema_migrations WHERE version > 23;
    UPDATE schema_meta SET value = '23' WHERE key = 'schema_version';
    PRAGMA user_version = 23;
  `);
  old.close();
  unregisterOldCleanup();

  const migrated = new AgentStore(dir);
  onCleanup(() => migrated.close());
  assert.deepEqual(migrated.migrationReport.appliedVersions, LOCAL_MIGRATIONS.filter(m => m.version >= 24).map(m => m.version));
  assert.ok(migrated.migrationReport.backupPath);

  const migratedWx = migrated.connectors.getEndpoint(wxEp.id);
  assert.equal(migratedWx.platform, "ext:keyline-agent-wechat");
  assert.equal(migratedWx.id, "ep:ext:agent-wechat:cd45b243");
  assert.equal(migratedWx.credentialKey, "connector:ep:ext:agent-wechat:cd45b243");

  const migratedNotion = migrated.connectors.getEndpoint(notionEp.id);
  assert.equal(migratedNotion.platform, "ext:keyline-notion");
  assert.equal(migratedNotion.credentialKey, notionEp.credentialKey);

  const link = migrated.connectors.findChannelLinkByExternal(wxEp.id, "wxid_7156541565211", "");
  assert.equal(link.channelId, legacyChannelId);
  assert.equal(link.platform, "ext:keyline-agent-wechat");

  const aliasRow = migrated.db.prepare("SELECT platform FROM external_actor_aliases WHERE endpoint_id = ?").get(wxEp.id);
  assert.equal(aliasRow.platform, "ext:keyline-agent-wechat");

  const flowStatus = handleCapabilityFlow(migrated.signalFlows, "plugin_capability_flow_status", {
    agentId: agent.id,
    channelId: direct.id,
    endpointId: notionEp.id,
    slug: "keyline-notion",
    actionId: "page.read",
    sourceId: "page.changed",
  }, () => {}, direct.orgId);
  assert.equal(flowStatus.enabled, true);
  assert.notEqual(flowStatus.id, oldFlow.id);
  const migratedFlow = migrated.signalFlows.getFlow(flowStatus.id);
  assert.equal(migratedFlow.source.platform, "ext:keyline-notion");
  assert.equal(migratedFlow.target.plugin.slug, "keyline-notion");

  const ledger = migrated.workspace.getWorkspaceSettingJson("template_remix_ledger_v1");
  assert.equal(ledger.records[0].templateSlug, "keyline-agent-wechat");
  assert.deepEqual(ledger.records[0].entityIds.plugins, ["keyline-agent-wechat"]);
  assert.deepEqual(ledger.records[0].pluginInstallIds, { "keyline-agent-wechat": "inst-1" });
  assert.deepEqual(migrated.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("v25 upgrade adds parent_task_id, channels_parent_task_idx, last_reply_at, and last_viewed_at without failing on missing columns", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const org = before.workspace.upsertOrganization({ name: "v25 工作区", activate: true });
  const agent = before.workspace.upsertAgent({ orgId: org.id, name: "v25 伙伴" });
  const direct = before.workspace.ensureAgentDirectChannel(agent);
  const matter = before.createBackgroundTask({
    requestId: "v25-matter-1",
    orgId: org.id,
    title: "存量任务",
    text: "测试 v25 升级",
    channelId: direct.id,
    assigneeAgentId: agent.id,
  });

  // Simulate a genuine v25 database where channels lacked parent_task_id, last_reply_at, and last_viewed_at.
  before.db.exec(`
    DROP INDEX IF EXISTS channels_parent_task_idx;
    ALTER TABLE channels DROP COLUMN parent_task_id;
    ALTER TABLE channels DROP COLUMN last_reply_at;
    ALTER TABLE channels DROP COLUMN last_viewed_at;
    DELETE FROM schema_migrations WHERE version > 25;
    UPDATE schema_meta SET value = '25' WHERE key = 'schema_version';
    PRAGMA user_version = 25;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 26).map((m) => m.version),
    );
    assert.ok(upgraded.migrationReport.backupPath);

    const cols = new Set(upgraded.db.prepare("PRAGMA table_info(channels)").all().map((c) => c.name));
    assert.ok(cols.has("parent_task_id"));
    assert.ok(cols.has("last_reply_at"));
    assert.ok(cols.has("last_viewed_at"));

    const idx = upgraded.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'channels_parent_task_idx'",
    ).get();
    assert.equal(idx?.name, "channels_parent_task_idx");

    // Existing direct channel and new channel operations (side-chat + reply/view tracking) all work.
    assert.equal(upgraded.workspace.ensureAgentDirectChannel(agent).id, direct.id);
    const sideChat = upgraded.workspace.createChannel({
      orgId: org.id,
      parentTaskId: matter.id,
      kind: "direct",
      title: "任务侧栏讨论",
      primaryAgentId: agent.id,
    });
    assert.equal(sideChat.parentTaskId, matter.id);
    assert.deepEqual(upgraded.workspace.listChannels(false, org.id, matter.id).map((c) => c.id), [sideChat.id]);

    const replyAt = Date.now() + 1000;
    upgraded.workspace.recordChannelReply(direct.id, replyAt);
    const viewed = upgraded.workspace.markChannelViewed(direct.id, replyAt);
    assert.equal(viewed?.lastReplyAt, replyAt);
    assert.equal(viewed?.lastViewedAt, replyAt);
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v26 upgrade backfills missing last_reply_at and last_viewed_at columns on channels", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const org = before.workspace.upsertOrganization({ name: "v26 工作区", activate: true });
  const agent = before.workspace.upsertAgent({ orgId: org.id, name: "v26 伙伴" });
  const direct = before.workspace.ensureAgentDirectChannel(agent);

  before.db.exec(`
    ALTER TABLE channels DROP COLUMN last_reply_at;
    ALTER TABLE channels DROP COLUMN last_viewed_at;
    DELETE FROM schema_migrations WHERE version > 26;
    UPDATE schema_meta SET value = '26' WHERE key = 'schema_version';
    PRAGMA user_version = 26;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 27).map((m) => m.version),
    );
    const replyAt = Date.now() + 2000;
    upgraded.workspace.recordChannelReply(direct.id, replyAt);
    const viewed = upgraded.workspace.markChannelViewed(direct.id, replyAt);
    assert.equal(viewed?.lastReplyAt, replyAt);
    assert.equal(viewed?.lastViewedAt, replyAt);
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("pre-v11 upgrade succeeds even when legacy channels table lacks post-v11 parent_task_id column", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const org = before.workspace.upsertOrganization({ name: "真实 v10 工作区", activate: true });
  const agent = before.workspace.upsertAgent({ orgId: org.id, name: "v10 伙伴" });
  const direct = before.workspace.ensureAgentDirectChannel(agent);

  before.db.exec(`
    DROP INDEX IF EXISTS channels_parent_task_idx;
    ALTER TABLE channels DROP COLUMN parent_task_id;
    ALTER TABLE channels DROP COLUMN last_reply_at;
    ALTER TABLE channels DROP COLUMN last_viewed_at;
    DROP TABLE IF EXISTS schema_migrations;
    DROP TABLE IF EXISTS schema_meta;
    PRAGMA user_version = 10;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.equal(upgraded.migrationReport.isFreshDb, false);
    assert.ok(upgraded.migrationReport.appliedVersions.includes(26));
    assert.ok(upgraded.migrationReport.appliedVersions.includes(27));
    assert.equal(upgraded.workspace.ensureAgentDirectChannel(agent).id, direct.id);
    const idx = upgraded.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'channels_parent_task_idx'",
    ).get();
    assert.equal(idx?.name, "channels_parent_task_idx");
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v27 upgrade backfills missing reasoning_effort column on background_tasks", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const org = before.workspace.upsertOrganization({ name: "v27 工作区", activate: true });
  const agent = before.workspace.upsertAgent({ orgId: org.id, name: "v27 伙伴" });
  const task = before.createBackgroundTask({
    orgId: org.id,
    requestId: "req-v27-upgrade",
    title: "v27 任务",
    text: "测试迁移",
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
  });

  before.db.exec(`
    ALTER TABLE background_tasks DROP COLUMN reasoning_effort;
    DELETE FROM schema_migrations WHERE version > 27;
    UPDATE schema_meta SET value = '27' WHERE key = 'schema_version';
    PRAGMA user_version = 27;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 28).map((m) => m.version),
    );
    const updated = upgraded.setMatterReasoningEffort(task.id, "high");
    assert.equal(updated.task.reasoningEffort, "high");
    assert.equal(upgraded.background.task(task.id).reasoningEffort, "high");
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v31 upgrade cleans up persisted legacy root-failure escalation approvals into lightweight recovery state while preserving blocked DAG cards", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-gate-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const org = before.workspace.upsertOrganization({ name: "v30 工作区", activate: true });
  const agent = before.workspace.upsertAgent({ orgId: org.id, name: "superun 产品经理" });
  const direct = before.workspace.ensureAgentDirectChannel(agent);

  // 1. Standalone failed root Matter with a legacy pending 4-option escalation approval
  const rootFailed = before.createBackgroundTask({
    orgId: org.id,
    requestId: "req-v30-root-fail",
    title: "调研方案",
    text: "梳理调研方案",
    channelId: direct.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
  });
  before.failQueuedBackgroundTask(rootFailed.id, "本地 CLI 执行失败: workspace routing discovery timed out");
  before.updateMatterMeta(rootFailed.id, {
    matterPhase: "needs_boss",
    disposition: "needs_action",
    bossSummary: "待你拍板：本地 CLI 执行失败: workspace routing discovery timed out",
  });
  const legacyApproval = before.workspace.createApproval({
    channelId: direct.id,
    taskId: rootFailed.id,
    rootTaskId: rootFailed.id,
    agentId: agent.id,
    actionKind: "owner_escalation",
    title: "执行受阻，待你拍板",
    summary: "本地 CLI 执行失败: workspace routing discovery timed out",
    options: [
      { id: "retry", label: "补充要求后重试", tone: "primary", recommended: true },
      { id: "reassign", label: "更换伙伴重做", tone: "default" },
      { id: "skip", label: "跳过此步骤继续", tone: "default" },
      { id: "cancel", label: "终止此事项", tone: "destructive" },
    ],
    detail: { rootTaskId: rootFailed.id, failedTaskId: rootFailed.id, questionKind: "choice" },
  });
  before.workspace.sendMail({
    channelId: direct.id,
    taskId: rootFailed.id,
    rootTaskId: rootFailed.id,
    fromAgentId: agent.id,
    kind: "escalation",
    subject: "呈报老板拍板：执行受阻，待你拍板",
    body: "本地 CLI 执行失败",
    metadata: { approvalId: legacyApproval.id },
  });

  // 2. Multi-step DAG Matter with a queued downstream subtask MUST keep its pending approval
  const dagMatter = before.createBackgroundTask({
    orgId: org.id,
    requestId: "req-v30-dag-fail",
    title: "发版流水线",
    text: "跑测试并发布",
    channelId: direct.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
  });
  const step1 = before.createBackgroundTask({
    orgId: org.id,
    requestId: "req-v30-dag-step1",
    title: "联调测试",
    text: "跑联调",
    channelId: direct.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    parentTaskId: dagMatter.id,
    rootTaskId: dagMatter.id,
    taskKind: "subtask",
  });
  before.failQueuedBackgroundTask(step1.id, "连接测试库超时");
  before.createBackgroundTask({
    orgId: org.id,
    requestId: "req-v30-dag-step2",
    title: "打包发布",
    text: "发版",
    channelId: direct.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    parentTaskId: dagMatter.id,
    rootTaskId: dagMatter.id,
    taskKind: "subtask",
  });
  before.updateMatterMeta(dagMatter.id, { matterPhase: "needs_boss", disposition: "needs_action" });
  const dagApproval = before.workspace.createApproval({
    channelId: direct.id,
    taskId: step1.id,
    rootTaskId: dagMatter.id,
    agentId: agent.id,
    actionKind: "owner_escalation",
    title: "子步骤「联调测试」执行受阻，待你拍板",
    summary: "多次失败",
    options: [
      { id: "retry", label: "补充要求后重试", tone: "primary", recommended: true },
      { id: "skip", label: "跳过此步骤继续", tone: "default" },
    ],
    detail: { rootTaskId: dagMatter.id, failedTaskId: step1.id, questionKind: "choice" },
  });

  // Roll DB schema_version back to 30 and reopen to trigger v31
  before.db.exec(`
    DELETE FROM schema_migrations WHERE version > 30;
    UPDATE schema_meta SET value = '30' WHERE key = 'schema_version';
    PRAGMA user_version = 30;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.ok(upgraded.migrationReport.appliedVersions.includes(31));
    // Standalone root failure approval & escalation echo mail are cleaned up; matter moves to interrupted/needs_action
    assert.equal(upgraded.workspace.listApprovals({ rootTaskId: rootFailed.id }).length, 0);
    assert.equal(
      upgraded.workspace.listMail({ rootTaskId: rootFailed.id }).filter((m) => m.kind === "escalation").length,
      0,
    );
    const rootAfter = upgraded.background.task(rootFailed.id);
    assert.equal(rootAfter.matterPhase, "interrupted");
    assert.equal(rootAfter.disposition, "needs_action");
    assert.equal(rootAfter.bossSummary, "本地 CLI 执行失败: workspace routing discovery timed out");
    const rootXray = upgraded.getMatterXray(rootFailed.id);
    assert.equal(rootXray.matter.interactionState, "needs_review");
    assert.equal(rootXray.matter.pendingDecisionCount, 0);
    assert.equal(rootXray.decisions.length, 0);

    // Multi-step DAG blockage approval is preserved untouched
    const dagPending = upgraded.workspace.listApprovals({ rootTaskId: dagMatter.id, status: "pending" });
    assert.equal(dagPending.length, 1);
    assert.equal(dagPending[0].id, dagApproval.id);
    assert.equal(upgraded.background.task(dagMatter.id).matterPhase, "needs_boss");
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v36 upgrade adds execution_plan_json to background_tasks without disturbing existing matters", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-v36-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const channel = before.workspace.listChannels()[0];
  const agent = before.workspace.listAgents()[0];
  const matter = before.background.createTask({
    requestId: "v35-matter-1",
    title: "老版本任务",
    text: "继续推进",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    taskKind: "matter",
    matterPhase: "running",
  }, 1_000);
  before.db.exec(`
    ALTER TABLE background_tasks DROP COLUMN execution_plan_json;
    DELETE FROM schema_migrations WHERE version > 35;
    UPDATE schema_meta SET value = '35' WHERE key = 'schema_version';
    PRAGMA user_version = 35;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 36).map((m) => m.version),
    );
    assert.equal(upgraded.background.task(matter.id).title, "老版本任务");
    assert.equal(upgraded.background.task(matter.id).executionPlan, undefined);
    const saved = upgraded.recordMatterExecutionPlanFromTool(matter.id, {
      toolName: "update_plan",
      input: JSON.stringify({ items: [{ step: "核查状态", status: "in_progress" }] }),
      taskId: matter.id,
      agentId: agent.id,
      now: 2_000,
    });
    assert.equal(saved?.steps.length, 1);
    assert.equal(upgraded.background.task(matter.id).executionPlan?.steps[0]?.title, "核查状态");
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v37 upgrade merges legacy grouped async_wakeup_watches into single wakeup_waits with triggers and preserves signal tokens", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-v37-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const now = 1_700_000_000_000;

  before.db.exec(`
    DROP TABLE IF EXISTS wakeup_triggers;
    DROP TABLE IF EXISTS wakeup_waits;
    CREATE TABLE IF NOT EXISTS async_wakeup_watches (
      id TEXT PRIMARY KEY,
      group_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      label TEXT NOT NULL,
      reason TEXT,
      channel_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      target_agent_id TEXT NOT NULL,
      task_id TEXT,
      root_task_id TEXT,
      created_by_run_id TEXT,
      config_json TEXT NOT NULL,
      wake_prompt TEXT NOT NULL,
      interval_sec INTEGER,
      max_triggers INTEGER NOT NULL DEFAULT 1,
      trigger_count INTEGER NOT NULL DEFAULT 0,
      check_count INTEGER NOT NULL DEFAULT 0,
      consecutive_errors INTEGER NOT NULL DEFAULT 0,
      max_consecutive_errors INTEGER NOT NULL DEFAULT 5,
      baseline_hash TEXT,
      last_output_preview TEXT,
      last_summary TEXT,
      last_error TEXT,
      last_checked_at INTEGER,
      next_check_at INTEGER,
      last_triggered_at INTEGER,
      expires_at INTEGER,
      on_timeout TEXT NOT NULL DEFAULT 'wake',
      cancel_group_on_trigger INTEGER NOT NULL DEFAULT 1,
      signal_token TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  const insertLegacy = before.db.prepare(`INSERT INTO async_wakeup_watches (
    id, group_id, kind, status, label, channel_id, agent_id, target_agent_id,
    task_id, root_task_id, config_json, wake_prompt, interval_sec, max_triggers,
    check_count, expires_at, on_timeout, cancel_group_on_trigger, signal_token, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  // Grouped active pair where progress row (cancel_group_on_trigger=0) was created BEFORE terminal row (cancel_group_on_trigger=1)
  insertLegacy.run(
    "aw_mr780_feishu", "mr-780", "connector_event", "active",
    "监听知擎 A2A 群 @砚仔 回复", "channel:general", "agent:sec", "agent:sec",
    "matter-780", "matter-780", JSON.stringify({ platform: "feishu", textPattern: "780" }),
    "收到进展回复时先同步给用户", null, 8, 0, now + 7_200_000, "wake", 0, null, now - 5_000, now + 1_000,
  );
  insertLegacy.run(
    "aw_mr780_poll", "mr-780", "command_poll", "active",
    "监听 uxarts-agents MR !780 合入 master", "channel:general", "agent:sec", "agent:sec",
    "matter-780", "matter-780", JSON.stringify({ command: "echo opened", matchMode: "regex_match", matchPattern: "merged" }),
    "核实 MR !780 合并并清理工作树", 60, 1, 6, now + 3_600_000, "wake", 1, null, now, now + 10_000,
  );
  // Standalone webhook watch with live token
  insertLegacy.run(
    "aw_ci_hook", null, "webhook_signal", "active",
    "等待 CI 回调", "channel:general", "agent:sec", "agent:sec",
    "matter-ci", "matter-ci", JSON.stringify({ signalToken: "tok_live_secret_123" }),
    "处理 CI 回调", null, 1, 0, now + 3_600_000, "wake", 1, "tok_live_secret_123", now + 2_000, now + 2_000,
  );
  // Historical completed watch
  insertLegacy.run(
    "aw_old_done", "mr-780", "timer", "triggered",
    "旧定时任务", "channel:general", "agent:sec", "agent:sec",
    "matter-780", "matter-780", JSON.stringify({ wakeAt: now - 5_000 }),
    "旧提示", null, 1, 1, null, "wake", 1, null, now - 60_000, now - 5_000,
  );

  before.db.exec(`
    DELETE FROM schema_migrations WHERE version > 36;
    UPDATE schema_meta SET value = '36' WHERE key = 'schema_version';
    PRAGMA user_version = 36;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 37).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);

    const mrWaits = upgraded.asyncWakeups.listWaits({ onlyActive: true, rootTaskId: "matter-780" });
    assert.equal(mrWaits.length, 1);
    assert.equal(mrWaits[0].id, "aw_mr780_poll", "must pick terminal cancel_group_on_trigger=1 row as primary anchor even if created later");
    assert.equal(mrWaits[0].expiresAt, now + 7_200_000);
    assert.equal(mrWaits[0].maxProgressWakeups, 8, "must preserve legacy progress row max_triggers");
    const mrTriggers = upgraded.asyncWakeups.listTriggersForWait(mrWaits[0].id);
    assert.equal(mrTriggers.length, 2);
    const pollTrig = mrTriggers.find((tr) => tr.legacyWatchId === "aw_mr780_poll");
    const feishuTrig = mrTriggers.find((tr) => tr.legacyWatchId === "aw_mr780_feishu");
    assert.equal(pollTrig?.role, "primary");
    assert.equal(pollTrig?.checkCount, 6);
    assert.equal(feishuTrig?.role, "progress");
    assert.equal(feishuTrig?.maxTriggers, 8);
    assert.ok(feishuTrig?.branchHint?.includes("收到进展回复"));

    const hookTrig = upgraded.asyncWakeups.findActiveTriggerBySignalToken("tok_live_secret_123");
    assert.ok(hookTrig);
    assert.equal(hookTrig.legacyWatchId, "aw_ci_hook");

    const oldWait = upgraded.asyncWakeups.getWait("aw_old_done");
    assert.equal(oldWait?.status, "triggered");
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("migration v38 normalizes legacy planning/triaged matters to running and retires plan document approval statuses", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mig-v38-");
  const now = Date.now();
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const org = before.workspace.upsertOrganization({ name: "v37空间", activate: true }, now);
  const partner = before.workspace.upsertAgent({ orgId: org.id, name: "幕僚长" }, now);
  const channelId = before.workspace.listChannels(false, org.id)[0]?.id ?? "channel:general";

  const mPlan = before.createBackgroundTask({
    requestId: "req:legacy-planning",
    orgId: org.id,
    title: "旧规划中任务",
    text: "测试旧 planning 任务",
    channelId,
    assigneeAgentId: partner.id,
    taskKind: "matter",
    matterPhase: "running",
  });
  const mTriaged = before.createBackgroundTask({
    requestId: "req:legacy-triaged",
    orgId: org.id,
    title: "旧已立项任务",
    text: "测试旧 triaged 任务",
    channelId,
    assigneeAgentId: partner.id,
    taskKind: "matter",
    matterPhase: "running",
  });
  const docProposed = before.workspace.upsertDocument({
    orgId: org.id,
    channelId,
    rootTaskId: mPlan.id,
    docKey: "plan",
    title: "旧待审计划",
    kind: "plan",
    content: "# Legacy Plan",
    authorType: "agent",
    authorAgentId: partner.id,
  }, now);
  const docApproved = before.workspace.upsertDocument({
    orgId: org.id,
    channelId,
    rootTaskId: mPlan.id,
    docKey: "plan-approved.md",
    title: "旧已批计划",
    kind: "plan",
    content: "# Legacy Approved Plan",
    authorType: "agent",
    authorAgentId: partner.id,
  }, now);
  const docChanges = before.workspace.upsertDocument({
    orgId: org.id,
    channelId,
    rootTaskId: mPlan.id,
    docKey: "plan-changes.md",
    title: "旧待改计划",
    kind: "plan",
    content: "# Legacy Changes Plan",
    authorType: "agent",
    authorAgentId: partner.id,
  }, now);
  const docArchived = before.workspace.upsertDocument({
    orgId: org.id,
    channelId,
    rootTaskId: mPlan.id,
    docKey: "old.md",
    title: "旧归档文档",
    kind: "doc",
    status: "archived",
    content: "# Archived",
    authorType: "user",
  }, now);

  before.db.prepare("UPDATE background_tasks SET matter_phase = 'planning' WHERE id = ?").run(mPlan.id);
  before.db.prepare("UPDATE background_tasks SET matter_phase = 'triaged' WHERE id = ?").run(mTriaged.id);
  before.db.prepare("UPDATE matter_documents SET status = 'proposed' WHERE id = ?").run(docProposed.id);
  before.db.prepare("UPDATE matter_documents SET status = 'approved' WHERE id = ?").run(docApproved.id);
  before.db.prepare("UPDATE matter_documents SET status = 'changes_requested' WHERE id = ?").run(docChanges.id);
  before.db.exec(`
    DELETE FROM schema_migrations WHERE version > 37;
    UPDATE schema_meta SET value = '37' WHERE key = 'schema_version';
    PRAGMA user_version = 37;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 38).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(upgraded.background.findTask(mPlan.id)?.matterPhase, "running");
    assert.equal(upgraded.background.findTask(mTriaged.id)?.matterPhase, "running");
    const migratedDoc = upgraded.workspace.getDocument(docProposed.id);
    assert.equal(migratedDoc.status, "draft");
    assert.equal(migratedDoc.content, "# Legacy Plan");
    assert.equal(upgraded.workspace.getDocument(docApproved.id).status, "draft");
    assert.equal(upgraded.workspace.getDocument(docChanges.id).status, "draft");
    assert.equal(upgraded.workspace.getDocument(docArchived.id).status, "archived");
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v39 upgrade adds triggers_json to signal_flow_rules, creates signal_trigger_states, and backfills primary cursor/state", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-v39-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const now = 1_700_000_100_000;

  const flow = before.signalFlows.upsertFlow({
    title: "老版本单源连线流",
    source: { kind: "micro_tool", toolId: "tool:poll-issues", pollIntervalSec: 120 },
    target: { kind: "create_matter", promptTemplate: "处理问题" },
  }, now);
  before.signalFlows.recordPollState(flow.id, {
    polledAt: now + 10_000,
    cursor: "cursor-v38-42",
    seeded: true,
    incrementTrigger: 3,
    lastTriggeredAt: now + 9_000,
    lastEventTitle: "Issue #42",
  });

  // Roll DB schema back to v38 (drop triggers_json column and signal_trigger_states table)
  before.db.exec(`
    DROP TABLE IF EXISTS signal_trigger_states;
    ALTER TABLE signal_flow_rules DROP COLUMN triggers_json;
    DELETE FROM schema_migrations WHERE version > 38;
    UPDATE schema_meta SET value = '38' WHERE key = 'schema_version';
    PRAGMA user_version = 38;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 39).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);

    const restored = upgraded.signalFlows.getFlow(flow.id);
    assert.ok(restored);
    assert.equal(restored.title, "老版本单源连线流");
    assert.equal(restored.cursor, "cursor-v38-42");
    assert.equal(restored.seeded, true);
    assert.equal(restored.triggerCount, 3);
    assert.equal(restored.triggers, undefined, "legacy single-source rule keeps triggers omitted");

    const backfilledState = upgraded.signalFlows.getTriggerState(flow.id, "primary");
    assert.ok(backfilledState);
    assert.equal(backfilledState.cursor, "cursor-v38-42");
    assert.equal(backfilledState.seeded, true);
    assert.equal(backfilledState.triggerCount, 3);

    // Adding a fallback trigger after upgrade preserves primary cursor & attaches triggers[]
    const multi = upgraded.signalFlows.upsertFlow({
      ...restored,
      triggers: [
        { id: "primary", role: "primary", source: restored.source },
        { id: "fallback_hook", role: "fallback", source: { kind: "webhook", pathSlug: "issues-live" } },
      ],
    }, now + 20_000);
    assert.equal(multi.triggers?.length, 2);
    assert.equal(multi.cursor, "cursor-v38-42");
    assert.equal(upgraded.signalFlows.getTriggerState(flow.id, "primary")?.cursor, "cursor-v38-42");
    assert.equal(upgraded.signalFlows.findWebhookFlow("issues-live")?.id, flow.id);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }
});

test("v40 upgrade adds space_key and skill_ids_json to task_projects, creates space_device_bindings, and backfills all three local path types idempotently", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrations-v40-");
  const before = new AgentStore(dir);
  const unregisterBeforeCleanup = onCleanup(() => before.close());
  const now = 1_700_000_200_000;

  const org = before.workspace.listOrganizations()[0] ?? before.workspace.upsertOrganization({ name: "默认组织", activate: true }, now);
  const p1 = before.workspace.upsertProject({
    orgId: org.id,
    name: "Keyline",
    defaultCwd: join(dir, "code-keyline"),
    wikiDir: join(dir, "custom-wiki-keyline"),
    referencePaths: [join(dir, "ref-a"), join(dir, "ref-b")],
  }, now);
  const p2 = before.workspace.upsertProject({
    orgId: org.id,
    name: "无目录纯资料空间",
  }, now + 1);

  // Roll DB schema back to v39 (drop v40 table, index, columns, and device identity to verify creation too)
  before.db.exec(`
    DROP TABLE IF EXISTS space_device_bindings;
    DROP INDEX IF EXISTS idx_task_projects_org_space_key;
    ALTER TABLE task_projects DROP COLUMN space_key;
    ALTER TABLE task_projects DROP COLUMN skill_ids_json;
    DELETE FROM agent_workspace_settings WHERE key = 'sync_device_identity';
    DELETE FROM schema_migrations WHERE version > 39;
    UPDATE schema_meta SET value = '39' WHERE key = 'schema_version';
    PRAGMA user_version = 39;
  `);
  before.close();
  unregisterBeforeCleanup();

  const upgraded = new AgentStore(dir);
  const unregisterUpgradedCleanup = onCleanup(() => upgraded.close());
  let createdDeviceId = "";
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 40).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);

    const identity = upgraded.workspace.getWorkspaceSettingJson("sync_device_identity");
    assert.ok(identity && typeof identity.deviceId === "string" && /^dev-[a-f0-9]{12}$/.test(identity.deviceId));
    createdDeviceId = identity.deviceId;

    const up1 = upgraded.workspace.getProject(p1.id);
    const up2 = upgraded.workspace.getProject(p2.id);
    assert.equal(up1.spaceKey, "keyline");
    assert.ok(up2.spaceKey && up2.spaceKey.length > 0);
    assert.notEqual(up1.spaceKey, up2.spaceKey);
    assert.equal(up1.skillIds, undefined);

    const b1 = upgraded.workspace.getSpaceDeviceBinding(up1.spaceKey, createdDeviceId);
    assert.ok(b1);
    assert.equal(b1.projectId, p1.id);
    assert.equal(b1.localCwd, join(dir, "code-keyline"));
    assert.equal(b1.localWikiDir, join(dir, "custom-wiki-keyline"));
    assert.deepEqual(b1.localReferencePaths, [join(dir, "ref-a"), join(dir, "ref-b")]);
    assert.equal(b1.allowRemoteExec, false);

    const b2 = upgraded.workspace.getSpaceDeviceBinding(up2.spaceKey, createdDeviceId);
    assert.ok(b2);
    assert.equal(b2.projectId, p2.id);
    assert.equal(b2.localCwd, undefined);
    assert.equal(b2.localWikiDir, undefined);
    assert.equal(b2.localReferencePaths, undefined);
    assert.equal(b2.allowRemoteExec, false);
  } finally {
    upgraded.close();
    unregisterUpgradedCleanup();
  }

  // Reopen must be a zero-migration idempotent fast-path preserving deviceId & bindings
  const reopened = new AgentStore(dir);
  const unregisterReopenedCleanup = onCleanup(() => reopened.close());
  try {
    assert.deepEqual(reopened.migrationReport.appliedVersions, []);
    assert.equal(reopened.workspace.getOrCreateLocalDeviceId(), createdDeviceId);
    assert.equal(reopened.workspace.getSpaceDeviceBinding("keyline", createdDeviceId)?.localWikiDir, join(dir, "custom-wiki-keyline"));
  } finally {
    reopened.close();
    unregisterReopenedCleanup();
  }
});

test("v40 -> v41 migration adds space_peer_audit_logs, space_peer_job_queue, and background_tasks.target_node_json cleanly", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mig-v40-v41-");

  const before = new AgentStore(dir);
  const unregisterBefore = onCleanup(() => before.close());
  before.db.exec(`
    DROP TABLE IF EXISTS space_peer_audit_logs;
    DROP TABLE IF EXISTS space_peer_job_queue;
    ALTER TABLE background_tasks DROP COLUMN target_node_json;
    DELETE FROM schema_migrations WHERE version > 40;
    UPDATE schema_meta SET value = '40' WHERE key = 'schema_version';
    PRAGMA user_version = 40;
  `);
  before.close();
  unregisterBefore();

  const upgraded = new AgentStore(dir);
  const unregisterUpgraded = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 41).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);

    const audit = upgraded.workspace.recordSpacePeerAuditLog({
      callerDeviceId: "dev-mac-01",
      callerDeviceName: "Mac Studio",
      spaceKey: "keyline",
      method: "space_peer_exec",
      summary: "npm test",
      verdict: "allowed",
      exitCode: 0,
      durationMs: 120,
    });
    assert.equal(upgraded.workspace.listSpacePeerAuditLogs("keyline").length, 1);
    assert.equal(audit.verdict, "allowed");

    const { job, deduplicated } = upgraded.workspace.enqueueSpacePeerJob({
      spaceKey: "keyline",
      idempotencyKey: "win-build-1",
      targetCondition: { os: "win32", toolchains: ["rust"] },
      method: "space_peer_exec",
      payload: { command: "cargo test" },
    });
    assert.equal(deduplicated, false);
    const dup = upgraded.workspace.enqueueSpacePeerJob({
      spaceKey: "keyline",
      idempotencyKey: "win-build-1",
      method: "space_peer_exec",
      payload: { command: "cargo test" },
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.job.id, job.id);

    const task = upgraded.createBackgroundTask({
      requestId: "plan:v41-target-node",
      title: "Win 回归",
      text: "在 Windows 节点运行回归",
      targetNode: { os: "win32", toolchains: ["node", "rust"], queueIfOffline: true },
    });
    assert.deepEqual(task.targetNode, { os: "win32", toolchains: ["node", "rust"], queueIfOffline: true });
  } finally {
    upgraded.close();
    unregisterUpgraded();
  }
});

test("v41 -> v42 migration adds agent_skills.project_id and backfills single-owner legacy project.skillIds cleanly", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mig-v41-v42-");

  const before = new AgentStore(dir);
  const unregisterBefore = onCleanup(() => before.close());
  const org = before.workspace.listOrganizations()[0]
    ?? before.workspace.upsertOrganization({ name: "迁移测试工作区", activate: true });
  const orgId = org.id;
  const superun = before.workspace.upsertProject({
    orgId,
    name: "superun",
    spaceKey: "superun",
    skillIds: ["superun-dev", "shared-both"],
  });
  const mofli = before.workspace.upsertProject({
    orgId,
    name: "mofli",
    spaceKey: "mofli",
    skillIds: ["shared-both"],
  });
  before.skills.import("---\nname: superun-dev\ndescription: Superun dev\n---\nBody\n", true);
  // Simulate legacy v41 pattern: globally toggled off (`enabled = 0`) while mounted in Space `skill_ids_json`
  before.skills.setEnabled("superun-dev", false);
  before.skills.import("---\nname: shared-both\ndescription: Shared\n---\nBody\n", true);
  before.skills.import("---\nname: pure-global\ndescription: Global\n---\nBody\n", true);

  before.db.exec(`
    DROP INDEX IF EXISTS idx_agent_skills_project_id;
    ALTER TABLE agent_skills DROP COLUMN project_id;
    DELETE FROM schema_migrations WHERE version > 41;
    UPDATE schema_meta SET value = '41' WHERE key = 'schema_version';
    PRAGMA user_version = 41;
  `);
  before.close();
  unregisterBefore();

  const upgraded = new AgentStore(dir);
  const unregisterUpgraded = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 42).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);

    // Single-owner legacy skill migrated onto agent_skills.project_id with enabled=1 and scrubbed from task_projects.skill_ids_json
    assert.equal(upgraded.skills.get("superun-dev")?.projectId, superun.id);
    assert.equal(upgraded.skills.get("superun-dev")?.enabled, true);
    assert.deepEqual(upgraded.workspace.getProject(superun.id).skillIds, ["shared-both"]);
    // Multi-owner skill stays global (projectId undefined) so neither space loses it
    assert.equal(upgraded.skills.get("shared-both")?.projectId, undefined);
    assert.deepEqual(upgraded.workspace.getProject(mofli.id).skillIds, ["shared-both"]);
    // Unreferenced skill stays global
    assert.equal(upgraded.skills.get("pure-global")?.projectId, undefined);
  } finally {
    upgraded.close();
    unregisterUpgraded();
  }
});

test("v42 -> v43 migration converts legacy matter_documents kind='plan' to 'doc', tightens CHECK, and strips linkedDoc* from execution_plan_json", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mig-v42-v43-");
  const before = new AgentStore(dir);
  const unregisterBefore = onCleanup(() => before.close());

  const channel = before.workspace.listChannels()[0];
  const agent = before.workspace.listAgents()[0];
  const matter = before.background.createTask({
    requestId: "mig-v43-matter",
    title: "迁移测试任务",
    text: "测试旧 plan 文档迁移",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    taskKind: "matter",
    matterPhase: "running",
  }, 1_000);

  // Rewind schema to v42 with legacy CHECK allowing 'plan' and legacy linkedDoc* JSON fields
  before.db.exec("PRAGMA foreign_keys = OFF;");
  before.db.exec(`
    DROP TABLE matter_documents;
    CREATE TABLE matter_documents (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      channel_id TEXT REFERENCES channels(id),
      root_task_id TEXT REFERENCES background_tasks(id),
      org_id TEXT,
      doc_key TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'doc' CHECK(kind IN ('plan', 'review', 'spec', 'doc')),
      format TEXT NOT NULL DEFAULT 'markdown' CHECK(format IN ('markdown', 'text', 'json')),
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'proposed', 'approved', 'changes_requested', 'archived')),
      author_type TEXT NOT NULL DEFAULT 'agent' CHECK(author_type IN ('user', 'agent', 'system')),
      author_agent_id TEXT REFERENCES agents(id),
      source_run_id TEXT REFERENCES runs(id),
      current_revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(scope_key, doc_key)
    ) STRICT;
    INSERT INTO matter_documents (
      id, scope_key, channel_id, root_task_id, org_id, doc_key, title,
      kind, format, content, status, author_type, author_agent_id,
      source_run_id, current_revision, created_at, updated_at
    ) VALUES (
      'doc-legacy-plan', 'matter:' || '${matter.id}', '${channel.id}', '${matter.id}', NULL,
      'release-plan.md', '旧版发布方案', 'plan', 'markdown', '# 旧方案', 'draft',
      'agent', '${agent.id}', NULL, 1, 1000, 1000
    ), (
      'doc-legacy-review', 'matter:' || '${matter.id}', '${channel.id}', '${matter.id}', NULL,
      'review.md', '排查报告', 'review', 'markdown', '# 排查', 'draft',
      'agent', '${agent.id}', NULL, 1, 1000, 1000
    );
    INSERT INTO matter_document_revisions (
      id, document_id, revision, content, summary, author_type, author_agent_id, created_at
    ) VALUES (
      'rev-legacy-plan-1', 'doc-legacy-plan', 1, '# 旧方案', 'init', 'agent', '${agent.id}', 1000
    );
  `);
  before.db.prepare(
    "UPDATE background_tasks SET execution_plan_json = ? WHERE id = ?",
  ).run(JSON.stringify({
    revision: 2,
    title: "发布步骤",
    linkedDocId: "doc-legacy-plan",
    linkedDocKey: "release-plan.md",
    linkedDocTitle: "旧版发布方案",
    linkedDocRevision: 1,
    steps: [{ id: "s1", title: "第一步", status: "completed" }],
    updatedAt: 2_000,
  }), matter.id);
  before.db.exec(`
    DELETE FROM schema_migrations WHERE version > 42;
    UPDATE schema_meta SET value = '42' WHERE key = 'schema_version';
    PRAGMA user_version = 42;
  `);
  before.db.exec("PRAGMA foreign_keys = ON;");
  before.close();
  unregisterBefore();

  const upgraded = new AgentStore(dir);
  const unregisterUpgraded = onCleanup(() => upgraded.close());
  try {
    assert.deepEqual(
      upgraded.migrationReport.appliedVersions,
      LOCAL_MIGRATIONS.filter((m) => m.version >= 43).map((m) => m.version),
    );
    assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);

    // Legacy 'plan' document migrated to 'doc' while preserving revisions and other kinds
    const migratedDoc = upgraded.workspace.getDocument("doc-legacy-plan");
    assert.equal(migratedDoc?.kind, "doc");
    assert.equal(migratedDoc?.title, "旧版发布方案");
    assert.equal(upgraded.workspace.getDocument("doc-legacy-review")?.kind, "review");

    // Tightened CHECK constraint rejects raw 'plan' inserts
    assert.throws(() => {
      upgraded.db.exec(`
        INSERT INTO matter_documents (
          id, scope_key, doc_key, title, kind, format, content, status, author_type, current_revision, created_at, updated_at
        ) VALUES (
          'doc-bad', 'matter:x', 'bad.md', 'bad', 'plan', 'markdown', '', 'draft', 'agent', 1, 1, 1
        );
      `);
    });

    // Persisted execution_plan_json stripped of retired linkedDoc* fields
    const rawPlanJson = upgraded.db
      .prepare("SELECT execution_plan_json FROM background_tasks WHERE id = ?")
      .get(matter.id)?.execution_plan_json;
    const parsedPlan = JSON.parse(rawPlanJson);
    assert.equal(parsedPlan.title, "发布步骤");
    assert.equal("linkedDocId" in parsedPlan, false);
    assert.equal("linkedDocKey" in parsedPlan, false);
    assert.equal("linkedDocTitle" in parsedPlan, false);
    assert.equal("linkedDocRevision" in parsedPlan, false);
  } finally {
    upgraded.close();
    unregisterUpgraded();
  }
});

test("v48 -> v49 keeps historical routing rows and installs checkpoint indexes", t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-work-migrate-");
  const old = new AgentStore(dir);
  const unregisterOld = onCleanup(() => old.close());
  old.db.exec(`DROP TABLE subagent_attempts;
    INSERT INTO subagent_routing_runs(id,created_at,finished_at,task_kind,tier,read_only,selection_mode,
    provider_id,arm_key,status,duration_ms,step_count,output_chars) VALUES('old',1,2,'general','heavy',1,'explicit','p','a','failed',1,0,0);
    DELETE FROM schema_migrations WHERE version>48;
    UPDATE schema_meta SET value='48' WHERE key='schema_version'; PRAGMA user_version=48;`);
  old.close();
  unregisterOld();
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  assert.equal(store.migrationReport.appliedVersions[0],49);
  assert.equal(store.db.prepare("SELECT count(*) n FROM subagent_attempts").get().n,0);
  assert.equal(store.db.prepare("SELECT input_tokens FROM subagent_routing_runs WHERE id='old'").get().input_tokens,null);
  assert.ok(store.db.prepare("PRAGMA index_list(subagent_attempts)").all().some(x=>x.name==="subagent_unit_live"));
});
