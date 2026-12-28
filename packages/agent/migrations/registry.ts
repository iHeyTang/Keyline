import { indexWorkFiles, WORK_HISTORY_V21, WORK_HISTORY_TRIGGERS, WORK_HISTORY_BACKFILL } from "../work-history-schema.ts";
import { AUTOMATION_DELIVERIES_V20, SCHEDULE_RUN_RESULTS_V22 } from "../automation-deliveries.ts";
import { CONNECTOR_INBOX_V14, SUBSCRIPTIONS_SQL } from "../connectors/connector-inbox.ts";
import { CONNECTOR_CHAT_ORIGINS_SQL } from "../connectors/connector-store.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID } from "../protocol.ts";
import { migrateOfficialSlugsInSqlite } from "../plugins/official-slug-migration.ts";
import { migrateToSinglePartnerAndSpaces } from "./single-partner-spaces-migration.ts";
import { repairDanglingPartnerRefs } from "./repair-dangling-partner-refs.ts";
import { migrateLegacyEndpointIdentities, runConsolidatedLegacyDataRepairs } from "./legacy-schema.ts";
import type { LocalMigration } from "./types.ts";

/**
 * Single ordered registry of all local SQLite migrations for Keyline.
 *
 * Rules:
 * - Versions MUST be strictly contiguous integers starting at 1 (`1..LATEST_LOCAL_SCHEMA_VERSION`).
 * - Never start or commit a top-level transaction (`BEGIN` / `COMMIT` / `ROLLBACK`) inside `up(ctx)`;
 *   `MigrationRunner` owns transaction and `PRAGMA foreign_keys` lifecycle according to `mode`.
 * - Every new persisted schema/data change MUST append a new entry here and bump `LATEST_LOCAL_SCHEMA_VERSION`.
 */
export const LOCAL_MIGRATIONS: readonly LocalMigration[] = [
  {
    version: 1,
    name: "0001_fix_foreground_topic_links",
    mode: "transactional",
    up({ db }) {
      // An explicit reply to a completed foreground task advances its run_id and updated_at.
      // The old automatic matcher could set both links on a later turn without touching that task.
      db.exec(`UPDATE runs AS r SET topic_id = NULL, foreground_task_id = NULL
        WHERE r.topic_id IS NOT NULL AND r.topic_id = r.foreground_task_id
          AND r.background_only = 0 AND r.background_task_id IS NULL
          AND EXISTS (SELECT 1 FROM background_tasks t WHERE t.id = r.topic_id
            AND t.mode = 'foreground' AND t.request_id = 'foreground:' || t.source_run_id
            AND t.run_id = t.source_run_id AND t.run_id != r.id AND t.status = 'completed'
            AND t.finished_at < r.created_at AND t.updated_at < r.created_at);`);
    },
  },
  {
    version: 2,
    name: "0002_seed_v2_workspace_defaults_and_backfill_links",
    mode: "transactional",
    up({ db, now, stores }) {
      stores.workspace.seedDefaults(now);
      db.prepare(`UPDATE runs SET channel_id = COALESCE(channel_id, ?),
        agent_id = COALESCE(agent_id, ?), runtime_kind = COALESCE(runtime_kind, 'cli_process')
        WHERE channel_id IS NULL OR agent_id IS NULL OR runtime_kind IS NULL`)
        .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID);
      db.prepare(`UPDATE messages SET channel_id = COALESCE(channel_id, ?),
        sender_type = CASE WHEN role = 'assistant' THEN 'agent' ELSE 'user' END,
        sender_agent_id = CASE WHEN role = 'assistant' THEN COALESCE(sender_agent_id, ?) ELSE sender_agent_id END
        WHERE channel_id IS NULL`)
        .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID);
      db.prepare(`UPDATE background_tasks SET channel_id = COALESCE(channel_id, ?),
        assignee_agent_id = COALESCE(assignee_agent_id, ?)
        WHERE channel_id IS NULL`)
        .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID);
      const scheduleCols = db.prepare("PRAGMA table_info(task_schedules)").all() as Array<{ name: string }>;
      if (scheduleCols.some((c) => c.name === "target_agent_id")) {
        db.prepare(`UPDATE task_schedules SET channel_id = COALESCE(channel_id, ?),
          target_agent_id = COALESCE(target_agent_id, ?)
          WHERE channel_id IS NULL`)
          .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID);
      } else {
        db.prepare(`UPDATE task_schedules SET channel_id = COALESCE(channel_id, ?)
          WHERE channel_id IS NULL`)
          .run(DEFAULT_CHANNEL_ID);
      }
      const latestActivity = db.prepare("SELECT MAX(updated_at) AS latest FROM runs WHERE channel_id = ?")
        .get(DEFAULT_CHANNEL_ID) as { latest: number | null } | undefined;
      if (latestActivity?.latest) stores.workspace.touchChannel(DEFAULT_CHANNEL_ID, latestActivity.latest);
    },
  },
  {
    version: 3,
    name: "0003_seed_quick_actions",
    mode: "transactional",
    up({ now, stores }) {
      stores.workspace.seedQuickActions(now, true);
    },
  },
  {
    version: 4,
    name: "0004_backfill_paperclip_fields",
    mode: "transactional",
    up({ stores }) {
      stores.workspace.backfillPaperclipFields();
    },
  },
  {
    version: 5,
    name: "0005_backfill_secretary_and_matters",
    mode: "transactional",
    up({ now, stores }) {
      stores.workspace.backfillV2SecretaryAndMatters(now);
    },
  },
  {
    version: 6,
    name: "0006_v6_checkpoint",
    mode: "transactional",
    up() {
      // Historical checkpoint version
    },
  },
  {
    version: 7,
    name: "0007_migrate_legacy_data_to_default_org",
    mode: "transactional",
    up({ now, stores }) {
      stores.workspace.migrateLegacyDataToDefaultOrgIfNeeded(now);
    },
  },
  {
    version: 8,
    name: "0008_backfill_org_workspace_dirs_and_artifact_orgs",
    mode: "transactional",
    up({ db, now, stores }) {
      stores.workspace.backfillOrgWorkspaceDirs(now);
      db.exec(`
        UPDATE artifacts
        SET org_id = (
          SELECT COALESCE(c.org_id, a.org_id)
          FROM runs r
          LEFT JOIN channels c ON c.id = r.channel_id
          LEFT JOIN agents a ON a.id = r.agent_id
          WHERE r.id = artifacts.run_id
        )
        WHERE org_id IS NULL AND run_id IS NOT NULL;
      `);
    },
  },
  {
    version: 9,
    name: "0009_reconcile_org_workspace_dirs",
    mode: "transactional",
    up({ now, stores }) {
      stores.workspace.backfillOrgWorkspaceDirs(now);
    },
  },
  {
    version: 10,
    name: "0010_fix_boss_instruct_followup_phases",
    mode: "transactional",
    up({ db }) {
      db.exec(`
        UPDATE background_tasks
        SET task_kind = 'followup'
        WHERE substr(request_id, 1, 14) = 'boss-instruct:' AND task_kind != 'followup';
        UPDATE background_tasks
        SET matter_phase = 'completed'
        WHERE task_kind = 'matter'
          AND matter_phase = 'running'
          AND status = 'completed'
          AND EXISTS (
            SELECT 1 FROM background_tasks f
            WHERE f.root_task_id = background_tasks.id AND f.id != background_tasks.id
              AND f.task_kind = 'followup' AND f.status = 'completed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM background_tasks c
            WHERE c.root_task_id = background_tasks.id AND c.id != background_tasks.id
              AND c.task_kind IN ('subtask', 'review', 'recovery', 'followup')
              AND c.status IN ('queued', 'running', 'failed', 'interrupted', 'stopped')
          )
          AND NOT EXISTS (
            SELECT 1 FROM approval_requests a
            WHERE (a.root_task_id = background_tasks.id OR a.task_id = background_tasks.id)
              AND a.status = 'pending'
          );
      `);
    },
  },
  {
    version: 11,
    name: "0011_consolidate_legacy_data_repairs_and_sync_ext",
    mode: "transactional",
    up(ctx) {
      runConsolidatedLegacyDataRepairs(ctx);
    },
  },
  {
    version: 12,
    name: "0012_retire_builtin_clipboard_history",
    mode: "transactional",
    up({ db }) {
      db.exec(`
        DELETE FROM tool_registry WHERE id = 'keyline.clipboard-history' AND source_kind = 'builtin';
        UPDATE agent_workspace_settings
        SET value_json = (
          SELECT json_group_array(value) FROM json_each(agent_workspace_settings.value_json)
          WHERE value IS NOT 'keyline.clipboard-history'
        )
        WHERE key = 'launcher_pins' AND json_valid(value_json)
          AND json_type(value_json) = 'array';
      `);
    },
  },
  {
    version: 13,
    name: "0013_clear_legacy_agent_fallback_runtimes",
    mode: "transactional",
    up({ db }) {
      db.exec("UPDATE agents SET fallback_runtime_provider_ids_json = '[]' WHERE fallback_runtime_provider_ids_json != '[]'");
    },
  },
  {
    version: 14,
    name: "0014_connector_inbox_and_webhooks",
    mode: "transactional",
    up({ db }) {
      db.exec(CONNECTOR_INBOX_V14);
    },
  },
  {
    version: 15,
    name: "0015_source_subscriptions_and_delivery_checkpoints",
    mode: "transactional",
    up({ db }) {
      const source = db.prepare("PRAGMA table_info(connector_webhooks)").all().find(c => c.name === "source");
      if (source && !source.pk) {
        db.exec("ALTER TABLE connector_webhooks RENAME TO connector_webhooks_v14");
        db.exec(SUBSCRIPTIONS_SQL);
        db.exec(`INSERT INTO connector_webhooks
          (endpoint_id,subscription_id,cloud_origin,cloud_user,workspace,actor,source,last_sync_at,verified,disabling)
          SELECT endpoint_id,subscription_id,cloud_origin,cloud_user,workspace,actor,source,last_sync_at,verified,disabling
          FROM connector_webhooks_v14;
          DROP TABLE connector_webhooks_v14;`);
      } else db.exec(SUBSCRIPTIONS_SQL);
    },
  },
  {
    version: 16,
    name: "0016_bind_plugin_subscriptions_to_channel_organization",
    mode: "transactional",
    up({ db }) {
      // Preserve IDs and event history. Never assign a rule to whichever
      // organization happens to be selected at migration time.
      db.exec(`
        UPDATE signal_flow_rules AS f SET org_id = c.org_id
        FROM channels AS c
        WHERE f.org_id IS NULL AND f.id LIKE 'flow:plugin:%' AND c.org_id IS NOT NULL
          AND c.id = json_extract(CASE WHEN json_valid(f.target_json) THEN f.target_json END, '$.plugin.channelId');
        UPDATE signal_flow_rules SET enabled = 0
        WHERE org_id IS NULL AND id LIKE 'flow:plugin:%' AND enabled <> 0;
      `);
    },
  },
  {
    version: 17,
    name: "0017_bind_existing_chats_to_endpoint_identities",
    mode: "transactional",
    up({ db }) {
      migrateLegacyEndpointIdentities(db);
      db.exec(CONNECTOR_CHAT_ORIGINS_SQL);
      db.exec(`
        INSERT OR IGNORE INTO connector_chat_origins(endpoint_id, app_id, actor_id)
          SELECT e.id, e.external_app_id, e.external_actor_id FROM platform_endpoints e
          WHERE EXISTS (SELECT 1 FROM external_channel_links l WHERE l.endpoint_id = e.id)
            OR CASE WHEN json_valid(e.config_json) THEN json_extract(e.config_json, '$.ownerDmChatId') IS NOT NULL ELSE 0 END;
      `);
    },
  },
  {
    version: 18,
    name: "0018_partner_creation_matters",
    mode: "transactional",
    up({ db }) {
      if (!db.prepare("PRAGMA table_info(background_tasks)").all().some(c => c.name === "partner_creation_json")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN partner_creation_json TEXT");
      }
    },
  },
  {
    version: 19,
    name: "0019_schedule_configuration",
    mode: "transactional",
    up({ db }) {
      if (!db.prepare("PRAGMA table_info(task_schedules)").all().some(c => c.name === "schedule_config_json")) {
        db.exec("ALTER TABLE task_schedules ADD COLUMN schedule_config_json TEXT");
      }
    },
  },
  {
    version: 20,
    name: "0020_automation_delivery_receipts",
    mode: "transactional",
    up({ db }) {
      db.exec(AUTOMATION_DELIVERIES_V20);
    },
  },
  {
    version: 21,
    name: "0021_work_history_material_index",
    mode: "transactional",
    up({ db }) {
      db.exec(WORK_HISTORY_V21);
      db.exec(WORK_HISTORY_TRIGGERS);
      db.exec(WORK_HISTORY_BACKFILL);
      const originals = db.prepare(`SELECT id,name,size FROM artifacts WHERE id IN
        (SELECT artifact_id FROM work_history_inputs)`).iterate();
      indexWorkFiles(db, originals as unknown as Iterable<{id:string;name:string;size:number}>);
    },
  },
  {
    version: 22,
    name: "0022_schedule_run_results",
    mode: "transactional",
    up({ db }) {
      if (!db.prepare("PRAGMA table_info(task_schedules)").all().some(c => c.name === "result_config_revision")) {
        db.exec("ALTER TABLE task_schedules ADD COLUMN result_config_revision INTEGER NOT NULL DEFAULT 0");
      }
      db.exec(SCHEDULE_RUN_RESULTS_V22);
    },
  },
  {
    version: 23,
    name: "0023_usage_ledger_cache_counters",
    mode: "transactional",
    up({ db }) {
      // NULL means the provider did not report this counter, including all legacy rows.
      const columns = db.prepare("PRAGMA table_info(usage_ledger)").all();
      if (!columns.some(c => c.name === "cached_input_tokens")) {
        db.exec("ALTER TABLE usage_ledger ADD COLUMN cached_input_tokens INTEGER");
      }
      if (!columns.some(c => c.name === "cache_write_tokens")) {
        db.exec("ALTER TABLE usage_ledger ADD COLUMN cache_write_tokens INTEGER");
      }
    },
  },
  {
    version: 24,
    name: "0024_unify_official_plugin_slugs",
    mode: "transactional",
    up({ db }) {
      migrateOfficialSlugsInSqlite(db);
    },
  },
  {
    version: 25,
    name: "0025_expire_cost_budget_approvals",
    mode: "transactional",
    up({ db, now }) {
      db.prepare(`UPDATE approval_requests
        SET status = 'expired', resolved_at = ?, decision_note = '费用预算功能已移除，此审批已失效。'
        WHERE action_kind = 'budget_override' AND status = 'pending'`).run(now);
    },
  },
  {
    version: 26,
    name: "0026_task_side_chat_channels",
    mode: "transactional",
    up({ db }) {
      const columns = db.prepare("PRAGMA table_info(channels)").all();
      if (!columns.some((c) => c.name === "parent_task_id")) {
        db.exec("ALTER TABLE channels ADD COLUMN parent_task_id TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS channels_parent_task_idx ON channels(parent_task_id, archived, last_activity_at DESC)");
    },
  },
  {
    version: 27,
    name: "0027_channel_read_state_columns",
    mode: "transactional",
    up({ db }) {
      const columns = db.prepare("PRAGMA table_info(channels)").all();
      if (!columns.some((c) => c.name === "last_reply_at")) {
        db.exec("ALTER TABLE channels ADD COLUMN last_reply_at INTEGER");
      }
      if (!columns.some((c) => c.name === "last_viewed_at")) {
        db.exec("ALTER TABLE channels ADD COLUMN last_viewed_at INTEGER");
      }
    },
  },
  {
    version: 28,
    name: "0028_background_tasks_reasoning_effort",
    mode: "transactional",
    up({ db }) {
      const columns = db.prepare("PRAGMA table_info(background_tasks)").all();
      if (!columns.some((c) => c.name === "reasoning_effort")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN reasoning_effort TEXT");
      }
    },
  },
  {
    version: 29,
    name: "0029_channel_sessions_context_state",
    mode: "transactional",
    up({ db }) {
      const columns = db.prepare("PRAGMA table_info(channel_sessions)").all();
      if (!columns.some((c) => c.name === "system_context_digest")) {
        db.exec("ALTER TABLE channel_sessions ADD COLUMN system_context_digest TEXT");
      }
      if (!columns.some((c) => c.name === "context_input_tokens")) {
        db.exec("ALTER TABLE channel_sessions ADD COLUMN context_input_tokens INTEGER");
      }
      if (!columns.some((c) => c.name === "context_window_tokens")) {
        db.exec("ALTER TABLE channel_sessions ADD COLUMN context_window_tokens INTEGER");
      }
      if (!columns.some((c) => c.name === "context_turn_count")) {
        db.exec("ALTER TABLE channel_sessions ADD COLUMN context_turn_count INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 30,
    name: "0030_v2_polish_schema",
    mode: "transactional",
    up({ db }) {
      db.exec("CREATE INDEX IF NOT EXISTS idx_channel_sessions_provider_ext ON channel_sessions(runtime_provider_id, external_session_id)");
      const reviewCols = db.prepare("PRAGMA table_info(task_reviews)").all();
      if (!reviewCols.some((c) => c.name === "acknowledged_action")) {
        db.exec("ALTER TABLE task_reviews ADD COLUMN acknowledged_action TEXT");
      }
    },
  },
  {
    version: 31,
    name: "0031_cleanup_legacy_failure_escalations",
    mode: "transactional",
    up({ db }) {
      const pendingRows = db.prepare(`
        SELECT id, task_id, root_task_id, title, summary, options_json, detail_json
        FROM approval_requests
        WHERE status = 'pending'
          AND action_kind = 'owner_escalation'
          AND root_task_id IS NOT NULL
      `).all() as Array<{
        id: string;
        task_id: string | null;
        root_task_id: string;
        title: string;
        summary: string;
        options_json: string;
        detail_json: string;
      }>;

      if (pendingRows.length === 0) return;

      const selectTaskKind = db.prepare("SELECT task_kind FROM background_tasks WHERE id = ?");
      const hasOtherLiveWork = db.prepare(`
        SELECT 1 AS hit FROM background_tasks
        WHERE root_task_id = ? AND id != ? AND status IN ('queued', 'running')
        LIMIT 1
      `);
      const hasToolDraftRef = db.prepare("SELECT 1 AS hit FROM tool_drafts WHERE approval_id = ? LIMIT 1");
      const deleteApproval = db.prepare("DELETE FROM approval_requests WHERE id = ?");
      const selectEscalationMails = db.prepare(`
        SELECT id, metadata_json FROM agent_mailbox
        WHERE root_task_id = ? AND kind = 'escalation'
      `);
      const deleteMail = db.prepare("DELETE FROM agent_mailbox WHERE id = ?");
      const countRemainingPending = db.prepare(`
        SELECT COUNT(*) AS n FROM approval_requests
        WHERE root_task_id = ? AND status = 'pending'
      `);
      const updateMatterToRecovery = db.prepare(`
        UPDATE background_tasks
        SET matter_phase = 'interrupted',
            disposition = 'needs_action',
            waiting_meta_json = NULL,
            boss_summary = CASE
              WHEN boss_summary IS NULL OR boss_summary = '' OR boss_summary LIKE '待你拍板：%'
              THEN ?
              ELSE boss_summary
            END
        WHERE id = ? AND (matter_phase IS NULL OR matter_phase IN ('needs_boss', 'failed', 'recovering'))
      `);

      const touchedRoots = new Map<string, string>();

      for (const row of pendingRows) {
        let detail: Record<string, unknown> = {};
        let options: Array<{ id?: unknown }> = [];
        try {
          const parsedDetail = JSON.parse(row.detail_json);
          if (parsedDetail && typeof parsedDetail === "object" && !Array.isArray(parsedDetail)) {
            detail = parsedDetail as Record<string, unknown>;
          }
        } catch {
          continue;
        }
        try {
          const parsedOpts = JSON.parse(row.options_json);
          if (Array.isArray(parsedOpts)) options = parsedOpts as Array<{ id?: unknown }>;
        } catch {
          continue;
        }

        if (detail.projectAssignDisambiguation === true) continue;
        if (typeof detail.preferenceKey === "string" && detail.preferenceKey.trim()) continue;
        const hasRetryOpt = options.some((opt) => opt?.id === "retry");
        if (!hasRetryOpt) continue;

        const failedTaskId = typeof detail.failedTaskId === "string" && detail.failedTaskId.trim()
          ? detail.failedTaskId.trim()
          : (row.task_id ?? "");
        const failedTaskRow = failedTaskId
          ? (selectTaskKind.get(failedTaskId) as { task_kind?: string } | undefined)
          : undefined;
        const failedKind = failedTaskRow?.task_kind ?? "";
        const isLegacyAutoFailureTitle = /(?:受阻，待你拍板|负责人排查失败，待你拍板)/.test(row.title);
        const isStandaloneFailureKind = failedKind === "matter" || failedKind === "followup" || failedKind === "recovery";
        if (!isLegacyAutoFailureTitle && !(Boolean(detail.failedTaskId) && isStandaloneFailureKind)) {
          continue;
        }

        // Preserve genuine multi-step DAG blockage cards that still have queued/running work in the Matter.
        if (hasOtherLiveWork.get(row.root_task_id, failedTaskId || row.root_task_id)) continue;
        if (hasToolDraftRef.get(row.id)) continue;

        deleteApproval.run(row.id);

        const mails = selectEscalationMails.all(row.root_task_id) as Array<{ id: string; metadata_json: string }>;
        for (const mail of mails) {
          try {
            const meta = JSON.parse(mail.metadata_json) as Record<string, unknown>;
            if (meta?.approvalId === row.id) {
              deleteMail.run(mail.id);
            }
          } catch {
            // ignore malformed legacy metadata
          }
        }

        if (!touchedRoots.has(row.root_task_id)) {
          touchedRoots.set(row.root_task_id, row.summary || "执行未能顺利完成，可直接重试或切换引擎");
        }
      }

      for (const [rootId, fallbackSummary] of touchedRoots) {
        const remaining = countRemainingPending.get(rootId) as { n?: number } | undefined;
        if ((remaining?.n ?? 0) === 0) {
          updateMatterToRecovery.run(fallbackSummary, rootId);
        }
      }
    },
  },
  {
    version: 32,
    name: "0032_single_partner_and_spaces",
    mode: "fk_off_rebuild",
    up({ db, now }) {
      migrateToSinglePartnerAndSpaces(db, now);
    },
  },
  {
    version: 33,
    name: "0033_repair_dangling_partner_refs",
    mode: "fk_off_rebuild",
    up({ db, now }) {
      repairDanglingPartnerRefs(db, now);
    },
  },
  {
    version: 34,
    name: "0034_task_runtime_model",
    mode: "transactional",
    up({ db }) {
      if (!db.prepare("PRAGMA table_info(background_tasks)").all().some((c) => c.name === "runtime_model")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN runtime_model TEXT");
      }
    },
  },
  {
    version: 35,
    name: "0035_multi_engine_sessions_and_routing_meta",
    mode: "transactional",
    up({ db }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
      const hasCol = (table: string, col: string) => (
        db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)
      );
      if (hasTable("background_tasks") && !hasCol("background_tasks", "runtime_routing_meta_json")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN runtime_routing_meta_json TEXT");
      }
      for (const table of ["folder_watchers", "github_watchers", "signal_flow_rules"] as const) {
        if (!hasTable(table)) continue;
        if (!hasCol(table, "runtime_provider_id")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN runtime_provider_id TEXT`);
        }
        if (!hasCol(table, "runtime_override_json")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN runtime_override_json TEXT`);
        }
      }
      if (hasTable("channel_sessions")) {
        db.exec(
          "CREATE INDEX IF NOT EXISTS channel_sessions_provider_lookup_idx ON channel_sessions(channel_id, agent_id, task_id, runtime_provider_id, status)",
        );
      }
    },
  },
  {
    version: 36,
    name: "0036_matter_execution_plan",
    mode: "transactional",
    up({ db }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
      const hasCol = (table: string, col: string) => (
        db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)
      );
      if (hasTable("background_tasks") && !hasCol("background_tasks", "execution_plan_json")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN execution_plan_json TEXT");
      }
    },
  },
];
