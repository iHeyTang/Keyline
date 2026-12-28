import type { DatabaseSync } from "node:sqlite";
import { normalizeMemoryName } from "../memory-scope.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, DEFAULT_EXECUTION_SAFETY_MODE, UNBOUND_RUNTIME_PROVIDER_ID } from "../protocol.ts";
import { WORK_HISTORY_TRIGGERS } from "../work-history-schema.ts";
import { repairDanglingPartnerRefs } from "./repair-dangling-partner-refs.ts";

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function getColumnSet(db: DatabaseSync, table: string): Set<string> {
  if (!hasTable(db, table)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => String(r.name)));
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mergeStringArrays(lists: string[][]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      if (typeof item !== "string") continue;
      const clean = item.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function updateColumnIfExists(db: DatabaseSync, table: string, column: string, fromId: string, toId: string): void {
  const cols = getColumnSet(db, table);
  if (!cols.has(column)) return;
  db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId);
}

/**
 * Migration v32 (`0032_single_partner_and_spaces`, mode: `fk_off_rebuild`):
 *
 * 1. Converges every workspace/org to a single active Partner in `agents`, losslessly migrating:
 *    - specialist skills & extensions -> single partner
 *    - specialist explicit `task_projects.default_agent_id` engine overrides -> space default engine
 *    - all `agent:<id>` memories -> `global` (deduped, tagged `legacy_partner:<name>`)
 *    - all foreign keys, external bindings, channels, reviews, approvals, documents, tools, usage -> single partner
 * 2. Drops multi-partner structures:
 *    - `DROP TABLE channel_members`
 *    - drops `is_secretary`, `reports_to_agent_id`, `role_title`, `sort_order`, `context_rules_json`, `monthly_budget_usd` from `agents`
 *    - adds `UNIQUE(COALESCE(org_id, '')) WHERE archived = 0` on `agents`
 *    - drops `default_agent_id` from `task_projects`
 *    - upgrades `task_reviews` to cross-engine `(reviewer_runtime_provider_id, reviewer_model, reviewer_label)`
 *    - drops `owner_agent_id`, `creator_agent_id`, `reviewer_agent_id`, `collaborator_ids_json`, `partner_creation_json` from `background_tasks`
 *    - drops `target_agent_id` from `task_schedules`, `folder_watchers`, `github_watchers`
 *    - drops `agent_id` from `quick_actions`
 * 3. Upgrades Spaces (`task_projects`) & External Channels (`external_channel_links`) for peer-level bidirectional read-only linking:
 *    - `task_projects`: adds `icon`, `context_scope_mode`, `linked_project_ids_json`, `linked_channel_ids_json`, `runtime_provider_id`, `runtime_override_json`
 *    - `external_channel_links`: adds `linked_project_ids_json`
 */
export function migrateToSinglePartnerAndSpaces(db: DatabaseSync, now: number): void {
  const hasAgents = hasTable(db, "agents");
  const agentCols = getColumnSet(db, "agents");
  const hasTaskProjects = hasTable(db, "task_projects");
  const projectCols = getColumnSet(db, "task_projects");
  const hasReviews = hasTable(db, "task_reviews");
  const reviewCols = getColumnSet(db, "task_reviews");

  // Map: orgKey (org_id ?? '') -> canonical primary agent row
  const primaryByOrg = new Map<string, { id: string; orgId: string | null; name: string }>();
  const retiredAgents: Array<{
    id: string;
    orgId: string | null;
    name: string;
    runtimeProviderId: string;
    runtimeOverrideJson: string | null;
    skillIds: string[];
    extensionIds: string[];
    primaryId: string;
  }> = [];

  // Map old agentId -> { runtimeProviderId, model, label } for task_reviews backfill before deleting rows
  const agentReviewMeta = new Map<string, { runtimeProviderId: string | null; model: string | null; label: string }>();
  const providerNameById = new Map<string, string>();
  if (hasTable(db, "runtime_providers")) {
    const provRows = db.prepare("SELECT id, name, preset FROM runtime_providers").all() as Array<{
      id: string;
      name: string;
      preset: string | null;
    }>;
    for (const p of provRows) {
      providerNameById.set(p.id, p.name || p.preset || p.id);
    }
  }

  if (hasAgents) {
    const hasIsSecretary = agentCols.has("is_secretary");
    const hasSortOrder = agentCols.has("sort_order");
    const rows = db.prepare(`
      SELECT id, org_id, name, runtime_provider_id, runtime_override_json,
             skill_ids_json, extension_ids_json, archived, created_at
             ${hasIsSecretary ? ", is_secretary" : ", 0 AS is_secretary"}
             ${hasSortOrder ? ", sort_order" : ", NULL AS sort_order"}
      FROM agents
      ORDER BY archived ASC, is_secretary DESC,
               CASE WHEN id = '${DEFAULT_AGENT_ID}' THEN 0 ELSE 1 END ASC,
               CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC,
               sort_order ASC, created_at ASC, id ASC
    `).all() as Array<{
      id: string;
      org_id: string | null;
      name: string;
      runtime_provider_id: string | null;
      runtime_override_json: string | null;
      skill_ids_json: string | null;
      extension_ids_json: string | null;
      archived: number;
      created_at: number;
      is_secretary: number;
    }>;

    for (const row of rows) {
      const override = parseJsonSafe<Record<string, unknown>>(row.runtime_override_json, {});
      const model = typeof override.model === "string" && override.model.trim() ? override.model.trim() : null;
      const provId = typeof row.runtime_provider_id === "string" && row.runtime_provider_id.trim()
        ? row.runtime_provider_id.trim()
        : null;
      const provName = provId ? (providerNameById.get(provId) ?? provId) : "";
      const label = [provName || row.name, model].filter(Boolean).join(" · ") || row.name || "跨引擎复核";
      agentReviewMeta.set(row.id, { runtimeProviderId: provId, model, label });
    }

    const grouped = new Map<string, typeof rows>();
    for (const row of rows) {
      const orgKey = row.org_id ?? "";
      const list = grouped.get(orgKey) ?? [];
      list.push(row);
      grouped.set(orgKey, list);
    }

    for (const [orgKey, group] of grouped) {
      const primary = group[0]!;
      primaryByOrg.set(orgKey, { id: primary.id, orgId: primary.org_id, name: primary.name });

      // Ensure primary partner is active (not archived) if it is the sole kept row for the org.
      if (primary.archived !== 0) {
        db.prepare("UPDATE agents SET archived = 0, updated_at = ? WHERE id = ?").run(now, primary.id);
      }

      const skillLists: string[][] = [parseJsonSafe<string[]>(primary.skill_ids_json, [])];
      const extLists: string[][] = [parseJsonSafe<string[]>(primary.extension_ids_json, [])];

      for (let i = 1; i < group.length; i += 1) {
        const retired = group[i]!;
        const sIds = parseJsonSafe<string[]>(retired.skill_ids_json, []);
        const eIds = parseJsonSafe<string[]>(retired.extension_ids_json, []);
        skillLists.push(sIds);
        extLists.push(eIds);
        retiredAgents.push({
          id: retired.id,
          orgId: retired.org_id,
          name: retired.name,
          runtimeProviderId: retired.runtime_provider_id ?? UNBOUND_RUNTIME_PROVIDER_ID,
          runtimeOverrideJson: retired.runtime_override_json ?? null,
          skillIds: sIds,
          extensionIds: eIds,
          primaryId: primary.id,
        });
      }

      if (group.length > 1) {
        const mergedSkills = mergeStringArrays(skillLists);
        const mergedExts = mergeStringArrays(extLists);
        db.prepare("UPDATE agents SET skill_ids_json = ?, extension_ids_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(mergedSkills), JSON.stringify(mergedExts), now, primary.id);
      }
    }
  }

  // Inherit explicit space default_agent_id runtime onto task_projects before dropping default_agent_id
  const inheritedSpaceRuntime = new Map<string, { runtimeProviderId: string | null; runtimeOverrideJson: string | null }>();
  if (hasTaskProjects && projectCols.has("default_agent_id") && hasAgents) {
    const boundSpaces = db.prepare(`
      SELECT p.id AS project_id, a.runtime_provider_id, a.runtime_override_json
      FROM task_projects p
      JOIN agents a ON a.id = p.default_agent_id
      WHERE p.default_agent_id IS NOT NULL AND trim(p.default_agent_id) != ''
    `).all() as Array<{
      project_id: string;
      runtime_provider_id: string | null;
      runtime_override_json: string | null;
    }>;
    for (const row of boundSpaces) {
      const rp = typeof row.runtime_provider_id === "string" && row.runtime_provider_id.trim()
        ? row.runtime_provider_id.trim()
        : null;
      const ro = typeof row.runtime_override_json === "string" && row.runtime_override_json.trim()
        ? row.runtime_override_json
        : null;
      if (rp || ro) {
        inheritedSpaceRuntime.set(row.project_id, { runtimeProviderId: rp, runtimeOverrideJson: ro });
      }
    }
  }

  // 1. Losslessly merge ALL `agent:*` memories into `global` (dedup exact values, tag source with legacy_partner)
  if (hasTable(db, "memory_items") && hasTable(db, "memory_versions")) {
    const agentNameById = new Map<string, string>();
    if (hasAgents) {
      for (const a of db.prepare("SELECT id, name FROM agents").all() as Array<{ id: string; name: string }>) {
        agentNameById.set(a.id.toLowerCase(), a.name);
      }
    }

    const deleteMemoryItemWithChildren = (itemId: string) => {
      if (hasTable(db, "memory_relations")) {
        db.prepare(
          "DELETE FROM memory_relations WHERE version IN (SELECT version FROM memory_versions WHERE item_id = ?) OR target_version IN (SELECT version FROM memory_versions WHERE item_id = ?)",
        ).run(itemId, itemId);
      }
      db.prepare("DELETE FROM memory_versions WHERE item_id = ?").run(itemId);
      db.prepare("DELETE FROM memory_items WHERE id = ?").run(itemId);
    };

    // Delete forgotten legacy agent-scoped memory items (explicitly delete child rows since FK is OFF during rebuild)
    const forgottenAgentItems = db.prepare(
      "SELECT id FROM memory_items WHERE scope_id LIKE 'agent:%' AND forgotten = 1",
    ).all() as Array<{ id: string }>;
    for (const row of forgottenAgentItems) {
      deleteMemoryItemWithChildren(row.id);
    }

    const legacyMemItems = db.prepare(`
      SELECT i.id, i.scope, i.scope_id, i.key, i.key_id, i.kind,
             (SELECT v.version FROM memory_versions v WHERE v.item_id = i.id ORDER BY v.version DESC LIMIT 1) AS latest_version_id,
             (SELECT v.value FROM memory_versions v WHERE v.item_id = i.id ORDER BY v.version DESC LIMIT 1) AS latest_value,
             (SELECT v.source FROM memory_versions v WHERE v.item_id = i.id ORDER BY v.version DESC LIMIT 1) AS latest_source
      FROM memory_items i
      WHERE i.scope_id LIKE 'agent:%' AND i.forgotten = 0
      ORDER BY i.id ASC
    `).all() as Array<{
      id: string;
      scope: string;
      scope_id: string;
      key: string;
      key_id: string;
      kind: string;
      latest_version_id: number | null;
      latest_value: string | null;
      latest_source: string | null;
    }>;

    const findGlobalByKey = db.prepare(`
      SELECT i.id, i.forgotten,
             (SELECT v.value FROM memory_versions v WHERE v.item_id = i.id ORDER BY v.version DESC LIMIT 1) AS latest_value
      FROM memory_items i
      WHERE i.scope_id = 'global' AND i.key_id = ?
      LIMIT 1
    `);

    for (const item of legacyMemItems) {
      const rawAgentId = item.scope_id.slice("agent:".length);
      const partnerName = agentNameById.get(rawAgentId.toLowerCase()) || rawAgentId;
      const sourceTag = item.latest_source && item.latest_source.includes("legacy_partner:")
        ? item.latest_source
        : (item.latest_source ? `${item.latest_source} · legacy_partner:${partnerName}` : `legacy_partner:${partnerName}`);

      const normalizedValue = (item.latest_value ?? "").trim();
      const existingGlobal = findGlobalByKey.get(item.key_id) as {
        id: string;
        forgotten: number;
        latest_value: string | null;
      } | undefined;

      if (existingGlobal && existingGlobal.forgotten === 0) {
        if ((existingGlobal.latest_value ?? "").trim() === normalizedValue) {
          // Exact duplicate already in global -> remove redundant legacy item & its versions
          deleteMemoryItemWithChildren(item.id);
          continue;
        }
        // Key collision with different value -> disambiguate key cleanly so zero memories are lost
        let suffix = 0;
        let nextKey = `${item.key}（原 ${partnerName}）`;
        let nextKeyId = normalizeMemoryName(nextKey);
        while (findGlobalByKey.get(nextKeyId)) {
          suffix += 1;
          nextKey = `${item.key}（原 ${partnerName} #${suffix + 1}）`;
          nextKeyId = normalizeMemoryName(nextKey);
        }
        db.prepare("UPDATE memory_items SET scope = 'global', scope_id = 'global', key = ?, key_id = ? WHERE id = ?")
          .run(nextKey, nextKeyId, item.id);
        if (item.latest_version_id != null) {
          db.prepare("UPDATE memory_versions SET source = ? WHERE version = ?").run(sourceTag, item.latest_version_id);
        }
      } else {
        if (existingGlobal && existingGlobal.forgotten === 1) {
          deleteMemoryItemWithChildren(existingGlobal.id);
        }
        db.prepare("UPDATE memory_items SET scope = 'global', scope_id = 'global' WHERE id = ?").run(item.id);
        if (item.latest_version_id != null) {
          db.prepare("UPDATE memory_versions SET source = ? WHERE version = ?").run(sourceTag, item.latest_version_id);
        }
      }
    }

    if (hasTable(db, "memory_aliases")) {
      db.exec("DELETE FROM memory_aliases WHERE scope_id LIKE 'agent:%';");
    }
    if (hasTable(db, "memory_tasks")) {
      db.exec("UPDATE memory_tasks SET scope = 'global' WHERE scope LIKE 'agent:%';");
    }
  }

  // 2. Re-point all references from retired specialists to their org's canonical primary partner
  const externalChannelIds = new Set<string>();
  if (hasTable(db, "external_channel_links")) {
    for (const r of db.prepare("SELECT channel_id FROM external_channel_links").all() as Array<{ channel_id: string }>) {
      externalChannelIds.add(r.channel_id);
    }
  }

  for (const retired of retiredAgents) {
    // Archive retired specialist's non-external direct channels before repointing primary_agent_id
    if (hasTable(db, "channels")) {
      const directChannels = db.prepare(`
        SELECT id FROM channels
        WHERE primary_agent_id = ? AND kind = 'direct' AND id != ?
      `).all(retired.id, DEFAULT_CHANNEL_ID) as Array<{ id: string }>;
      for (const ch of directChannels) {
        if (!externalChannelIds.has(ch.id)) {
          db.prepare("UPDATE channels SET archived = 1, updated_at = ? WHERE id = ?").run(now, ch.id);
        }
      }
    }

    // Merge partner_bindings onto primaryId without violating UNIQUE(agent_id, endpoint_id)
    if (hasTable(db, "partner_bindings")) {
      const bindings = db.prepare("SELECT * FROM partner_bindings WHERE agent_id = ?").all(retired.id) as Array<{
        id: string;
        endpoint_id: string;
        enabled: number;
        modes_json: string;
        scope_json: string;
      }>;
      for (const b of bindings) {
        const existingPrimaryBinding = db.prepare(
          "SELECT id, enabled, modes_json, scope_json FROM partner_bindings WHERE agent_id = ? AND endpoint_id = ?",
        ).get(retired.primaryId, b.endpoint_id) as {
          id: string;
          enabled: number;
          modes_json: string;
          scope_json: string;
        } | undefined;

        if (existingPrimaryBinding) {
          const mergedModes = mergeStringArrays([
            parseJsonSafe<string[]>(existingPrimaryBinding.modes_json, []),
            parseJsonSafe<string[]>(b.modes_json, []),
          ]);
          const primaryScope = parseJsonSafe<Record<string, unknown>>(existingPrimaryBinding.scope_json, {});
          const retiredScope = parseJsonSafe<Record<string, unknown>>(b.scope_json, {});
          const mergedScope = {
            ...retiredScope,
            ...primaryScope,
            allowChatIds: mergeStringArrays([
              Array.isArray(primaryScope.allowChatIds) ? (primaryScope.allowChatIds as string[]) : [],
              Array.isArray(retiredScope.allowChatIds) ? (retiredScope.allowChatIds as string[]) : [],
            ]),
          };
          if (mergedScope.allowChatIds.length === 0) {
            delete (mergedScope as Record<string, unknown>).allowChatIds;
          }
          db.prepare("UPDATE partner_bindings SET enabled = ?, modes_json = ?, scope_json = ?, updated_at = ? WHERE id = ?")
            .run(
              existingPrimaryBinding.enabled || b.enabled ? 1 : 0,
              JSON.stringify(mergedModes.length > 0 ? mergedModes : ["interactive"]),
              JSON.stringify(mergedScope),
              now,
              existingPrimaryBinding.id,
            );
          // Re-point automation notify_connector_binding_id references before removing duplicate binding
          updateColumnIfExists(db, "task_schedules", "notify_connector_binding_id", b.id, existingPrimaryBinding.id);
          updateColumnIfExists(db, "folder_watchers", "notify_connector_binding_id", b.id, existingPrimaryBinding.id);
          updateColumnIfExists(db, "github_watchers", "notify_connector_binding_id", b.id, existingPrimaryBinding.id);
          db.prepare("DELETE FROM partner_bindings WHERE id = ?").run(b.id);
        } else {
          db.prepare("UPDATE partner_bindings SET agent_id = ?, updated_at = ? WHERE id = ?")
            .run(retired.primaryId, now, b.id);
        }
      }
    }

    const repointPairs: Array<[string, string]> = [
      ["runs", "agent_id"],
      ["messages", "sender_agent_id"],
      ["channels", "primary_agent_id"],
      ["channel_sessions", "agent_id"],
      ["agent_mailbox", "from_agent_id"],
      ["agent_mailbox", "to_agent_id"],
      ["approval_requests", "agent_id"],
      ["tool_registry", "author_agent_id"],
      ["tool_drafts", "author_agent_id"],
      ["usage_ledger", "agent_id"],
      ["matter_documents", "author_agent_id"],
      ["matter_document_revisions", "author_agent_id"],
      ["background_tasks", "assignee_agent_id"],
      ["external_channel_links", "agent_id"],
      ["external_actor_aliases", "managed_agent_id"],
    ];
    for (const [table, col] of repointPairs) {
      updateColumnIfExists(db, table, col, retired.id, retired.primaryId);
    }

    db.prepare("DELETE FROM agents WHERE id = ?").run(retired.id);
  }

  // 3. Drop channel_members table completely
  db.exec("DROP TABLE IF EXISTS channel_members;");

  // 4. Rebuild `agents` without multi-partner columns & enforce 1 active partner per org
  if (hasAgents) {
    const oldCols = getColumnSet(db, "agents");
    const hasExecSafety = oldCols.has("execution_safety_mode");
    const hasFallback = oldCols.has("fallback_runtime_provider_ids_json");
    db.exec(`
      CREATE TABLE agents_v32 (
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
        execution_safety_mode TEXT NOT NULL DEFAULT '${DEFAULT_EXECUTION_SAFETY_MODE}'
          CHECK(execution_safety_mode IN ('readonly', 'workspace_write', 'approve_high_risk', 'auto_approve', 'full_auto')),
        max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
        is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        org_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      INSERT INTO agents_v32 (
        id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
        fallback_runtime_provider_ids_json, system_prompt, default_cwd, workspace_policy,
        skill_ids_json, extension_ids_json, mcp_policy_json, memory_mode, execution_safety_mode,
        max_concurrency, is_builtin, archived, org_id, created_at, updated_at
      )
      SELECT
        id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
        ${hasFallback ? "COALESCE(fallback_runtime_provider_ids_json, '[]')" : "'[]'"},
        system_prompt, default_cwd, workspace_policy,
        skill_ids_json, extension_ids_json, mcp_policy_json, memory_mode,
        ${hasExecSafety ? `COALESCE(execution_safety_mode, '${DEFAULT_EXECUTION_SAFETY_MODE}')` : `'${DEFAULT_EXECUTION_SAFETY_MODE}'`},
        max_concurrency, is_builtin, archived, org_id, created_at, updated_at
      FROM agents;

      DROP TABLE agents;
      ALTER TABLE agents_v32 RENAME TO agents;
      CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
      CREATE UNIQUE INDEX IF NOT EXISTS agents_single_per_org_uniq ON agents(org_id) WHERE org_id IS NOT NULL AND archived = 0;
    `);
  }

  // 5. Rebuild `task_projects` (Spaces) with icon, peer linking & optional space engine override, dropping default_agent_id
  if (hasTaskProjects) {
    const oldCols = getColumnSet(db, "task_projects");
    db.exec(`
      CREATE TABLE task_projects_v32 (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        slug TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#2563eb',
        default_cwd TEXT,
        wiki_dir TEXT,
        reference_paths_json TEXT NOT NULL DEFAULT '[]',
        context_urls_json TEXT NOT NULL DEFAULT '[]',
        pinned_doc_ids_json TEXT NOT NULL DEFAULT '[]',
        context_scope_mode TEXT NOT NULL DEFAULT 'self' CHECK(context_scope_mode IN ('self', 'linked')),
        linked_project_ids_json TEXT NOT NULL DEFAULT '[]',
        linked_channel_ids_json TEXT NOT NULL DEFAULT '[]',
        runtime_provider_id TEXT,
        runtime_override_json TEXT,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      INSERT INTO task_projects_v32 (
        id, org_id, slug, name, description, instructions, icon, color, default_cwd, wiki_dir,
        reference_paths_json, context_urls_json, pinned_doc_ids_json,
        context_scope_mode, linked_project_ids_json, linked_channel_ids_json,
        runtime_provider_id, runtime_override_json, archived, sort_order, created_at, updated_at
      )
      SELECT
        id, org_id,
        ${oldCols.has("slug") ? "COALESCE(slug, '')" : "''"},
        name,
        COALESCE(description, ''),
        ${oldCols.has("instructions") ? "COALESCE(instructions, '')" : "''"},
        ${oldCols.has("icon") ? "CASE WHEN icon IS NULL OR icon = 'folder' THEN '' ELSE icon END" : "''"},
        COALESCE(color, '#2563eb'),
        default_cwd,
        ${oldCols.has("wiki_dir") ? "wiki_dir" : "NULL"},
        ${oldCols.has("reference_paths_json") ? "COALESCE(reference_paths_json, '[]')" : "'[]'"},
        ${oldCols.has("context_urls_json") ? "COALESCE(context_urls_json, '[]')" : "'[]'"},
        ${oldCols.has("pinned_doc_ids_json") ? "COALESCE(pinned_doc_ids_json, '[]')" : "'[]'"},
        ${oldCols.has("context_scope_mode") ? "COALESCE(context_scope_mode, 'self')" : "'self'"},
        ${oldCols.has("linked_project_ids_json") ? "COALESCE(linked_project_ids_json, '[]')" : "'[]'"},
        ${oldCols.has("linked_channel_ids_json") ? "COALESCE(linked_channel_ids_json, '[]')" : "'[]'"},
        ${oldCols.has("runtime_provider_id") ? "runtime_provider_id" : "NULL"},
        ${oldCols.has("runtime_override_json") ? "runtime_override_json" : "NULL"},
        archived, sort_order, created_at, updated_at
      FROM task_projects;

      DROP TABLE task_projects;
      ALTER TABLE task_projects_v32 RENAME TO task_projects;
      CREATE INDEX IF NOT EXISTS task_projects_org_idx ON task_projects(org_id, archived, sort_order ASC, created_at ASC);
    `);

    const applyInherited = db.prepare(`
      UPDATE task_projects
      SET runtime_provider_id = COALESCE(runtime_provider_id, ?),
          runtime_override_json = COALESCE(runtime_override_json, ?)
      WHERE id = ?
    `);
    for (const [projectId, rt] of inheritedSpaceRuntime) {
      applyInherited.run(rt.runtimeProviderId, rt.runtimeOverrideJson, projectId);
    }
  }

  // 6. Add symmetric `linked_project_ids_json` to `external_channel_links`
  if (hasTable(db, "external_channel_links")) {
    const linkCols = getColumnSet(db, "external_channel_links");
    if (!linkCols.has("linked_project_ids_json")) {
      db.exec("ALTER TABLE external_channel_links ADD COLUMN linked_project_ids_json TEXT NOT NULL DEFAULT '[]';");
    }
  }

  // 7. Rebuild `task_reviews` replacing `reviewer_agent_id` with cross-engine reviewer metadata
  if (hasReviews) {
    const oldRows = reviewCols.has("reviewer_agent_id")
      ? (db.prepare("SELECT * FROM task_reviews").all() as Array<Record<string, unknown>>)
      : [];
    db.exec(`
      CREATE TABLE task_reviews_v32 (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL CHECK(round >= 1),
        reviewer_runtime_provider_id TEXT,
        reviewer_model TEXT,
        reviewer_label TEXT NOT NULL DEFAULT '',
        review_run_id TEXT REFERENCES runs(id),
        verdict TEXT NOT NULL CHECK(verdict IN ('pending', 'approved', 'changes_requested', 'escalated')),
        summary TEXT NOT NULL DEFAULT '',
        issues_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        acknowledged_action TEXT
      ) STRICT;
    `);
    if (reviewCols.has("reviewer_agent_id")) {
      const insertReview = db.prepare(`
        INSERT INTO task_reviews_v32 (
          id, task_id, round, reviewer_runtime_provider_id, reviewer_model, reviewer_label,
          review_run_id, verdict, summary, issues_json, created_at, decided_at, acknowledged_action
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of oldRows) {
        const meta = typeof r.reviewer_agent_id === "string"
          ? agentReviewMeta.get(r.reviewer_agent_id)
          : undefined;
        insertReview.run(
          String(r.id),
          String(r.task_id),
          Number(r.round),
          meta?.runtimeProviderId ?? null,
          meta?.model ?? null,
          meta?.label ?? "跨引擎复核",
          (r.review_run_id as string | null) ?? null,
          String(r.verdict),
          String(r.summary ?? ""),
          String(r.issues_json ?? "[]"),
          Number(r.created_at),
          (r.decided_at as number | null) ?? null,
          (r.acknowledged_action as string | null) ?? null,
        );
      }
    } else {
      db.exec(`
        INSERT INTO task_reviews_v32 (
          id, task_id, round, reviewer_runtime_provider_id, reviewer_model, reviewer_label,
          review_run_id, verdict, summary, issues_json, created_at, decided_at, acknowledged_action
        )
        SELECT id, task_id, round, reviewer_runtime_provider_id, reviewer_model, reviewer_label,
               review_run_id, verdict, summary, issues_json, created_at, decided_at, acknowledged_action
        FROM task_reviews;
      `);
    }
    db.exec(`
      DROP TABLE task_reviews;
      ALTER TABLE task_reviews_v32 RENAME TO task_reviews;
      CREATE INDEX IF NOT EXISTS task_reviews_task_idx ON task_reviews(task_id, round);
    `);
  }

  // 8. Rebuild `background_tasks` removing multi-partner columns and adding cross-engine review columns
  if (hasTable(db, "background_tasks")) {
    const oldCols = getColumnSet(db, "background_tasks");
    // Precompute reviewer runtime metadata if reviewer_agent_id existed
    const taskReviewerMeta = new Map<string, { runtimeProviderId: string | null; model: string | null }>();
    if (oldCols.has("reviewer_agent_id")) {
      const rows = db.prepare(
        "SELECT id, reviewer_agent_id FROM background_tasks WHERE reviewer_agent_id IS NOT NULL AND trim(reviewer_agent_id) != ''",
      ).all() as Array<{ id: string; reviewer_agent_id: string }>;
      for (const r of rows) {
        const meta = agentReviewMeta.get(r.reviewer_agent_id);
        if (meta) {
          taskReviewerMeta.set(r.id, { runtimeProviderId: meta.runtimeProviderId, model: meta.model });
        }
      }
    }

    const col = (name: string, fallbackSql: string) => (oldCols.has(name) ? name : fallbackSql);
    // Drop cross-table triggers referencing background_tasks before DROP/RENAME, then recreate below
    db.exec(`
      DROP TRIGGER IF EXISTS work_history_agent_mailbox_insert;
      DROP TRIGGER IF EXISTS work_history_agent_mailbox_update;
      DROP TRIGGER IF EXISTS work_history_agent_mailbox_delete;
      DROP TRIGGER IF EXISTS work_history_background_tasks_insert;
      DROP TRIGGER IF EXISTS work_history_background_tasks_update;
      DROP TRIGGER IF EXISTS work_history_background_tasks_delete;
    `);
    db.exec(`
      CREATE TABLE background_tasks_v32 (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments TEXT NOT NULL,
        status TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id),
        source_run_id TEXT REFERENCES runs(id),
        schedule_id TEXT,
        scheduled_at INTEGER,
        error TEXT,
        finished_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        mode TEXT,
        source_message_id TEXT,
        channel_id TEXT,
        assignee_agent_id TEXT,
        reviewer_runtime_provider_id TEXT,
        reviewer_model TEXT,
        parent_task_id TEXT,
        workspace_mode TEXT NOT NULL DEFAULT 'isolated_dir',
        workspace_path TEXT,
        review_round INTEGER NOT NULL DEFAULT 0,
        max_review_rounds INTEGER NOT NULL DEFAULT 3,
        priority INTEGER NOT NULL DEFAULT 0,
        task_kind TEXT NOT NULL DEFAULT 'matter',
        root_task_id TEXT,
        matter_phase TEXT,
        progress_done INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        recovery_attempts INTEGER NOT NULL DEFAULT 0,
        max_recovery_attempts INTEGER NOT NULL DEFAULT 3,
        boss_summary TEXT,
        org_id TEXT,
        project_id TEXT,
        execution_safety_mode TEXT,
        reasoning_effort TEXT,
        disposition TEXT,
        last_delivered_at INTEGER,
        last_viewed_at INTEGER,
        closed_at INTEGER,
        waiting_meta_json TEXT,
        handoff_brief_json TEXT,
        working_ledger_json TEXT,
        runtime_provider_id TEXT,
        title_source TEXT
      ) STRICT;

      INSERT INTO background_tasks_v32 (
        id, request_id, title, text, attachments, status, run_id, source_run_id,
        schedule_id, scheduled_at, error, finished_at, created_at, updated_at,
        mode, source_message_id, channel_id, assignee_agent_id,
        reviewer_runtime_provider_id, reviewer_model,
        parent_task_id, workspace_mode, workspace_path, review_round, max_review_rounds,
        priority, task_kind, root_task_id, matter_phase, progress_done, progress_total,
        recovery_attempts, max_recovery_attempts, boss_summary, org_id, project_id,
        execution_safety_mode, reasoning_effort, disposition, last_delivered_at,
        last_viewed_at, closed_at, waiting_meta_json, handoff_brief_json,
        working_ledger_json, runtime_provider_id, title_source
      )
      SELECT
        id, request_id, title, text, attachments, status, run_id, source_run_id,
        schedule_id, scheduled_at, error, finished_at, created_at, updated_at,
        ${col("mode", "NULL")},
        ${col("source_message_id", "NULL")},
        ${col("channel_id", "NULL")},
        ${oldCols.has("assignee_agent_id") && oldCols.has("owner_agent_id") ? "COALESCE(assignee_agent_id, owner_agent_id)" : col("assignee_agent_id", "NULL")},
        ${col("reviewer_runtime_provider_id", "NULL")},
        ${col("reviewer_model", "NULL")},
        ${col("parent_task_id", "NULL")},
        ${col("workspace_mode", "'isolated_dir'")},
        ${col("workspace_path", "NULL")},
        ${col("review_round", "0")},
        ${col("max_review_rounds", "3")},
        ${col("priority", "0")},
        ${col("task_kind", "'matter'")},
        ${col("root_task_id", "NULL")},
        ${col("matter_phase", "NULL")},
        ${col("progress_done", "0")},
        ${col("progress_total", "0")},
        ${col("recovery_attempts", "0")},
        ${col("max_recovery_attempts", "3")},
        ${col("boss_summary", "NULL")},
        ${col("org_id", "NULL")},
        ${col("project_id", "NULL")},
        ${col("execution_safety_mode", "NULL")},
        ${col("reasoning_effort", "NULL")},
        ${col("disposition", "NULL")},
        ${col("last_delivered_at", "NULL")},
        ${col("last_viewed_at", "NULL")},
        ${col("closed_at", "NULL")},
        ${col("waiting_meta_json", "NULL")},
        ${col("handoff_brief_json", "NULL")},
        ${col("working_ledger_json", "NULL")},
        ${col("runtime_provider_id", "NULL")},
        ${col("title_source", "NULL")}
      FROM background_tasks;

      DROP TABLE background_tasks;
      ALTER TABLE background_tasks_v32 RENAME TO background_tasks;

      CREATE INDEX IF NOT EXISTS background_tasks_queue_idx ON background_tasks(status, updated_at);
      CREATE INDEX IF NOT EXISTS background_tasks_run_idx ON background_tasks(run_id);
      CREATE INDEX IF NOT EXISTS background_tasks_source_idx ON background_tasks(source_run_id);
      CREATE INDEX IF NOT EXISTS background_tasks_updated_idx ON background_tasks(updated_at);
      CREATE INDEX IF NOT EXISTS background_tasks_org_idx ON background_tasks(org_id, task_kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS background_tasks_project_idx ON background_tasks(org_id, project_id, task_kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS background_tasks_channel_idx ON background_tasks(channel_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS background_tasks_assignee_idx ON background_tasks(assignee_agent_id, status);
      CREATE INDEX IF NOT EXISTS background_tasks_parent_idx ON background_tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS background_tasks_root_idx ON background_tasks(root_task_id, task_kind, created_at);
      CREATE INDEX IF NOT EXISTS background_tasks_kind_root_idx ON background_tasks(task_kind, root_task_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS background_tasks_disposition_idx ON background_tasks(org_id, task_kind, disposition, updated_at DESC);
    `);

    const updateTaskReviewer = db.prepare(
      "UPDATE background_tasks SET reviewer_runtime_provider_id = ?, reviewer_model = ? WHERE id = ?",
    );
    for (const [taskId, meta] of taskReviewerMeta) {
      updateTaskReviewer.run(meta.runtimeProviderId, meta.model, taskId);
    }

    // Re-attach work_history triggers dropped when background_tasks was rebuilt
    if (hasTable(db, "work_history_inputs")) {
      db.exec(WORK_HISTORY_TRIGGERS);
    }
  }

  // 9. Drop `target_agent_id` from automation tables and `agent_id` from `quick_actions`
  for (const [table, dropCol] of [
    ["task_schedules", "target_agent_id"],
    ["folder_watchers", "target_agent_id"],
    ["github_watchers", "target_agent_id"],
    ["quick_actions", "agent_id"],
  ] as const) {
    if (hasTable(db, table) && getColumnSet(db, table).has(dropCol)) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${dropCol};`);
    }
  }

  // 10. Clean stale multi-partner quick_action_routing keys in agent_workspace_settings
  if (hasTable(db, "agent_workspace_settings")) {
    db.exec("DELETE FROM agent_workspace_settings WHERE key LIKE 'quick_action_routing%';");
  }

  // 11. Sweep any remaining orphaned or null partner references onto each org's surviving primary partner
  repairDanglingPartnerRefs(db, now);
}
