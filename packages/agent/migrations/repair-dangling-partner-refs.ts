import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_AGENT_ID } from "../protocol.ts";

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

/**
 * Migration v33 (`0033_repair_dangling_partner_refs`, mode: `fk_off_rebuild`):
 *
 * Repairs any historical rows whose partner ID (`assignee_agent_id`, `primary_agent_id`,
 * `agent_id`, `sender_agent_id`, `from_agent_id`, `to_agent_id`, `author_agent_id`,
 * `managed_agent_id`) points to a retired, archived, cross-org, or deleted partner
 * (including `agent:general` removed during v32 single-partner convergence or legacy
 * placeholders such as `system:partner-creation`).
 *
 * Idempotent: safe to run both at the end of v32 and as standalone v33 on DBs that
 * already upgraded to v32.
 */
export function repairDanglingPartnerRefs(db: DatabaseSync, now: number): void {
  if (!hasTable(db, "agents")) return;

  const agentRows = db.prepare(`
    SELECT id, org_id, archived, created_at
    FROM agents
    ORDER BY archived ASC,
             CASE WHEN id = ? THEN 0 ELSE 1 END ASC,
             created_at ASC, id ASC
  `).all(DEFAULT_AGENT_ID) as Array<{
    id: string;
    org_id: string | null;
    archived: number;
    created_at: number;
  }>;

  if (agentRows.length === 0) return;

  const activeAgentIds = new Set<string>();
  const primaryByOrg = new Map<string, string>();
  let firstActiveAgentId: string | undefined;

  for (const row of agentRows) {
    if (row.archived === 0) {
      activeAgentIds.add(row.id);
      if (!firstActiveAgentId) firstActiveAgentId = row.id;
      const orgKey = row.org_id ?? "";
      if (!primaryByOrg.has(orgKey)) {
        primaryByOrg.set(orgKey, row.id);
      }
    }
  }

  let activeOrgId: string | null = null;
  if (hasTable(db, "agent_workspace_settings")) {
    const settingRow = db.prepare(
      "SELECT value_json FROM agent_workspace_settings WHERE key = 'active_org_id'",
    ).get() as { value_json: string } | undefined;
    const parsed = settingRow ? parseJsonSafe<unknown>(settingRow.value_json, null) : null;
    if (typeof parsed === "string" && parsed.trim()) {
      activeOrgId = parsed.trim();
    }
  }

  const globalFallbackId =
    (activeOrgId ? primaryByOrg.get(activeOrgId) : undefined)
    ?? primaryByOrg.get("")
    ?? firstActiveAgentId
    ?? agentRows[0]!.id;

  const channelOrgById = new Map<string, string | null>();
  if (hasTable(db, "channels")) {
    const chCols = getColumnSet(db, "channels");
    if (chCols.has("org_id")) {
      const chRows = db.prepare("SELECT id, org_id FROM channels").all() as Array<{
        id: string;
        org_id: string | null;
      }>;
      for (const ch of chRows) {
        channelOrgById.set(ch.id, ch.org_id);
      }
    }
  }

  /**
   * Resolve canonical surviving partner for a row belonging to `orgId`.
   * - If `orgId` has its own active primary partner, ALWAYS use it.
   * - If `orgId` has NO partner (e.g. empty org before onboarding), return `undefined`
   *   when `allowGlobalFallback` is false, or `globalFallbackId` when FK requires a valid ID.
   */
  const resolveTargetForOrg = (orgId: string | null | undefined, allowGlobalFallback: boolean): string | undefined => {
    const cleanOrg = typeof orgId === "string" && orgId.trim() ? orgId.trim() : null;
    if (cleanOrg) {
      const orgPrimary = primaryByOrg.get(cleanOrg);
      if (orgPrimary) return orgPrimary;
      return allowGlobalFallback ? globalFallbackId : undefined;
    }
    return globalFallbackId;
  };

  // 1. Repair `channels.primary_agent_id`
  if (hasTable(db, "channels")) {
    const cols = getColumnSet(db, "channels");
    if (cols.has("primary_agent_id")) {
      const rows = db.prepare(
        `SELECT id, ${cols.has("org_id") ? "org_id" : "NULL AS org_id"}, primary_agent_id FROM channels`,
      ).all() as Array<{ id: string; org_id: string | null; primary_agent_id: string | null }>;
      const updateStmt = db.prepare("UPDATE channels SET primary_agent_id = ?, updated_at = ? WHERE id = ?");
      for (const row of rows) {
        const current = row.primary_agent_id;
        const orgPrimary = row.org_id ? primaryByOrg.get(row.org_id) : undefined;
        const needsRepair =
          !current
          || !activeAgentIds.has(current)
          || (Boolean(orgPrimary) && current !== orgPrimary);
        if (!needsRepair) continue;
        const target = resolveTargetForOrg(row.org_id, true);
        if (target && target !== current) {
          updateStmt.run(target, now, row.id);
        }
      }
    }
  }

  // 2. Repair `background_tasks.assignee_agent_id`
  if (hasTable(db, "background_tasks")) {
    const cols = getColumnSet(db, "background_tasks");
    if (cols.has("assignee_agent_id")) {
      const rows = db.prepare(`
        SELECT id,
               ${cols.has("request_id") ? "request_id" : "'' AS request_id"},
               ${cols.has("org_id") ? "org_id" : "NULL AS org_id"},
               ${cols.has("channel_id") ? "channel_id" : "NULL AS channel_id"},
               assignee_agent_id
        FROM background_tasks
      `).all() as Array<{
        id: string;
        request_id: string;
        org_id: string | null;
        channel_id: string | null;
        assignee_agent_id: string | null;
      }>;
      const updateStmt = db.prepare("UPDATE background_tasks SET assignee_agent_id = ? WHERE id = ?");
      for (const row of rows) {
        const effectiveOrgId = row.org_id ?? (row.channel_id ? (channelOrgById.get(row.channel_id) ?? null) : null);
        const orgPrimary = effectiveOrgId ? primaryByOrg.get(effectiveOrgId) : undefined;
        const current = row.assignee_agent_id;
        const isSavedWork = typeof row.request_id === "string" && row.request_id.startsWith("saved-work:");

        if (!current) {
          // Preserve intentionally unassigned saved-work records in empty orgs
          if (isSavedWork && effectiveOrgId && !orgPrimary) continue;
          const target = resolveTargetForOrg(effectiveOrgId, !effectiveOrgId);
          if (target) updateStmt.run(target, row.id);
          continue;
        }

        const isDangling = !activeAgentIds.has(current);
        const isWrongOrgPartner = Boolean(orgPrimary) && current !== orgPrimary;
        if (!isDangling && !isWrongOrgPartner) continue;

        const target = resolveTargetForOrg(effectiveOrgId, !effectiveOrgId);
        if (target && target !== current) {
          updateStmt.run(target, row.id);
        } else if (isDangling && !target) {
          updateStmt.run(null, row.id);
        }
      }
    }
  }

  // 3. Helper for channel-scoped / org-scoped tables with nullable or non-null agent references
  const repairTableColumn = (params: {
    table: string;
    col: string;
    idCol?: string;
    hasOrgId?: boolean;
    hasChannelId?: boolean;
    nullable: boolean;
    repairNull?: boolean;
  }) => {
    if (!hasTable(db, params.table)) return;
    const cols = getColumnSet(db, params.table);
    if (!cols.has(params.col)) return;
    const idCol = params.idCol ?? "id";
    if (!cols.has(idCol)) return;
    const orgExpr = params.hasOrgId && cols.has("org_id") ? "org_id" : "NULL AS org_id";
    const chExpr = params.hasChannelId && cols.has("channel_id") ? "channel_id" : "NULL AS channel_id";
    const whereClause = params.repairNull ? "" : `WHERE ${params.col} IS NOT NULL`;
    const rows = db.prepare(
      `SELECT ${idCol} AS row_id, ${orgExpr}, ${chExpr}, ${params.col} AS agent_ref FROM ${params.table} ${whereClause}`,
    ).all() as Array<{
      row_id: string | number;
      org_id: string | null;
      channel_id: string | null;
      agent_ref: string | null;
    }>;
    const updateStmt = db.prepare(`UPDATE ${params.table} SET ${params.col} = ? WHERE ${idCol} = ?`);
    for (const row of rows) {
      const current = row.agent_ref;
      if (current && activeAgentIds.has(current)) continue;
      if (!current && !params.repairNull) continue;
      const effectiveOrgId = row.org_id ?? (row.channel_id ? (channelOrgById.get(row.channel_id) ?? null) : null);
      const target = resolveTargetForOrg(effectiveOrgId, !params.nullable || Boolean(current));
      if (target) {
        updateStmt.run(target, row.row_id);
      } else if (params.nullable && current !== null) {
        updateStmt.run(null, row.row_id);
      }
    }
  };

  repairTableColumn({ table: "runs", col: "agent_id", hasChannelId: true, nullable: false, repairNull: true });
  repairTableColumn({ table: "messages", col: "sender_agent_id", hasChannelId: true, nullable: true });
  repairTableColumn({ table: "channel_sessions", col: "agent_id", hasChannelId: true, nullable: false, repairNull: true });
  repairTableColumn({ table: "agent_mailbox", col: "from_agent_id", hasChannelId: true, nullable: true });
  repairTableColumn({ table: "agent_mailbox", col: "to_agent_id", hasChannelId: true, nullable: true });
  repairTableColumn({ table: "approval_requests", col: "agent_id", hasChannelId: true, nullable: false, repairNull: true });
  repairTableColumn({ table: "tool_registry", col: "author_agent_id", hasOrgId: true, nullable: true });
  repairTableColumn({ table: "tool_drafts", col: "author_agent_id", hasOrgId: true, nullable: true });
  repairTableColumn({ table: "usage_ledger", col: "agent_id", hasChannelId: true, nullable: true });
  repairTableColumn({ table: "matter_documents", col: "author_agent_id", hasOrgId: true, hasChannelId: true, nullable: true });
  repairTableColumn({ table: "matter_document_revisions", col: "author_agent_id", nullable: true });
  repairTableColumn({ table: "external_channel_links", col: "agent_id", hasChannelId: true, nullable: false, repairNull: true });
  repairTableColumn({ table: "external_actor_aliases", col: "managed_agent_id", nullable: true });

  // 4. Repair `partner_bindings` respecting UNIQUE(agent_id, endpoint_id)
  if (hasTable(db, "partner_bindings")) {
    const cols = getColumnSet(db, "partner_bindings");
    if (cols.has("agent_id") && cols.has("endpoint_id")) {
      const rows = db.prepare(
        "SELECT id, agent_id, endpoint_id, enabled, modes_json, scope_json FROM partner_bindings",
      ).all() as Array<{
        id: string;
        agent_id: string;
        endpoint_id: string;
        enabled: number;
        modes_json: string;
        scope_json: string;
      }>;
      const updateAutomationBindingRef = (fromId: string, toId: string) => {
        for (const table of ["task_schedules", "folder_watchers", "github_watchers"] as const) {
          if (hasTable(db, table) && getColumnSet(db, table).has("notify_connector_binding_id")) {
            db.prepare(`UPDATE ${table} SET notify_connector_binding_id = ? WHERE notify_connector_binding_id = ?`)
              .run(toId, fromId);
          }
        }
      };
      for (const b of rows) {
        if (activeAgentIds.has(b.agent_id)) continue;
        const targetId = globalFallbackId;
        const existingPrimary = db.prepare(
          "SELECT id, enabled, modes_json, scope_json FROM partner_bindings WHERE agent_id = ? AND endpoint_id = ?",
        ).get(targetId, b.endpoint_id) as {
          id: string;
          enabled: number;
          modes_json: string;
          scope_json: string;
        } | undefined;
        if (existingPrimary) {
          const mergedModes = mergeStringArrays([
            parseJsonSafe<string[]>(existingPrimary.modes_json, []),
            parseJsonSafe<string[]>(b.modes_json, []),
          ]);
          const primaryScope = parseJsonSafe<Record<string, unknown>>(existingPrimary.scope_json, {});
          const danglingScope = parseJsonSafe<Record<string, unknown>>(b.scope_json, {});
          const mergedScope = {
            ...danglingScope,
            ...primaryScope,
            allowChatIds: mergeStringArrays([
              Array.isArray(primaryScope.allowChatIds) ? (primaryScope.allowChatIds as string[]) : [],
              Array.isArray(danglingScope.allowChatIds) ? (danglingScope.allowChatIds as string[]) : [],
            ]),
          };
          if (mergedScope.allowChatIds.length === 0) {
            delete (mergedScope as Record<string, unknown>).allowChatIds;
          }
          db.prepare("UPDATE partner_bindings SET enabled = ?, modes_json = ?, scope_json = ?, updated_at = ? WHERE id = ?")
            .run(
              existingPrimary.enabled || b.enabled ? 1 : 0,
              JSON.stringify(mergedModes.length > 0 ? mergedModes : ["interactive"]),
              JSON.stringify(mergedScope),
              now,
              existingPrimary.id,
            );
          updateAutomationBindingRef(b.id, existingPrimary.id);
          db.prepare("DELETE FROM partner_bindings WHERE id = ?").run(b.id);
        } else {
          db.prepare("UPDATE partner_bindings SET agent_id = ?, updated_at = ? WHERE id = ?")
            .run(targetId, now, b.id);
        }
      }
    }
  }
}
