import type { DatabaseSync } from "node:sqlite";
import type { LocalMigrationContext } from "./types.ts";

function tableDdl(db: DatabaseSync, table: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql?: string } | undefined;
  return String(row?.sql ?? "");
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  if (!tableExists(db, table)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function ensureColumnsForTable(
  db: DatabaseSync,
  table: string,
  specs: ReadonlyArray<[string, string]>,
): Set<string> {
  const added = new Set<string>();
  if (!tableExists(db, table)) return added;
  const cols = tableColumns(db, table);
  for (const [col, def] of specs) {
    if (!cols.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      cols.add(col);
      added.add(col);
    }
  }
  return added;
}

/**
 * Runs ALL historical table-rebuild migrations with `PRAGMA foreign_keys = OFF`
 * outside any outer transaction. Must ONLY be invoked by `MigrationRunner` during
 * pre-v11 legacy database upgrades.
 */
export function runLegacyTableRebuildsFkOff(db: DatabaseSync): void {
  // 1. Rebuild legacy `agents` table with global `slug TEXT NOT NULL UNIQUE`
  {
    const ddl = tableDdl(db, "agents");
    if (ddl && /\bslug\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i.test(ddl)) {
      const cols = tableColumns(db, "agents");
      const has = (name: string) => cols.has(name);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          DROP TABLE IF EXISTS agents_v7;
          CREATE TABLE agents_v7 (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            avatar_json TEXT NOT NULL,
            runtime_provider_id TEXT NOT NULL REFERENCES runtime_providers(id),
            runtime_override_json TEXT,
            system_prompt TEXT NOT NULL DEFAULT '',
            default_cwd TEXT,
            workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
              CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
            skill_ids_json TEXT NOT NULL DEFAULT '[]',
            extension_ids_json TEXT NOT NULL DEFAULT '[]',
            mcp_policy_json TEXT NOT NULL,
            memory_mode TEXT NOT NULL DEFAULT 'shared_global'
              CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
            max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
            is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
            archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            role_title TEXT NOT NULL DEFAULT '',
            reports_to_agent_id TEXT,
            context_rules_json TEXT NOT NULL DEFAULT '{}',
            is_secretary INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1)),
            monthly_budget_usd REAL,
            org_id TEXT
          ) STRICT;
          INSERT INTO agents_v7 (
            id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
            system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
            mcp_policy_json, memory_mode, max_concurrency, is_builtin, archived, created_at, updated_at,
            role_title, reports_to_agent_id, context_rules_json, is_secretary, monthly_budget_usd, org_id
          )
          SELECT
            id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
            system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
            mcp_policy_json, memory_mode, max_concurrency, is_builtin, archived, created_at, updated_at,
            ${has("role_title") ? "COALESCE(role_title, '')" : "''"},
            ${has("reports_to_agent_id") ? "reports_to_agent_id" : "NULL"},
            ${has("context_rules_json") ? "COALESCE(context_rules_json, '{}')" : "'{}'"},
            ${has("is_secretary") ? "COALESCE(is_secretary, 0)" : "0"},
            ${has("monthly_budget_usd") ? "monthly_budget_usd" : "NULL"},
            ${has("org_id") ? "org_id" : "NULL"}
          FROM agents;
          DROP TABLE agents;
          ALTER TABLE agents_v7 RENAME TO agents;
          CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
          CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    }
  }

  // 2. Rebuild legacy `approval_requests` (pre-v5 decision cards or pre-v10 capability_grant action kind)
  {
    const ddl = tableDdl(db, "approval_requests");
    if (ddl && (!ddl.includes("capability_grant") || !ddl.includes("options_json") || !ddl.includes("owner_escalation"))) {
      const cols = tableColumns(db, "approval_requests");
      const has = (name: string) => cols.has(name);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          DROP TABLE IF EXISTS approval_requests_v10;
          CREATE TABLE approval_requests_v10 (
            id TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL REFERENCES channels(id),
            task_id TEXT REFERENCES background_tasks(id),
            root_task_id TEXT REFERENCES background_tasks(id),
            run_id TEXT REFERENCES runs(id),
            agent_id TEXT NOT NULL REFERENCES agents(id),
            action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover', 'secret_input', 'capability_grant')),
            title TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            attempted_json TEXT NOT NULL DEFAULT '[]',
            options_json TEXT NOT NULL DEFAULT '[]',
            chosen_option_id TEXT,
            detail_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
            decision_note TEXT,
            created_at INTEGER NOT NULL,
            resolved_at INTEGER
          ) STRICT;
          INSERT INTO approval_requests_v10 (
            id, channel_id, task_id, root_task_id, run_id, agent_id, action_kind, title,
            summary, attempted_json, options_json, chosen_option_id, detail_json, status,
            decision_note, created_at, resolved_at
          )
          SELECT
            id, channel_id, task_id, ${has("root_task_id") ? "root_task_id" : "NULL"}, run_id, agent_id, action_kind, title,
            ${has("summary") ? "COALESCE(summary, '')" : "''"}, ${has("attempted_json") ? "COALESCE(attempted_json, '[]')" : "'[]'"},
            ${has("options_json") ? "COALESCE(options_json, '[]')" : "'[]'"}, ${has("chosen_option_id") ? "chosen_option_id" : "NULL"},
            detail_json, status, decision_note, created_at, resolved_at
          FROM approval_requests;
          DROP TABLE approval_requests;
          ALTER TABLE approval_requests_v10 RENAME TO approval_requests;
          CREATE INDEX IF NOT EXISTS approval_requests_pending_idx ON approval_requests(status, created_at);
          CREATE INDEX IF NOT EXISTS approval_requests_root_idx ON approval_requests(root_task_id, status, created_at DESC);
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    }
  }

  // 3. Rebuild legacy `runtime_providers` (drop `builtin_api`) & `agents` (drop runtime FK + add `auto_approve`)
  {
    const provDdl = tableDdl(db, "runtime_providers");
    if (provDdl && provDdl.includes("builtin_api")) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (tableExists(db, "channel_sessions")) {
          db.exec(`
            DELETE FROM channel_sessions
            WHERE runtime_provider_id = 'builtin-api'
               OR runtime_provider_id IN (SELECT id FROM runtime_providers WHERE kind = 'builtin_api')
          `);
        }
        db.exec(`
          DROP TABLE IF EXISTS runtime_providers_v12;
          CREATE TABLE runtime_providers_v12 (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('acp_local', 'cli_process')),
            preset TEXT,
            command TEXT,
            config_json TEXT NOT NULL,
            available INTEGER NOT NULL DEFAULT 0 CHECK(available IN (0, 1)),
            detected_version TEXT,
            last_checked_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          INSERT INTO runtime_providers_v12 (
            id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at
          )
          SELECT
            id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at
          FROM runtime_providers
          WHERE kind IN ('acp_local', 'cli_process') AND id != 'builtin-api';
          DROP TABLE runtime_providers;
          ALTER TABLE runtime_providers_v12 RENAME TO runtime_providers;
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    }

    const hasProvidersTable = tableExists(db, "runtime_providers");
    const agentsDdl = tableDdl(db, "agents");
    const needsAgentsRebuild = Boolean(
      agentsDdl && (
        /REFERENCES\s+runtime_providers\s*\(\s*id\s*\)/i.test(agentsDdl)
        || (agentsDdl.includes("execution_safety_mode") && !agentsDdl.includes("'auto_approve'"))
      ),
    );
    if (needsAgentsRebuild) {
      const cols = tableColumns(db, "agents");
      const has = (name: string) => cols.has(name);
      const providerExpr = hasProvidersTable
        ? `CASE
            WHEN runtime_provider_id = 'builtin-api'
              OR (runtime_provider_id != '' AND runtime_provider_id NOT IN (SELECT id FROM runtime_providers))
            THEN ''
            ELSE runtime_provider_id
          END`
        : `CASE WHEN runtime_provider_id = 'builtin-api' THEN '' ELSE runtime_provider_id END`;
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          DROP TABLE IF EXISTS agents_v12;
          CREATE TABLE agents_v12 (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            avatar_json TEXT NOT NULL,
            runtime_provider_id TEXT NOT NULL DEFAULT '',
            runtime_override_json TEXT,
            fallback_runtime_provider_ids_json TEXT NOT NULL DEFAULT '[]',
            system_prompt TEXT NOT NULL DEFAULT '',
            default_cwd TEXT,
            workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
              CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
            skill_ids_json TEXT NOT NULL DEFAULT '[]',
            extension_ids_json TEXT NOT NULL DEFAULT '[]',
            mcp_policy_json TEXT NOT NULL,
            memory_mode TEXT NOT NULL DEFAULT 'shared_global'
              CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
            execution_safety_mode TEXT NOT NULL DEFAULT 'approve_high_risk'
              CHECK(execution_safety_mode IN ('readonly', 'workspace_write', 'approve_high_risk', 'auto_approve', 'full_auto')),
            max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
            is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
            archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            role_title TEXT NOT NULL DEFAULT '',
            reports_to_agent_id TEXT,
            context_rules_json TEXT NOT NULL DEFAULT '{}',
            is_secretary INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1)),
            monthly_budget_usd REAL,
            sort_order INTEGER,
            org_id TEXT
          ) STRICT;
          INSERT INTO agents_v12 (
            id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json, fallback_runtime_provider_ids_json,
            system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
            mcp_policy_json, memory_mode, execution_safety_mode, max_concurrency, is_builtin, archived, created_at, updated_at,
            role_title, reports_to_agent_id, context_rules_json, is_secretary, monthly_budget_usd, sort_order, org_id
          )
          SELECT
            id, slug, name, description, avatar_json,
            ${providerExpr},
            runtime_override_json,
            ${has("fallback_runtime_provider_ids_json") ? "COALESCE(fallback_runtime_provider_ids_json, '[]')" : "'[]'"},
            system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
            mcp_policy_json, memory_mode,
            ${has("execution_safety_mode") ? "COALESCE(execution_safety_mode, 'approve_high_risk')" : "'approve_high_risk'"},
            max_concurrency, is_builtin, archived, created_at, updated_at,
            ${has("role_title") ? "COALESCE(role_title, '')" : "''"},
            ${has("reports_to_agent_id") ? "reports_to_agent_id" : "NULL"},
            ${has("context_rules_json") ? "COALESCE(context_rules_json, '{}')" : "'{}'"},
            ${has("is_secretary") ? "COALESCE(is_secretary, 0)" : "0"},
            ${has("monthly_budget_usd") ? "monthly_budget_usd" : "NULL"},
            ${has("sort_order") ? "sort_order" : "NULL"},
            ${has("org_id") ? "org_id" : "NULL"}
          FROM agents;
          DROP TABLE agents;
          ALTER TABLE agents_v12 RENAME TO agents;
          CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
          CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    } else if (agentsDdl) {
      db.exec("UPDATE agents SET runtime_provider_id = '' WHERE runtime_provider_id = 'builtin-api'");
    }
  }

  // 4. Rebuild legacy `quick_actions` (pre-v3 `accepts_input` CHECK missing 'file'/'folder')
  {
    const qaDdl = tableDdl(db, "quick_actions");
    if (qaDdl && (!qaDdl.includes("'file'") || !qaDdl.includes("'folder'"))) {
      const cols = tableColumns(db, "quick_actions");
      const has = (name: string) => cols.has(name);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          DROP TABLE IF EXISTS quick_actions_v3;
          CREATE TABLE quick_actions_v3 (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL CHECK(kind IN ('agent_prompt', 'extension', 'transform_copy')),
            slash_slug TEXT,
            default_mode TEXT NOT NULL DEFAULT 'chat',
            agent_id TEXT,
            channel_id TEXT,
            project_id TEXT,
            prompt_template TEXT,
            auto_send INTEGER NOT NULL DEFAULT 1,
            extension_id TEXT,
            open_in_window INTEGER NOT NULL DEFAULT 0,
            transform TEXT,
            show_in_launcher INTEGER NOT NULL DEFAULT 1,
            show_in_context INTEGER NOT NULL DEFAULT 1,
            accepts_input TEXT NOT NULL DEFAULT 'text' CHECK(accepts_input IN ('any', 'text', 'image', 'file', 'folder', 'none')),
            accept_extensions_json TEXT NOT NULL DEFAULT '[]',
            match_apps_json TEXT NOT NULL DEFAULT '[]',
            match_url_patterns_json TEXT NOT NULL DEFAULT '[]',
            pinned INTEGER NOT NULL DEFAULT 1,
            sort_order INTEGER NOT NULL DEFAULT 100,
            is_builtin INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          INSERT INTO quick_actions_v3 (
            id, title, description, kind, slash_slug, default_mode, agent_id, channel_id, project_id,
            prompt_template, auto_send, extension_id, open_in_window, transform,
            show_in_launcher, show_in_context, accepts_input, accept_extensions_json,
            match_apps_json, match_url_patterns_json, pinned, sort_order, is_builtin, created_at, updated_at
          )
          SELECT
            id, title, description, kind,
            ${has("slash_slug") ? "slash_slug" : "NULL"},
            ${has("default_mode") ? "COALESCE(default_mode, 'chat')" : "'chat'"},
            agent_id, channel_id,
            ${has("project_id") ? "project_id" : "NULL"},
            prompt_template, auto_send, extension_id, open_in_window, transform,
            show_in_launcher, show_in_context, accepts_input,
            ${has("accept_extensions_json") ? "COALESCE(accept_extensions_json, '[]')" : "'[]'"},
            ${has("match_apps_json") ? "COALESCE(match_apps_json, '[]')" : "'[]'"},
            ${has("match_url_patterns_json") ? "COALESCE(match_url_patterns_json, '[]')" : "'[]'"},
            pinned, sort_order, is_builtin, created_at, updated_at
          FROM quick_actions;
          DROP TABLE quick_actions;
          ALTER TABLE quick_actions_v3 RENAME TO quick_actions;
          CREATE INDEX IF NOT EXISTS quick_actions_order_idx ON quick_actions(pinned DESC, sort_order ASC, created_at ASC);
          CREATE INDEX IF NOT EXISTS quick_actions_project_idx ON quick_actions(project_id, pinned DESC, sort_order ASC, created_at ASC);
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    }
  }

  // 5. Rebuild legacy `agent_mailbox` (pre-v5 missing `failure_report` or `root_task_id`)
  {
    const mailboxDdl = tableDdl(db, "agent_mailbox");
    if (mailboxDdl && (!mailboxDdl.includes("failure_report") || !mailboxDdl.includes("root_task_id"))) {
      const cols = tableColumns(db, "agent_mailbox");
      const has = (name: string) => cols.has(name);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          DROP TABLE IF EXISTS agent_mailbox_v5;
          CREATE TABLE agent_mailbox_v5 (
            id TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
            task_id TEXT REFERENCES background_tasks(id),
            root_task_id TEXT REFERENCES background_tasks(id),
            from_agent_id TEXT REFERENCES agents(id),
            to_agent_id TEXT REFERENCES agents(id),
            kind TEXT NOT NULL CHECK(kind IN ('delegate', 'question', 'answer', 'handoff', 'review_request', 'review_verdict', 'status', 'failure_report', 'recovery_action', 'escalation', 'boss_instruction')),
            subject TEXT NOT NULL,
            body TEXT NOT NULL,
            artifact_ids_json TEXT NOT NULL DEFAULT '[]',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            read_at INTEGER,
            hop_count INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
          ) STRICT;
          INSERT INTO agent_mailbox_v5 (
            id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id, kind,
            subject, body, artifact_ids_json, metadata_json, read_at, hop_count, created_at
          )
          SELECT
            id, channel_id, task_id,
            ${has("root_task_id") ? "root_task_id" : "NULL"},
            from_agent_id, to_agent_id, kind,
            subject, body, artifact_ids_json,
            ${has("metadata_json") ? "COALESCE(metadata_json, '{}')" : "'{}'"},
            read_at, hop_count, created_at
          FROM agent_mailbox;
          DROP TABLE agent_mailbox;
          ALTER TABLE agent_mailbox_v5 RENAME TO agent_mailbox;
          CREATE INDEX IF NOT EXISTS agent_mailbox_inbox_idx ON agent_mailbox(channel_id, to_agent_id, read_at, created_at);
          CREATE INDEX IF NOT EXISTS agent_mailbox_root_idx ON agent_mailbox(root_task_id, created_at ASC);
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    }
  }

  // 6. Rebuild legacy `agent_skill_sources` (pre-skillhub CHECK constraint)
  {
    const skillSourcesDdl = tableDdl(db, "agent_skill_sources");
    if (skillSourcesDdl && !skillSourcesDdl.includes("'skillhub'")) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
          DROP TABLE IF EXISTS agent_skill_sources_v2;
          CREATE TABLE agent_skill_sources_v2 (
            skill_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN ('github', 'git', 'skillhub')),
            repo_url TEXT NOT NULL,
            repo_slug TEXT,
            ref TEXT NOT NULL,
            subpath TEXT NOT NULL,
            installed_tree_sha TEXT NOT NULL,
            installed_commit_sha TEXT NOT NULL,
            installed_commit_message TEXT,
            installed_updated_at TEXT,
            installed_content_hash TEXT NOT NULL,
            installed_at INTEGER NOT NULL,
            upstream_tree_sha TEXT,
            upstream_commit_sha TEXT,
            upstream_commit_message TEXT,
            upstream_updated_at TEXT,
            last_checked_at INTEGER,
            last_check_error TEXT,
            license TEXT,
            bundled_preset INTEGER NOT NULL DEFAULT 0 CHECK(bundled_preset IN (0, 1))
          ) STRICT;
          INSERT INTO agent_skill_sources_v2 (
            skill_id, kind, repo_url, repo_slug, ref, subpath,
            installed_tree_sha, installed_commit_sha, installed_commit_message, installed_updated_at,
            installed_content_hash, installed_at,
            upstream_tree_sha, upstream_commit_sha, upstream_commit_message, upstream_updated_at,
            last_checked_at, last_check_error, license, bundled_preset
          )
          SELECT
            skill_id, kind, repo_url, repo_slug, ref, subpath,
            installed_tree_sha, installed_commit_sha, installed_commit_message, installed_updated_at,
            installed_content_hash, installed_at,
            upstream_tree_sha, upstream_commit_sha, upstream_commit_message, upstream_updated_at,
            last_checked_at, last_check_error, license, bundled_preset
          FROM agent_skill_sources;
          DROP TABLE agent_skill_sources;
          ALTER TABLE agent_skill_sources_v2 RENAME TO agent_skill_sources;
        `);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw error;
      }
    }
  }
}

/**
 * Adds all columns introduced across historical v0..v10 schema evolutions to any ALREADY-EXISTING
 * pre-v11 tables BEFORE `ensureLatestBaseSchema()` creates missing tables and indexes.
 * Must run INSIDE an active transaction.
 */
export function ensureLegacyColumnsForExistingTables(db: DatabaseSync): {
  migratedTopicsColumn: boolean;
} {
  ensureColumnsForTable(db, "tool_executions", [
    ["input", "TEXT"],
    ["output", "TEXT"],
  ]);

  const runsAdded = ensureColumnsForTable(db, "runs", [
    ["background_task_id", "TEXT"],
    ["background_only", "INTEGER NOT NULL DEFAULT 0"],
    ["foreground_task_id", "TEXT"],
    ["topic_id", "TEXT REFERENCES background_tasks(id)"],
    ["channel_id", "TEXT REFERENCES channels(id)"],
    ["agent_id", "TEXT REFERENCES agents(id)"],
    ["runtime_kind", "TEXT"],
    ["external_session_id", "TEXT"],
    ["workspace_path", "TEXT"],
    ["parent_run_id", "TEXT REFERENCES runs(id)"],
    ["rewound_at", "INTEGER"],
  ]);
  const migratedTopicsColumn = runsAdded.has("topic_id");

  ensureColumnsForTable(db, "messages", [
    ["reply_to", "TEXT"],
    ["channel_id", "TEXT REFERENCES channels(id)"],
    ["sender_type", "TEXT NOT NULL DEFAULT 'user'"],
    ["sender_agent_id", "TEXT REFERENCES agents(id)"],
    ["mentions_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["external_origin_json", "TEXT"],
  ]);

  ensureColumnsForTable(db, "artifacts", [
    ["org_id", "TEXT"],
  ]);

  ensureColumnsForTable(db, "memory_versions", [
    ["temporality", "TEXT NOT NULL DEFAULT 'unspecified' CHECK (temporality IN ('unspecified','recent','ongoing'))"],
    ["time_expression", "TEXT"],
  ]);

  ensureColumnsForTable(db, "background_tasks", [
    ["mode", "TEXT"],
    ["source_message_id", "TEXT"],
    ["channel_id", "TEXT"],
    ["assignee_agent_id", "TEXT"],
    ["creator_agent_id", "TEXT"],
    ["reviewer_agent_id", "TEXT"],
    ["parent_task_id", "TEXT"],
    ["workspace_mode", "TEXT NOT NULL DEFAULT 'isolated_dir'"],
    ["workspace_path", "TEXT"],
    ["review_round", "INTEGER NOT NULL DEFAULT 0"],
    ["max_review_rounds", "INTEGER NOT NULL DEFAULT 3"],
    ["priority", "INTEGER NOT NULL DEFAULT 0"],
    ["task_kind", "TEXT NOT NULL DEFAULT 'matter'"],
    ["root_task_id", "TEXT"],
    ["owner_agent_id", "TEXT"],
    ["collaborator_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["matter_phase", "TEXT"],
    ["progress_done", "INTEGER NOT NULL DEFAULT 0"],
    ["progress_total", "INTEGER NOT NULL DEFAULT 0"],
    ["recovery_attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["max_recovery_attempts", "INTEGER NOT NULL DEFAULT 3"],
    ["boss_summary", "TEXT"],
    ["org_id", "TEXT"],
    ["project_id", "TEXT"],
    ["execution_safety_mode", "TEXT"],
    ["disposition", "TEXT"],
    ["last_delivered_at", "INTEGER"],
    ["last_viewed_at", "INTEGER"],
    ["closed_at", "INTEGER"],
    ["waiting_meta_json", "TEXT"],
    ["handoff_brief_json", "TEXT"],
    ["working_ledger_json", "TEXT"],
    ["runtime_provider_id", "TEXT"],
    ["title_source", "TEXT"],
  ]);

  ensureColumnsForTable(db, "task_schedules", [
    ["channel_id", "TEXT"],
    ["target_agent_id", "TEXT"],
    ["workflow_mode", "TEXT NOT NULL DEFAULT 'single'"],
    ["require_approval_on_write", "INTEGER NOT NULL DEFAULT 1"],
    ["org_id", "TEXT"],
    ["project_id", "TEXT"],
    ["playbook_id", "TEXT"],
    ["tool_id", "TEXT"],
    ["tool_input_json", "TEXT"],
    ["tool_gate_mode", "TEXT"],
    ["notify_connector_binding_id", "TEXT"],
    ["notify_external_chat_id", "TEXT"],
    ["only_notify_on_change", "INTEGER NOT NULL DEFAULT 0"],
    ["last_result_hash", "TEXT"],
    ["last_tool_output_hash", "TEXT"],
    ["last_skipped_unchanged_at", "INTEGER"],
  ]);

  ensureColumnsForTable(db, "folder_watchers", [
    ["project_id", "TEXT"],
    ["recursive", "INTEGER NOT NULL DEFAULT 0"],
    ["glob_pattern", "TEXT"],
    ["tool_id", "TEXT"],
    ["tool_gate_mode", "TEXT"],
  ]);

  ensureColumnsForTable(db, "organizations", [
    ["workspace_dir", "TEXT"],
    ["state_dir", "TEXT"],
    ["cloud_space_id", "TEXT"],
    ["cloud_server_url", "TEXT"],
    ["cloud_space_role", "TEXT"],
    ["cloud_member_count", "INTEGER"],
    ["cloud_space_detached", "INTEGER NOT NULL DEFAULT 0"],
    ["cloud_space_synced_at", "INTEGER"],
  ]);

  ensureColumnsForTable(db, "agents", [
    ["role_title", "TEXT NOT NULL DEFAULT ''"],
    ["reports_to_agent_id", "TEXT"],
    ["context_rules_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["is_secretary", "INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1))"],
    ["monthly_budget_usd", "REAL"],
    ["org_id", "TEXT"],
    ["fallback_runtime_provider_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["execution_safety_mode", "TEXT NOT NULL DEFAULT 'approve_high_risk'"],
    ["sort_order", "INTEGER"],
  ]);

  ensureColumnsForTable(db, "channels", [
    ["org_id", "TEXT"],
    ["last_reply_at", "INTEGER"],
    ["last_viewed_at", "INTEGER"],
  ]);
  ensureColumnsForTable(db, "matter_documents", [["org_id", "TEXT"]]);

  ensureColumnsForTable(db, "mcp_servers", [
    ["env_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["headers_json", "TEXT NOT NULL DEFAULT '{}'"],
  ]);

  ensureColumnsForTable(db, "task_projects", [
    ["slug", "TEXT NOT NULL DEFAULT ''"],
    ["instructions", "TEXT NOT NULL DEFAULT ''"],
    ["wiki_dir", "TEXT"],
    ["reference_paths_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["context_urls_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["pinned_doc_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
  ]);

  ensureColumnsForTable(db, "tool_registry", [
    ["project_id", "TEXT"],
    ["scope_mode", "TEXT NOT NULL DEFAULT 'global'"],
    ["keywords_json", "TEXT"],
    ["triggers_json", "TEXT"],
    ["default_window_size_json", "TEXT"],
  ]);

  ensureColumnsForTable(db, "quick_actions", [
    ["slash_slug", "TEXT"],
    ["default_mode", "TEXT NOT NULL DEFAULT 'chat'"],
    ["accept_extensions_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["project_id", "TEXT"],
    ["match_apps_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["match_url_patterns_json", "TEXT NOT NULL DEFAULT '[]'"],
  ]);

  const epAdded = ensureColumnsForTable(db, "platform_endpoints", [
    ["enabled", "INTEGER NOT NULL DEFAULT 1"],
  ]);
  if (epAdded.has("enabled")) {
    db.exec("UPDATE platform_endpoints SET enabled = 0 WHERE status = 'disabled'");
  }

  db.exec("DROP INDEX IF EXISTS background_tasks_goal_idx;");
  return { migratedTopicsColumn };
}

const LEGACY_DISCUSSION_ONLY = "(background_tasks.mode IS 'foreground' AND substr(background_tasks.request_id, 1, 6) = 'topic:')";

/**
 * Runs all previously scattered one-time historical data repairs inside the active
 * `v11` migration transaction (zero nested `BEGIN` statements).
 */
export function runConsolidatedLegacyDataRepairs(ctx: LocalMigrationContext): void {
  const { db, stores, flags } = ctx;

  // 1. Topic link backfill when `runs.topic_id` was newly added
  if (flags.migratedTopicsColumn) {
    db.exec(`UPDATE runs AS r SET topic_id = foreground_task_id
      WHERE foreground_task_id IS NOT NULL AND background_task_id IS NULL AND background_only = 0
        AND EXISTS (SELECT 1 FROM background_tasks t WHERE t.id = r.foreground_task_id AND t.mode = 'foreground'
          AND r.id != COALESCE(t.source_run_id, (SELECT run_id FROM messages WHERE id = t.source_message_id), t.run_id))`);
  }

  // 2. Legacy flat `memory` table -> `memory_items`/`memory_versions`, plus `memory_jobs` backfill
  stores.memory.migrateLegacyFlatTable();
  if (flags.needsMemoryEpisodesBackfill) {
    db.exec(`INSERT OR IGNORE INTO memory_jobs
      SELECT id FROM runs WHERE status != 'running'
        AND NOT EXISTS (SELECT 1 FROM memory_episodes WHERE run_id = runs.id) ORDER BY rowid`);
  }

  // 3. Drop retired `goals` table
  if (tableExists(db, "goals")) {
    db.exec("UPDATE goals SET parent_goal_id = NULL; DROP TABLE IF EXISTS goals;");
  }

  // 4. Normalize non-plan document review statuses
  db.exec(`
    UPDATE matter_documents
    SET status = 'draft'
    WHERE kind != 'plan' AND status IN ('proposed', 'approved', 'changes_requested');
  `);

  // 5. Normalize tool_registry scope_mode invariants
  db.exec(`
    UPDATE tool_registry SET scope_mode = 'project' WHERE project_id IS NOT NULL AND scope_mode = 'global';
    UPDATE tool_registry SET scope_mode = 'global', project_id = NULL WHERE source_kind = 'builtin' AND (scope_mode != 'global' OR project_id IS NOT NULL);
  `);

  // 6. Repair discussion-only foreground task `run_id` ownership
  db.exec(`UPDATE background_tasks
    SET run_id = source.id, status = source.status, error = source.error,
      finished_at = CASE WHEN source.status = 'running' THEN NULL ELSE source.updated_at END
    FROM runs source
    WHERE ${LEGACY_DISCUSSION_ONLY} AND background_tasks.run_id IS NOT source.id
      AND source.id = COALESCE(background_tasks.source_run_id,
        (SELECT run_id FROM messages WHERE id = background_tasks.source_message_id))`);

  // 7. Hard isolation backfill: group chats must never retain legacy `owner` trustScope
  db.exec(`
    UPDATE external_channel_links
    SET trust_scope = 'trusted_external'
    WHERE source_kind = 'group' AND trust_scope = 'owner';
  `);

  // 8. Migrate legacy DB-only custom skills to real `<skillsDir>/<id>/SKILL.md` directories
  stores.skills.migrateDbOnlySkillsToDisk();

  // 9. Repair false-L3 initial external wiki baselines and trust-guard proposal approvals
  stores.wikiVersions.migrateLegacyWikiTrustLevelsInCurrentTx();

  // 10. Create unknown-field preservation table for forward-compatible multi-device sync
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_entity_unknown_fields (
      entity_type TEXT NOT NULL,
      logical_key TEXT NOT NULL,
      extra_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (entity_type, logical_key)
    ) STRICT;
  `);
}

// Some pre-runner connector tables kept bot_open_id even after the workspace
// itself had reached v16. Repair in place to retain foreign keys and chat IDs.
export function migrateLegacyEndpointIdentities(db: DatabaseSync) {
  const added = ensureColumnsForTable(db, "platform_endpoints", [
    ["credential_key", "TEXT"], ["external_app_id", "TEXT"], ["external_actor_id", "TEXT"],
    ["external_actor_name", "TEXT"], ["last_connected_at", "INTEGER"], ["last_error", "TEXT"],
    ["config_json", "TEXT NOT NULL DEFAULT '{}'"],
  ]);
  if (added.has("credential_key")) {
    db.exec("UPDATE platform_endpoints SET credential_key = 'connector:' || id WHERE credential_key IS NULL");
  }
  if (added.has("external_actor_id") && tableColumns(db, "platform_endpoints").has("bot_open_id")) {
    db.exec("UPDATE platform_endpoints SET external_actor_id = NULLIF(trim(bot_open_id), '') WHERE external_actor_id IS NULL");
  }
}
