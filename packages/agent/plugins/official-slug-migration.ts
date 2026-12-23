import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * Canonical slug unification map for official Keyline plugins (`keyline-<name>`).
 *
 * - Trusted providers keep their unprefixed `platform_endpoints.platform` values
 *   (`feishu`, `github`, `wechat`, `wecom`, `dingtalk`, `webhook`); only their
 *   `.kplugin` package slug changes from `keyline-provider-<id>` to `keyline-<id>`.
 * - External connectors change both their `.kplugin` slug and their
 *   `ext:<slug>` platform key, while preserving existing `platform_endpoints.id`,
 *   Keychain `credential_key`, and `external_channel_links.channel_id`.
 */
export const OFFICIAL_PROVIDER_SLUG_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  "keyline-provider-feishu": "keyline-feishu",
  "keyline-provider-github": "keyline-github",
  "keyline-provider-wechat": "keyline-wechat",
  "keyline-provider-wecom": "keyline-wecom",
  "keyline-provider-dingtalk": "keyline-dingtalk",
  "keyline-provider-webhook": "keyline-webhook",
});

export const OFFICIAL_CONNECTOR_SLUG_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  "keyline-connector-slack": "keyline-slack",
  "keyline-connector-telegram": "keyline-telegram",
  "keyline-connector-email": "keyline-email",
  "keyline-connector-caldav": "keyline-caldav",
  "keyline-connector-notion": "keyline-notion",
  "keyline-connector-linear": "keyline-linear",
  "keyline-connector-reddit": "keyline-reddit",
  "agent-wechat": "keyline-agent-wechat",
});

export const OFFICIAL_PLUGIN_SLUG_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  ...OFFICIAL_PROVIDER_SLUG_RENAMES,
  ...OFFICIAL_CONNECTOR_SLUG_RENAMES,
});

const REVERSE_PROVIDER_RENAMES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(OFFICIAL_PROVIDER_SLUG_RENAMES).map(([oldSlug, newSlug]) => [newSlug, oldSlug])),
);

export function migrateOfficialConnectorSlug(slug: string): string {
  return OFFICIAL_CONNECTOR_SLUG_RENAMES[slug] ?? slug;
}

export function migrateOfficialPluginSlug(slug: string): string {
  return OFFICIAL_PLUGIN_SLUG_RENAMES[slug] ?? slug;
}

export function legacyProviderSlugFor(slug: string): string | undefined {
  return REVERSE_PROVIDER_RENAMES[slug];
}

export function migrateOfficialExternalPlatform(platform: string): string {
  if (!platform.startsWith("ext:")) return platform;
  const rest = platform.slice(4);
  const colonIdx = rest.indexOf(":");
  const slug = colonIdx >= 0 ? rest.slice(0, colonIdx) : rest;
  const mapped = OFFICIAL_CONNECTOR_SLUG_RENAMES[slug];
  if (!mapped) return platform;
  return colonIdx >= 0 ? `ext:${mapped}${rest.slice(colonIdx)}` : `ext:${mapped}`;
}

export function migrateOfficialBackendId(backendId: string): string {
  if (!backendId.startsWith("ext:")) return backendId;
  const rest = backendId.slice(4);
  const colonIdx = rest.indexOf(":");
  if (colonIdx < 0) return backendId;
  const slug = rest.slice(0, colonIdx);
  const mapped = OFFICIAL_CONNECTOR_SLUG_RENAMES[slug];
  return mapped ? `ext:${mapped}${rest.slice(colonIdx)}` : backendId;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pluginFlowId(value: object): string {
  return "flow:plugin:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function migrateSimplePlatformColumn(db: DatabaseSync, table: string): void {
  if (!tableExists(db, table)) return;
  const rows = db.prepare(`SELECT DISTINCT platform FROM "${table}" WHERE platform LIKE 'ext:%'`).all() as Array<{ platform: string }>;
  const update = db.prepare(`UPDATE "${table}" SET platform = ? WHERE platform = ?`);
  for (const row of rows) {
    const next = migrateOfficialExternalPlatform(row.platform);
    if (next !== row.platform) {
      update.run(next, row.platform);
    }
  }
}

function migrateJsonField(raw: string, transform: (parsed: unknown) => boolean): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!transform(parsed)) return null;
  return JSON.stringify(parsed);
}

/**
 * Runs inside SQLite migration v24 (`0024_unify_official_plugin_slugs`).
 * Rewrites persisted external connector platforms and plugin slugs to the
 * unified `keyline-<name>` naming scheme while keeping endpoint IDs,
 * Keychain credential keys, and channel IDs completely intact.
 */
export function migrateOfficialSlugsInSqlite(db: DatabaseSync): void {
  migrateSimplePlatformColumn(db, "platform_endpoints");
  migrateSimplePlatformColumn(db, "external_channel_links");
  migrateSimplePlatformColumn(db, "external_actor_aliases");
  migrateSimplePlatformColumn(db, "group_relay_chains");

  // 1. messages.external_origin_json
  if (tableExists(db, "messages")) {
    const rows = db.prepare(
      "SELECT id, external_origin_json FROM messages WHERE external_origin_json IS NOT NULL AND external_origin_json LIKE '%\"ext:%'",
    ).all() as Array<{ id: string; external_origin_json: string }>;
    const updateMsg = db.prepare("UPDATE messages SET external_origin_json = ? WHERE id = ?");
    for (const row of rows) {
      const next = migrateJsonField(row.external_origin_json, (parsed) => {
        if (!isPlainRecord(parsed) || typeof parsed.platform !== "string") return false;
        const mapped = migrateOfficialExternalPlatform(parsed.platform);
        if (mapped === parsed.platform) return false;
        parsed.platform = mapped;
        return true;
      });
      if (next) updateMsg.run(next, row.id);
    }
  }

  // 2. signal_flow_rules (source_json.platform, target_json.plugin.slug, and deterministic flow:plugin:<sha256> id)
  if (tableExists(db, "signal_flow_rules")) {
    const rules = db.prepare("SELECT id, source_json, target_json FROM signal_flow_rules").all() as Array<{
      id: string;
      source_json: string;
      target_json: string;
    }>;
    const updateRuleJson = db.prepare("UPDATE signal_flow_rules SET source_json = ?, target_json = ? WHERE id = ?");
    const updateRuleId = db.prepare("UPDATE signal_flow_rules SET id = ?, source_json = ?, target_json = ? WHERE id = ?");
    const hasFlowId = db.prepare("SELECT 1 AS ok FROM signal_flow_rules WHERE id = ?");
    const flowRefTables = [
      "connector_delivered_flows",
      "signal_flow_runs",
      "signal_flow_pending_batches",
      "signal_entity_states",
      "staged_actions",
    ].filter((name) => tableExists(db, name));

    for (const row of rules) {
      let source: unknown;
      let target: unknown;
      try {
        source = JSON.parse(row.source_json);
        target = JSON.parse(row.target_json);
      } catch {
        continue;
      }
      let changed = false;
      let nextId = row.id;

      if (isPlainRecord(source) && typeof source.platform === "string") {
        const mapped = migrateOfficialExternalPlatform(source.platform);
        if (mapped !== source.platform) {
          source.platform = mapped;
          changed = true;
        }
      }

      if (
        isPlainRecord(target)
        && target.kind === "execute_action"
        && target.actionType === "plugin_action"
        && isPlainRecord(target.plugin)
        && typeof target.plugin.slug === "string"
      ) {
        const oldSlug = target.plugin.slug;
        const newSlug = migrateOfficialConnectorSlug(oldSlug);
        if (newSlug !== oldSlug) {
          const { endpointId, actionId, agentId, channelId, sourceId } = target.plugin;
          if (
            typeof endpointId === "string"
            && typeof actionId === "string"
            && typeof agentId === "string"
            && typeof channelId === "string"
          ) {
            const oldBase = { slug: oldSlug, endpointId, actionId, agentId, channelId };
            const newBase = { slug: newSlug, endpointId, actionId, agentId, channelId };
            if (row.id === pluginFlowId(oldBase)) {
              nextId = pluginFlowId(newBase);
            } else if (typeof sourceId === "string" && row.id === pluginFlowId({ ...oldBase, sourceId })) {
              nextId = pluginFlowId({ ...newBase, sourceId });
            }
          }
          target.plugin.slug = newSlug;
          changed = true;
        }
      }

      if (!changed) continue;
      const nextSource = JSON.stringify(source);
      const nextTarget = JSON.stringify(target);
      if (nextId !== row.id && !hasFlowId.get(nextId)) {
        updateRuleId.run(nextId, nextSource, nextTarget, row.id);
        for (const refTable of flowRefTables) {
          db.prepare(`UPDATE "${refTable}" SET flow_id = ? WHERE flow_id = ?`).run(nextId, row.id);
        }
      } else {
        updateRuleJson.run(nextSource, nextTarget, row.id);
      }
    }
  }

  // 3. staged_actions.params_json
  if (tableExists(db, "staged_actions")) {
    const rows = db.prepare("SELECT id, params_json FROM staged_actions").all() as Array<{ id: string; params_json: string }>;
    const updateStaged = db.prepare("UPDATE staged_actions SET params_json = ? WHERE id = ?");
    for (const row of rows) {
      const next = migrateJsonField(row.params_json, (parsed) => {
        if (!isPlainRecord(parsed)) return false;
        let touched = false;
        if (typeof parsed.platform === "string") {
          const mapped = migrateOfficialExternalPlatform(parsed.platform);
          if (mapped !== parsed.platform) { parsed.platform = mapped; touched = true; }
        }
        if (typeof parsed.pluginSlug === "string") {
          const mapped = migrateOfficialConnectorSlug(parsed.pluginSlug);
          if (mapped !== parsed.pluginSlug) { parsed.pluginSlug = mapped; touched = true; }
        }
        if (typeof parsed.slug === "string") {
          const mapped = migrateOfficialConnectorSlug(parsed.slug);
          if (mapped !== parsed.slug) { parsed.slug = mapped; touched = true; }
        }
        return touched;
      });
      if (next) updateStaged.run(next, row.id);
    }
  }

  // 4. pending approval_requests.detail_json
  if (tableExists(db, "approval_requests")) {
    const rows = db.prepare(
      "SELECT id, action_kind, detail_json FROM approval_requests WHERE status = 'pending'",
    ).all() as Array<{ id: string; action_kind: string; detail_json: string }>;
    const updateApproval = db.prepare("UPDATE approval_requests SET detail_json = ? WHERE id = ?");
    for (const row of rows) {
      const next = migrateJsonField(row.detail_json, (parsed) => {
        if (!isPlainRecord(parsed)) return false;
        let touched = false;
        if (typeof parsed.platform === "string") {
          const mapped = migrateOfficialExternalPlatform(parsed.platform);
          if (mapped !== parsed.platform) { parsed.platform = mapped; touched = true; }
        }
        if (typeof parsed.pluginSlug === "string") {
          const mapped = migrateOfficialConnectorSlug(parsed.pluginSlug);
          if (mapped !== parsed.pluginSlug) { parsed.pluginSlug = mapped; touched = true; }
        }
        if (row.action_kind === "capability_grant" && typeof parsed.slug === "string") {
          const mapped = migrateOfficialConnectorSlug(parsed.slug);
          if (mapped !== parsed.slug) { parsed.slug = mapped; touched = true; }
        }
        return touched;
      });
      if (next) updateApproval.run(next, row.id);
    }
  }

  // 5. agent_workspace_settings: template_remix_ledger_v1 and imported_plugin_preferences
  if (tableExists(db, "agent_workspace_settings")) {
    const ledgerRow = db.prepare(
      "SELECT value_json FROM agent_workspace_settings WHERE key = 'template_remix_ledger_v1'",
    ).get() as { value_json?: string } | undefined;
    if (ledgerRow?.value_json) {
      const next = migrateJsonField(ledgerRow.value_json, (parsed) => {
        if (!isPlainRecord(parsed) || !Array.isArray(parsed.records)) return false;
        let touched = false;
        for (const rec of parsed.records) {
          if (!isPlainRecord(rec)) continue;
          if (rec.templateKind === "plugin" && typeof rec.templateSlug === "string") {
            const mapped = migrateOfficialConnectorSlug(rec.templateSlug);
            if (mapped !== rec.templateSlug) {
              rec.templateSlug = mapped;
              touched = true;
            }
          }
          for (const field of ["entityIds", "previousEntityIds"] as const) {
            const ids = rec[field];
            if (isPlainRecord(ids) && Array.isArray(ids.plugins)) {
              const mappedList = [...new Set(ids.plugins.map((s) => typeof s === "string" ? migrateOfficialConnectorSlug(s) : s))];
              if (JSON.stringify(mappedList) !== JSON.stringify(ids.plugins)) {
                ids.plugins = mappedList;
                touched = true;
              }
            }
          }
          if (isPlainRecord(rec.pluginInstallIds)) {
            const nextMap: Record<string, unknown> = {};
            let mapChanged = false;
            for (const [k, v] of Object.entries(rec.pluginInstallIds)) {
              const mapped = migrateOfficialConnectorSlug(k);
              if (mapped !== k) mapChanged = true;
              if (!Object.hasOwn(nextMap, mapped)) nextMap[mapped] = v;
            }
            if (mapChanged) {
              rec.pluginInstallIds = nextMap;
              touched = true;
            }
          }
        }
        return touched;
      });
      if (next) {
        db.prepare("UPDATE agent_workspace_settings SET value_json = ? WHERE key = 'template_remix_ledger_v1'").run(next);
      }
    }

    const prefRow = db.prepare(
      "SELECT value_json FROM agent_workspace_settings WHERE key = 'imported_plugin_preferences'",
    ).get() as { value_json?: string } | undefined;
    if (prefRow?.value_json) {
      const next = migrateJsonField(prefRow.value_json, (parsed) => {
        if (!isPlainRecord(parsed)) return false;
        let touched = false;
        for (const bucket of ["disabled", "access", "managed"] as const) {
          const rows = parsed[bucket];
          if (!Array.isArray(rows)) continue;
          for (const item of rows) {
            if (!isPlainRecord(item) || typeof item.slug !== "string") continue;
            const mapped = migrateOfficialConnectorSlug(item.slug);
            if (mapped !== item.slug) {
              item.slug = mapped;
              touched = true;
            }
          }
        }
        return touched;
      });
      if (next) {
        db.prepare("UPDATE agent_workspace_settings SET value_json = ? WHERE key = 'imported_plugin_preferences'").run(next);
      }
    }
  }
}
