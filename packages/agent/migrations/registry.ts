import { WORK_SCHEMA_V49 } from "../subagent-work.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { indexWorkFiles, WORK_HISTORY_V21, WORK_HISTORY_TRIGGERS, WORK_HISTORY_BACKFILL } from "../work-history-schema.ts";
import { AUTOMATION_DELIVERIES_V20, SCHEDULE_RUN_RESULTS_V22 } from "../automation-deliveries.ts";
import { CONNECTOR_INBOX_V14, SUBSCRIPTIONS_SQL } from "../connectors/connector-inbox.ts";
import { CONNECTOR_CHAT_ORIGINS_SQL } from "../connectors/connector-store.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID } from "../protocol.ts";
import { deriveSpaceKey, normalizeSpaceKey } from "../workspace-store-mappers.ts";
import { migrateOfficialSlugsInSqlite } from "../plugins/official-slug-migration.ts";
import { migrateToSinglePartnerAndSpaces } from "./single-partner-spaces-migration.ts";
import { repairDanglingPartnerRefs } from "./repair-dangling-partner-refs.ts";
import { migrateLegacyEndpointIdentities, runConsolidatedLegacyDataRepairs } from "./legacy-schema.ts";
import type { LocalMigration } from "./types.ts";
import { SUBAGENT_ROUTING_SCHEMA_V45 } from "../subagent-telemetry.ts";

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
  {
    version: 37,
    name: "0037_unified_wakeup_waits_and_triggers",
    mode: "transactional",
    up({ db }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );

      db.exec(`
        CREATE TABLE IF NOT EXISTS wakeup_waits (
          id TEXT PRIMARY KEY,
          group_id TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          label TEXT NOT NULL,
          reason TEXT,
          channel_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          target_agent_id TEXT NOT NULL,
          task_id TEXT,
          root_task_id TEXT,
          created_by_run_id TEXT,
          wake_prompt TEXT NOT NULL,
          convergence_mode TEXT NOT NULL DEFAULT 'any',
          max_wakeups INTEGER NOT NULL DEFAULT 1,
          wakeup_count INTEGER NOT NULL DEFAULT 0,
          max_progress_wakeups INTEGER NOT NULL DEFAULT 5,
          progress_wakeup_count INTEGER NOT NULL DEFAULT 0,
          last_summary TEXT,
          last_error TEXT,
          last_triggered_at INTEGER,
          expires_at INTEGER,
          on_timeout TEXT NOT NULL DEFAULT 'wake',
          cancel_group_on_trigger INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS wakeup_waits_status_expires_idx
          ON wakeup_waits(status, expires_at);
        CREATE INDEX IF NOT EXISTS wakeup_waits_root_idx
          ON wakeup_waits(root_task_id, status);
        CREATE INDEX IF NOT EXISTS wakeup_waits_channel_idx
          ON wakeup_waits(channel_id, status);
        CREATE INDEX IF NOT EXISTS wakeup_waits_group_idx
          ON wakeup_waits(group_id, status);

        CREATE TABLE IF NOT EXISTS wakeup_triggers (
          id TEXT PRIMARY KEY,
          wait_id TEXT NOT NULL REFERENCES wakeup_waits(id) ON DELETE CASCADE,
          legacy_watch_id TEXT,
          role TEXT NOT NULL DEFAULT 'primary',
          label TEXT NOT NULL,
          branch_hint TEXT,
          kind TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          config_json TEXT NOT NULL,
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
          signal_token TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS wakeup_triggers_wait_idx
          ON wakeup_triggers(wait_id, created_at);
        CREATE INDEX IF NOT EXISTS wakeup_triggers_status_next_idx
          ON wakeup_triggers(status, next_check_at);
        CREATE INDEX IF NOT EXISTS wakeup_triggers_kind_status_idx
          ON wakeup_triggers(kind, status);
        CREATE INDEX IF NOT EXISTS wakeup_triggers_token_idx
          ON wakeup_triggers(signal_token);
        CREATE INDEX IF NOT EXISTS wakeup_triggers_legacy_idx
          ON wakeup_triggers(legacy_watch_id);
      `);

      if (!hasTable("async_wakeup_watches")) return;

      type LegacyWatchRow = {
        id: string;
        group_id: string | null;
        kind: string;
        status: string;
        label: string;
        reason: string | null;
        channel_id: string;
        agent_id: string;
        target_agent_id: string;
        task_id: string | null;
        root_task_id: string | null;
        created_by_run_id: string | null;
        config_json: string;
        wake_prompt: string;
        interval_sec: number | null;
        max_triggers: number;
        trigger_count: number;
        check_count: number;
        consecutive_errors: number;
        max_consecutive_errors: number;
        baseline_hash: string | null;
        last_output_preview: string | null;
        last_summary: string | null;
        last_error: string | null;
        last_checked_at: number | null;
        next_check_at: number | null;
        last_triggered_at: number | null;
        expires_at: number | null;
        on_timeout: string;
        cancel_group_on_trigger: number;
        signal_token: string | null;
        created_at: number;
        updated_at: number;
      };

      const legacyRows = db.prepare(
        "SELECT * FROM async_wakeup_watches ORDER BY created_at ASC, id ASC",
      ).all() as unknown as LegacyWatchRow[];
      if (legacyRows.length === 0) return;

      const insertWait = db.prepare(`INSERT OR IGNORE INTO wakeup_waits (
        id, group_id, status, label, reason, channel_id, agent_id, target_agent_id,
        task_id, root_task_id, created_by_run_id, wake_prompt,
        convergence_mode, max_wakeups, wakeup_count, max_progress_wakeups, progress_wakeup_count,
        last_summary, last_error, last_triggered_at, expires_at,
        on_timeout, cancel_group_on_trigger, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

      const insertTrigger = db.prepare(`INSERT OR IGNORE INTO wakeup_triggers (
        id, wait_id, legacy_watch_id, role, label, branch_hint, kind, status, config_json,
        interval_sec, max_triggers, trigger_count, check_count, consecutive_errors, max_consecutive_errors,
        baseline_hash, last_output_preview, last_summary, last_error,
        last_checked_at, next_check_at, last_triggered_at, signal_token, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

      const makeTriggerId = (legacyId: string) => (
        legacyId.startsWith("aw_") ? `trg_${legacyId.slice(3)}` : `trg_${legacyId}`
      );

      // Group active legacy rows that share the same (scope, group_id) into a single WakeupWait
      const groupedActive = new Map<string, LegacyWatchRow[]>();
      const standaloneRows: LegacyWatchRow[] = [];

      for (const row of legacyRows) {
        const cleanGroup = row.group_id?.trim() ?? "";
        if (row.status === "active" && cleanGroup) {
          const scopeKey = `${row.root_task_id ?? ""}\u0000${row.channel_id}\u0000${cleanGroup}`;
          const list = groupedActive.get(scopeKey) ?? [];
          list.push(row);
          groupedActive.set(scopeKey, list);
        } else {
          standaloneRows.push(row);
        }
      }

      for (const rows of groupedActive.values()) {
        // Prefer a terminal row (cancel_group_on_trigger !== 0) as the wait's primary anchor
        const primary = rows.find((r) => r.cancel_group_on_trigger !== 0) ?? rows[0]!;
        const expiresValues = rows
          .map((r) => r.expires_at)
          .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
        const unifiedExpiresAt = expiresValues.length > 0 ? Math.max(...expiresValues) : null;
        const createdAt = Math.min(...rows.map((r) => r.created_at));
        const updatedAt = Math.max(...rows.map((r) => r.updated_at));
        const triggeredTimes = rows
          .map((r) => r.last_triggered_at)
          .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
        const lastTriggeredAt = triggeredTimes.length > 0 ? Math.max(...triggeredTimes) : null;
        const terminalRows = rows.filter((r) => r.cancel_group_on_trigger !== 0);
        const progressRows = rows.filter((r) => r.cancel_group_on_trigger === 0);
        const maxWakeups = Math.max(
          1,
          ...(terminalRows.length > 0 ? terminalRows : rows).map((r) => Number(r.max_triggers) || 1),
        );
        const wakeupCount = (terminalRows.length > 0 ? terminalRows : rows).reduce(
          (sum, r) => sum + Math.max(0, Number(r.trigger_count) || 0),
          0,
        );
        const progressWakeupCount = terminalRows.length > 0
          ? progressRows.reduce((sum, r) => sum + Math.max(0, Number(r.trigger_count) || 0), 0)
          : 0;
        const maxProgressWakeups = Math.min(
          20,
          Math.max(
            5,
            progressWakeupCount,
            ...progressRows.map((r) => Math.max(1, Number(r.max_triggers) || 1)),
          ),
        );
        const convergenceMode = rows.length === 1 && maxWakeups > 1 ? "recurring" : "any";

        insertWait.run(
          primary.id,
          primary.group_id,
          "active",
          primary.label,
          primary.reason,
          primary.channel_id,
          primary.agent_id,
          primary.target_agent_id,
          primary.task_id,
          primary.root_task_id,
          primary.created_by_run_id,
          primary.wake_prompt,
          convergenceMode,
          maxWakeups,
          wakeupCount,
          maxProgressWakeups,
          progressWakeupCount,
          primary.last_summary,
          primary.last_error,
          lastTriggeredAt,
          unifiedExpiresAt,
          primary.on_timeout === "expire" ? "expire" : "wake",
          terminalRows.length > 0 ? 1 : 0,
          createdAt,
          updatedAt,
        );

        let assignedPrimary = false;
        for (const row of rows) {
          const isProgress = terminalRows.length > 0 && row.cancel_group_on_trigger === 0;
          const role = isProgress
            ? "progress"
            : (!assignedPrimary ? (assignedPrimary = true, "primary") : "fallback");
          const branchHint = row.id !== primary.id && row.wake_prompt.trim() !== primary.wake_prompt.trim()
            ? row.wake_prompt.trim().slice(0, 600)
            : null;
          insertTrigger.run(
            makeTriggerId(row.id),
            primary.id,
            row.id,
            role,
            row.label,
            branchHint,
            row.kind,
            row.status,
            row.config_json,
            row.interval_sec,
            Math.max(1, Number(row.max_triggers) || 1),
            row.trigger_count,
            row.check_count,
            row.consecutive_errors,
            row.max_consecutive_errors,
            row.baseline_hash,
            row.last_output_preview,
            row.last_summary,
            row.last_error,
            row.last_checked_at,
            row.next_check_at,
            row.last_triggered_at,
            row.signal_token,
            row.created_at,
            row.updated_at,
          );
        }
      }

      for (const row of standaloneRows) {
        const maxWakeups = Math.max(1, Number(row.max_triggers) || 1);
        const convergenceMode = maxWakeups > 1 ? "recurring" : "any";
        insertWait.run(
          row.id,
          row.group_id,
          row.status,
          row.label,
          row.reason,
          row.channel_id,
          row.agent_id,
          row.target_agent_id,
          row.task_id,
          row.root_task_id,
          row.created_by_run_id,
          row.wake_prompt,
          convergenceMode,
          maxWakeups,
          row.trigger_count,
          5,
          0,
          row.last_summary,
          row.last_error,
          row.last_triggered_at,
          row.expires_at,
          row.on_timeout === "expire" ? "expire" : "wake",
          row.cancel_group_on_trigger ? 1 : 0,
          row.created_at,
          row.updated_at,
        );
        insertTrigger.run(
          makeTriggerId(row.id),
          row.id,
          row.id,
          "primary",
          row.label,
          null,
          row.kind,
          row.status,
          row.config_json,
          row.interval_sec,
          maxWakeups,
          row.trigger_count,
          row.check_count,
          row.consecutive_errors,
          row.max_consecutive_errors,
          row.baseline_hash,
          row.last_output_preview,
          row.last_summary,
          row.last_error,
          row.last_checked_at,
          row.next_check_at,
          row.last_triggered_at,
          row.signal_token,
          row.created_at,
          row.updated_at,
        );
      }
    },
  },
  {
    version: 38,
    name: "0038_retire_planning_phase_and_plan_approval",
    mode: "transactional",
    up({ db }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
      if (hasTable("background_tasks")) {
        db.exec(`
          UPDATE background_tasks
          SET matter_phase = 'running'
          WHERE task_kind = 'matter' AND matter_phase IN ('planning', 'triaged')
        `);
      }
      if (hasTable("matter_documents")) {
        db.exec(`
          UPDATE matter_documents
          SET status = 'draft'
          WHERE status IN ('proposed', 'approved', 'changes_requested')
        `);
      }
    },
  },
  {
    version: 39,
    name: "0039_signal_flow_multi_triggers",
    mode: "transactional",
    up({ db }) {
      const hasRulesTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signal_flow_rules'").get(),
      );
      if (hasRulesTable) {
        const cols = db.prepare("PRAGMA table_info(signal_flow_rules)").all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === "triggers_json")) {
          db.exec("ALTER TABLE signal_flow_rules ADD COLUMN triggers_json TEXT;");
        }
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS signal_trigger_states (
          flow_id TEXT NOT NULL,
          trigger_id TEXT NOT NULL,
          source_identity TEXT,
          cursor TEXT,
          seeded INTEGER NOT NULL DEFAULT 0,
          trigger_count INTEGER NOT NULL DEFAULT 0,
          consecutive_errors INTEGER NOT NULL DEFAULT 0,
          last_polled_at INTEGER,
          last_triggered_at INTEGER,
          last_error TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (flow_id, trigger_id)
        );
        CREATE INDEX IF NOT EXISTS idx_signal_trigger_states_flow
          ON signal_trigger_states(flow_id, updated_at DESC);
      `);

      if (hasRulesTable) {
        db.exec(`
          INSERT OR IGNORE INTO signal_trigger_states (
            flow_id, trigger_id, source_identity, cursor, seeded,
            trigger_count, consecutive_errors, last_polled_at, last_triggered_at, last_error, updated_at
          )
          SELECT
            id, 'primary', NULL, cursor, seeded,
            trigger_count, consecutive_errors, last_polled_at, last_triggered_at, last_error, updated_at
          FROM signal_flow_rules;
        `);
      }
    },
  },
  {
    version: 40,
    name: "0040_space_device_bindings_and_skills",
    mode: "transactional",
    up({ db, now }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );

      db.exec(`
        CREATE TABLE IF NOT EXISTS space_device_bindings (
          space_key TEXT NOT NULL,
          device_id TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '',
          local_cwd TEXT NOT NULL DEFAULT '',
          local_wiki_dir TEXT NOT NULL DEFAULT '',
          local_reference_paths_json TEXT NOT NULL DEFAULT '[]',
          allow_remote_exec INTEGER NOT NULL DEFAULT 0 CHECK(allow_remote_exec IN (0, 1)),
          exec_policy_json TEXT NOT NULL DEFAULT '{}',
          capabilities_json TEXT NOT NULL DEFAULT '{}',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (space_key, device_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_space_device_bindings_project
          ON space_device_bindings(project_id, device_id);
        CREATE INDEX IF NOT EXISTS idx_space_device_bindings_device
          ON space_device_bindings(device_id, updated_at DESC);
      `);

      if (!hasTable("task_projects")) return;

      const cols = db.prepare("PRAGMA table_info(task_projects)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "space_key")) {
        db.exec("ALTER TABLE task_projects ADD COLUMN space_key TEXT NOT NULL DEFAULT '';");
      }
      if (!cols.some((c) => c.name === "skill_ids_json")) {
        db.exec("ALTER TABLE task_projects ADD COLUMN skill_ids_json TEXT NOT NULL DEFAULT '[]';");
      }

      db.exec("CREATE INDEX IF NOT EXISTS idx_task_projects_org_space_key ON task_projects(org_id, space_key);");

      // Resolve or initialize the local device identity matching workspace-sync.ts format.
      let localDeviceId = "";
      if (hasTable("agent_workspace_settings")) {
        const settingRow = db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
          .get("sync_device_identity") as { value_json?: string } | undefined;
        if (settingRow?.value_json) {
          try {
            const parsed = JSON.parse(settingRow.value_json) as { deviceId?: string };
            if (typeof parsed?.deviceId === "string" && /^[a-zA-Z0-9_-]{4,64}$/.test(parsed.deviceId)) {
              localDeviceId = parsed.deviceId;
            }
          } catch {
            // ignore malformed JSON and regenerate below
          }
        }
        if (!localDeviceId) {
          localDeviceId = `dev-${randomBytes(6).toString("hex")}`;
          let deviceName = "";
          try {
            deviceName = hostname().trim().replace(/\.local$/i, "").slice(0, 48);
          } catch {
            deviceName = "";
          }
          if (!deviceName) {
            deviceName = process.platform === "darwin"
              ? "Mac"
              : process.platform === "win32"
                ? "Windows PC"
                : process.platform === "linux"
                  ? "Linux Server"
                  : "Keyline 设备";
          }
          db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
            .run(
              "sync_device_identity",
              JSON.stringify({
                deviceId: localDeviceId,
                deviceName,
                platform: process.platform,
                arch: process.arch,
                createdAt: now,
              }),
              now,
            );
        }
      } else {
        localDeviceId = `dev-${randomBytes(6).toString("hex")}`;
      }

      const projectRows = db.prepare(
        `SELECT id, org_id, slug, name, space_key, default_cwd, wiki_dir, reference_paths_json, updated_at
         FROM task_projects
         ORDER BY created_at ASC, id ASC`,
      ).all() as Array<{
        id: string;
        org_id: string;
        slug: string | null;
        name: string;
        space_key: string | null;
        default_cwd: string | null;
        wiki_dir: string | null;
        reference_paths_json: string | null;
        updated_at: number;
      }>;

      const takenKeys = new Set<string>();
      for (const row of projectRows) {
        const existingKey = row.space_key ? normalizeSpaceKey(row.space_key) : "";
        if (existingKey) takenKeys.add(existingKey);
      }

      const updateSpaceKeyStmt = db.prepare("UPDATE task_projects SET space_key = ? WHERE id = ?");
      const upsertBindingStmt = db.prepare(`
        INSERT OR IGNORE INTO space_device_bindings (
          space_key, device_id, project_id, local_cwd, local_wiki_dir, local_reference_paths_json,
          allow_remote_exec, exec_policy_json, capabilities_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, '{}', '{}', ?)
      `);

      for (const row of projectRows) {
        let spaceKey = row.space_key ? normalizeSpaceKey(row.space_key) : "";
        if (!spaceKey) {
          spaceKey = deriveSpaceKey({
            orgId: row.org_id,
            slug: row.slug,
            name: row.name,
            projectId: row.id,
            takenKeys,
          });
          takenKeys.add(spaceKey);
          updateSpaceKeyStmt.run(spaceKey, row.id);
        } else if (spaceKey !== row.space_key) {
          updateSpaceKeyStmt.run(spaceKey, row.id);
        }

        const localCwd = typeof row.default_cwd === "string" ? row.default_cwd.trim() : "";
        const localWikiDir = typeof row.wiki_dir === "string" ? row.wiki_dir.trim() : "";
        let refPathsJson = "[]";
        if (typeof row.reference_paths_json === "string" && row.reference_paths_json.trim()) {
          try {
            const parsed = JSON.parse(row.reference_paths_json);
            if (Array.isArray(parsed)) {
              const cleaned = [...new Set(parsed.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim()))].slice(0, 24);
              refPathsJson = JSON.stringify(cleaned);
            }
          } catch {
            refPathsJson = "[]";
          }
        }
        upsertBindingStmt.run(
          spaceKey,
          localDeviceId,
          row.id,
          localCwd,
          localWikiDir,
          refPathsJson,
          Number(row.updated_at) || now,
        );
      }
    },
  },
  {
    version: 41,
    name: "0041_space_peer_execution_and_queue",
    mode: "transactional",
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS space_peer_audit_logs (
          id TEXT PRIMARY KEY,
          caller_device_id TEXT NOT NULL,
          caller_device_name TEXT NOT NULL DEFAULT '',
          space_key TEXT NOT NULL,
          root_task_id TEXT NOT NULL DEFAULT '',
          method TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          verdict TEXT NOT NULL,
          exit_code INTEGER,
          duration_ms INTEGER,
          error_message TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_space_peer_audit_space_created
          ON space_peer_audit_logs(space_key, created_at DESC);

        CREATE TABLE IF NOT EXISTS space_peer_job_queue (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL DEFAULT '',
          project_id TEXT NOT NULL DEFAULT '',
          space_key TEXT NOT NULL,
          root_task_id TEXT NOT NULL DEFAULT '',
          task_id TEXT NOT NULL DEFAULT '',
          channel_id TEXT NOT NULL DEFAULT '',
          idempotency_key TEXT NOT NULL DEFAULT '',
          target_device_id TEXT NOT NULL DEFAULT '',
          target_condition_json TEXT NOT NULL DEFAULT '{}',
          method TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          expires_at INTEGER NOT NULL,
          dispatched_device_id TEXT NOT NULL DEFAULT '',
          result_json TEXT NOT NULL DEFAULT '',
          error_message TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_space_peer_queue_status
          ON space_peer_job_queue(status, space_key, created_at ASC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_space_peer_queue_idempotency
          ON space_peer_job_queue(space_key, idempotency_key)
          WHERE idempotency_key != '';
      `);

      const bgCols = db.prepare("PRAGMA table_info(background_tasks)").all() as Array<{ name: string }>;
      if (bgCols.length > 0 && !bgCols.some((c) => c.name === "target_node_json")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN target_node_json TEXT;");
      }
    },
  },
  {
    version: 42,
    name: "0042_skill_project_ownership",
    mode: "transactional",
    up({ db, now }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
      if (!hasTable("agent_skills")) return;

      const skillCols = db.prepare("PRAGMA table_info(agent_skills)").all() as Array<{ name: string }>;
      if (!skillCols.some((c) => c.name === "project_id")) {
        db.exec("ALTER TABLE agent_skills ADD COLUMN project_id TEXT;");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_agent_skills_project_id ON agent_skills(project_id);");

      // Backfill single-owner legacy `task_projects.skill_ids_json` entries onto `agent_skills.project_id`
      // and strip migrated IDs from `skill_ids_json` so ownership lives in one authoritative column.
      if (!hasTable("task_projects")) return;
      const projCols = db.prepare("PRAGMA table_info(task_projects)").all() as Array<{ name: string }>;
      if (!projCols.some((c) => c.name === "skill_ids_json")) return;

      const projects = db.prepare(
        "SELECT id, skill_ids_json, archived FROM task_projects WHERE archived = 0",
      ).all() as Array<{ id: string; skill_ids_json: string | null; archived: number }>;

      const ownersBySkill = new Map<string, Set<string>>();
      const parsedByProject = new Map<string, string[]>();
      for (const proj of projects) {
        let ids: string[] = [];
        try {
          const parsed = JSON.parse(proj.skill_ids_json || "[]");
          if (Array.isArray(parsed)) {
            ids = parsed
              .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
              .map((s) => s.trim());
          }
        } catch {
          ids = [];
        }
        parsedByProject.set(proj.id, ids);
        for (const sid of ids) {
          let owners = ownersBySkill.get(sid);
          if (!owners) {
            owners = new Set<string>();
            ownersBySkill.set(sid, owners);
          }
          owners.add(proj.id);
        }
      }

      const migratedByProject = new Map<string, Set<string>>();
      const updateSkillOwner = db.prepare(
        "UPDATE agent_skills SET project_id = ?, enabled = 1 WHERE id = ? AND instructions IS NOT NULL AND (project_id IS NULL OR project_id = '')",
      );
      for (const [skillId, owners] of ownersBySkill.entries()) {
        if (owners.size !== 1) continue;
        const [onlyProjectId] = owners;
        if (!onlyProjectId) continue;
        const res = updateSkillOwner.run(onlyProjectId, skillId);
        if (Number(res.changes) > 0) {
          let migrated = migratedByProject.get(onlyProjectId);
          if (!migrated) {
            migrated = new Set<string>();
            migratedByProject.set(onlyProjectId, migrated);
          }
          migrated.add(skillId);
        }
      }

      const updateProjSkills = db.prepare(
        "UPDATE task_projects SET skill_ids_json = ?, updated_at = ? WHERE id = ?",
      );
      for (const [projId, migrated] of migratedByProject.entries()) {
        const currentIds = parsedByProject.get(projId) ?? [];
        const remaining = currentIds.filter((sid) => !migrated.has(sid));
        updateProjSkills.run(JSON.stringify(remaining), now, projId);
      }
    },
  },
  {
    version: 43,
    name: "0043_remove_matter_doc_plan_kind",
    mode: "fk_off_rebuild",
    up({ db }) {
      const hasTable = (table: string) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );

      // 1. Rebuild `matter_documents` to drop `'plan'` from the CHECK constraint
      //    and migrate all historical `'plan'` rows to regular `'doc'`.
      if (hasTable("matter_documents")) {
        const existingCols = new Set(
          (db.prepare("PRAGMA table_info(matter_documents)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        const orgExpr = existingCols.has("org_id") ? "org_id" : "NULL";
        db.exec(`
          CREATE TABLE matter_documents__new (
            id TEXT PRIMARY KEY,
            scope_key TEXT NOT NULL,
            channel_id TEXT REFERENCES channels(id),
            root_task_id TEXT REFERENCES background_tasks(id),
            org_id TEXT,
            doc_key TEXT NOT NULL,
            title TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'doc' CHECK(kind IN ('review', 'spec', 'doc')),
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

          INSERT INTO matter_documents__new (
            id, scope_key, channel_id, root_task_id, org_id, doc_key, title,
            kind, format, content, status, author_type, author_agent_id,
            source_run_id, current_revision, created_at, updated_at
          )
          SELECT
            id, scope_key, channel_id, root_task_id, ${orgExpr}, doc_key, title,
            CASE WHEN kind IN ('review', 'spec', 'doc') THEN kind ELSE 'doc' END,
            format, content, status, author_type, author_agent_id,
            source_run_id, current_revision, created_at, updated_at
          FROM matter_documents;

          DROP TABLE matter_documents;
          ALTER TABLE matter_documents__new RENAME TO matter_documents;

          CREATE INDEX IF NOT EXISTS matter_docs_channel_idx ON matter_documents(channel_id, updated_at DESC);
          CREATE INDEX IF NOT EXISTS matter_docs_root_idx ON matter_documents(root_task_id, updated_at DESC);
          CREATE INDEX IF NOT EXISTS matter_docs_status_idx ON matter_documents(kind, status, updated_at DESC);
          CREATE INDEX IF NOT EXISTS matter_docs_org_idx ON matter_documents(org_id, updated_at DESC);
        `);
      }

      // 2. Strip retired linkedDoc* fields from persisted `background_tasks.execution_plan_json`.
      if (hasTable("background_tasks")) {
        const bgCols = db.prepare("PRAGMA table_info(background_tasks)").all() as Array<{ name: string }>;
        if (bgCols.some((c) => c.name === "execution_plan_json")) {
          const rows = db.prepare(
            "SELECT id, execution_plan_json FROM background_tasks WHERE execution_plan_json IS NOT NULL AND execution_plan_json != ''",
          ).all() as Array<{ id: string; execution_plan_json: string }>;
          const updateStmt = db.prepare(
            "UPDATE background_tasks SET execution_plan_json = ? WHERE id = ?",
          );
          for (const row of rows) {
            try {
              const parsed = JSON.parse(row.execution_plan_json) as Record<string, unknown>;
              if (
                parsed
                && typeof parsed === "object"
                && !Array.isArray(parsed)
                && ("linkedDocId" in parsed || "linkedDocKey" in parsed || "linkedDocTitle" in parsed || "linkedDocRevision" in parsed)
              ) {
                delete parsed.linkedDocId;
                delete parsed.linkedDocKey;
                delete parsed.linkedDocTitle;
                delete parsed.linkedDocRevision;
                updateStmt.run(JSON.stringify(parsed), row.id);
              }
            } catch {
              // Ignore malformed legacy JSON
            }
          }
        }
      }
    },
  },
  {
    version: 44,
    name: "0044_add_project_lobby_matter_role",
    mode: "transactional",
    up({ db }) {
      const hasBg = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'background_tasks'").get(),
      );
      if (!hasBg) return;
      const cols = new Set(
        (db.prepare("PRAGMA table_info(background_tasks)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!cols.has("matter_role")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN matter_role TEXT NOT NULL DEFAULT 'standard';");
      }
      if (!cols.has("source_matter_id")) {
        db.exec("ALTER TABLE background_tasks ADD COLUMN source_matter_id TEXT;");
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_background_tasks_project_lobby
          ON background_tasks(project_id)
          WHERE matter_role = 'project_lobby' AND project_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_background_tasks_source_matter
          ON background_tasks(source_matter_id)
          WHERE source_matter_id IS NOT NULL;
      `);
    },
  },
  {
    version: 45,
    name: "0045_subagent_routing_learning",
    mode: "transactional",
    up({ db }) {
      db.exec(SUBAGENT_ROUTING_SCHEMA_V45);
    },
  },
  {
    version: 46,
    name: "0046_global_lobby_matter_role",
    mode: "transactional",
    up({ db }) {
      const hasTable = (table: string): boolean => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
      if (!hasTable("background_tasks")) return;
      db.exec("DROP INDEX IF EXISTS idx_background_tasks_project_lobby;");
      const tableCols = (table: string): Set<string> => (
        hasTable(table)
          ? new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name))
          : new Set<string>()
      );
      const runsCols = tableCols("runs");
      const mailCols = tableCols("agent_mailbox");
      const docCols = tableCols("matter_documents");
      const approvalCols = tableCols("approval_requests");
      const sessionCols = tableCols("channel_sessions");
      const legacyLobbies = db.prepare(
        "SELECT id FROM background_tasks WHERE matter_role = 'project_lobby'",
      ).all() as Array<{ id: string }>;
      for (const row of legacyLobbies) {
        const runRefCols = ["background_task_id", "foreground_task_id", "topic_id"].filter((c) => runsCols.has(c));
        const runCount = runRefCols.length > 0
          ? Number(
              (db.prepare(
                `SELECT COUNT(*) AS cnt FROM runs WHERE ${runRefCols.map((c) => `${c} = ?`).join(" OR ")}`,
              ).get(...runRefCols.map(() => row.id)) as { cnt: number } | undefined)?.cnt ?? 0,
            )
          : 0;
        const mailCount = mailCols.has("task_id") && mailCols.has("root_task_id")
          ? Number((db.prepare("SELECT COUNT(*) AS cnt FROM agent_mailbox WHERE task_id = ? OR root_task_id = ?").get(row.id, row.id) as { cnt: number } | undefined)?.cnt ?? 0)
          : 0;
        const docCount = docCols.has("root_task_id")
          ? Number((db.prepare("SELECT COUNT(*) AS cnt FROM matter_documents WHERE root_task_id = ?").get(row.id) as { cnt: number } | undefined)?.cnt ?? 0)
          : 0;
        const approvalCount = approvalCols.has("task_id")
          ? Number((db.prepare("SELECT COUNT(*) AS cnt FROM approval_requests WHERE task_id = ?").get(row.id) as { cnt: number } | undefined)?.cnt ?? 0)
          : 0;
        const childCount = Number(
          (db.prepare("SELECT COUNT(*) AS cnt FROM background_tasks WHERE parent_task_id = ? OR (root_task_id = ? AND id != ?)").get(row.id, row.id, row.id) as { cnt: number } | undefined)?.cnt ?? 0,
        );
        if (runCount === 0 && mailCount === 0 && docCount === 0 && approvalCount === 0 && childCount === 0) {
          if (sessionCols.has("task_id")) {
            db.prepare("DELETE FROM channel_sessions WHERE task_id = ?").run(row.id);
          }
          db.prepare("DELETE FROM background_tasks WHERE id = ?").run(row.id);
        } else {
          db.prepare("UPDATE background_tasks SET matter_role = 'standard' WHERE id = ?").run(row.id);
        }
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_background_tasks_global_lobby
          ON background_tasks(org_id)
          WHERE matter_role = 'global_lobby' AND org_id IS NOT NULL;
      `);
    },
  },
  {
    version: 47,
    name: "0047_subagent_plan_step_routing",
    mode: "transactional",
    up({ db }) {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_routing_runs'").get(),
      );
      if (!hasTable) return;
      const cols = new Set(
        (db.prepare("PRAGMA table_info(subagent_routing_runs)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!cols.has("plan_step_id")) {
        db.exec("ALTER TABLE subagent_routing_runs ADD COLUMN plan_step_id TEXT");
      }
      if (!cols.has("plan_suggested_tier")) {
        db.exec("ALTER TABLE subagent_routing_runs ADD COLUMN plan_suggested_tier TEXT");
      }
      if (!cols.has("tier_override_direction")) {
        db.exec("ALTER TABLE subagent_routing_runs ADD COLUMN tier_override_direction TEXT");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS subagent_routing_runs_plan_step_idx
          ON subagent_routing_runs(root_task_id, plan_step_id, finished_at DESC);
      `);
    },
  },
  {
    version: 48,
    name: "0048_canonical_primary_partner",
    mode: "transactional",
    up({ db }) {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get(),
      );
      if (!hasTable) return;
      const cols = new Set(
        (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!cols.has("canonical_id")) {
        db.exec("ALTER TABLE agents ADD COLUMN canonical_id TEXT");
      }
      if (!cols.has("identity_revision")) {
        db.exec("ALTER TABLE agents ADD COLUMN identity_revision INTEGER NOT NULL DEFAULT 1");
      }
      if (!cols.has("is_unbound_default")) {
        db.exec("ALTER TABLE agents ADD COLUMN is_unbound_default INTEGER NOT NULL DEFAULT 0 CHECK(is_unbound_default IN (0, 1))");
      }
      const rows = db.prepare("SELECT id FROM agents WHERE canonical_id IS NULL OR trim(canonical_id) = ''").all() as Array<{ id: string }>;
      const backfill = db.prepare("UPDATE agents SET canonical_id = ? WHERE id = ?");
      for (const row of rows) {
        backfill.run(`canon:${randomUUID().slice(0, 12)}`, row.id);
      }
    },
  },
  {
    version: 49,
    name: "0049_subagent_attempts",
    mode: "transactional",
    up({ db }) { db.exec(WORK_SCHEMA_V49); },
  },
];
