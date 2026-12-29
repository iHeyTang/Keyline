import type { DatabaseSync } from "node:sqlite";

export const CURRENT_SYNC_SCHEMA_VERSION = 3;
export const CURRENT_SYNC_MAX_READER_VERSION = 3;

export class SyncSchemaTooNewError extends Error {
  readonly code = "SYNC_SCHEMA_TOO_NEW" as const;
  readonly peerDeviceId: string;
  readonly peerDeviceName: string;
  readonly remoteSchemaVersion: number;
  readonly minReaderVersion: number;
  readonly remoteAppVersion?: string;

  constructor(params: {
    peerDeviceId: string;
    peerDeviceName: string;
    remoteSchemaVersion: number;
    minReaderVersion: number;
    remoteAppVersion?: string;
  }) {
    const appLabel = params.remoteAppVersion ? `（Keyline ${params.remoteAppVersion}）` : "";
    super(
      `检测到其他设备「${params.peerDeviceName}」${appLabel}使用了更新的同步格式（v${params.remoteSchemaVersion}，最低需支持 v${params.minReaderVersion}，本机最高支持 v${CURRENT_SYNC_MAX_READER_VERSION}）。为防止覆盖或丢失数据已暂停本次同步，请先升级本机 Keyline。`,
    );
    this.name = "SyncSchemaTooNewError";
    this.peerDeviceId = params.peerDeviceId;
    this.peerDeviceName = params.peerDeviceName;
    this.remoteSchemaVersion = params.remoteSchemaVersion;
    this.minReaderVersion = params.minReaderVersion;
    this.remoteAppVersion = params.remoteAppVersion;
  }
}

export type RemoteSyncCompatDecision =
  | { action: "compatible" }
  | { action: "skip_legacy" }
  | { action: "block_upgrade_required"; error: SyncSchemaTooNewError };

/**
 * Checks whether a remote peer's sync manifest (or thread shard) can be safely processed
 * by this Keyline build.
 * - Accepts `schemaVersion >= 3` as long as `minReaderVersion <= CURRENT_SYNC_MAX_READER_VERSION`
 *   (enabling forward-compatible additive sync updates).
 * - Blocks with `SyncSchemaTooNewError` when `minReaderVersion > CURRENT_SYNC_MAX_READER_VERSION`
 *   so an older client NEVER silently skips or overwrites newer synced state.
 */
export function checkRemoteSyncCompat(params: {
  schemaVersion: unknown;
  minReaderVersion?: unknown;
  deviceId?: string;
  deviceName?: string;
  appVersion?: string;
}): RemoteSyncCompatDecision {
  const schemaVer = typeof params.schemaVersion === "number" ? params.schemaVersion : Number(params.schemaVersion);
  if (!Number.isFinite(schemaVer) || schemaVer < 3) {
    return { action: "skip_legacy" };
  }
  const minReader = typeof params.minReaderVersion === "number" && Number.isFinite(params.minReaderVersion)
    ? params.minReaderVersion
    : schemaVer;

  if (minReader > CURRENT_SYNC_MAX_READER_VERSION) {
    return {
      action: "block_upgrade_required",
      error: new SyncSchemaTooNewError({
        peerDeviceId: params.deviceId || "unknown",
        peerDeviceName: params.deviceName || params.deviceId || "其他设备",
        remoteSchemaVersion: schemaVer,
        minReaderVersion: minReader,
        ...(params.appVersion ? { remoteAppVersion: params.appVersion } : {}),
      }),
    };
  }
  return { action: "compatible" };
}

type SyncUnknownEntityType =
  | "__workspace_root__"
  | "organization"
  | "project"
  | "agent"
  | "memory"
  | "skill"
  | "mcp_server"
  | "playbook"
  | "schedule"
  | "folder_watcher"
  | "github_watcher"
  | "connector_endpoint"
  | "micro_tool";

const KNOWN_WORKSPACE_ROOT_KEYS = new Set([
  "organizations",
  "projects",
  "agents",
  "memories",
  "skills",
  "mcpServers",
  "playbooks",
  "schedules",
  "watchers",
  "githubWatchers",
  "connectors",
  "microTools",
  "pluginPreferences",
  "browserLibrary",
]);

const KNOWN_ENTITY_KEYS: Record<Exclude<SyncUnknownEntityType, "__workspace_root__">, ReadonlySet<string>> = {
  organization: new Set(["id", "name", "slug", "workspaceDir", "mission", "icon", "color"]),
  project: new Set([
    "id", "orgId", "spaceKey", "name", "slug", "description", "color", "defaultAgentId", "defaultCwd",
    "wikiDir", "instructions", "referencePaths", "contextUrls", "skillIds",
  ]),
  agent: new Set([
    "id", "orgId", "name", "slug", "roleTitle", "description", "systemPrompt",
    "runtimeProviderId", "fallbackRuntimeProviderIds", "runtimeModel",
    "runtimeReasoningEffort", "defaultCwd",
    "workspacePolicy", "executionSafetyMode", "memoryMode", "mcpPolicy", "avatar",
    "contextRules", "skillIds", "extensionIds", "monthlyBudgetUsd", "isSecretary",
  ]),
  memory: new Set(["scope", "key", "value", "kind", "source", "recordedAt"]),
  skill: new Set(["id", "name", "description", "instructions", "enabled", "hasPackageFiles", "upstream"]),
  mcp_server: new Set(["id", "name", "transport", "command", "args", "url", "envKeys", "requireApprovalOnWrite", "enabled"]),
  playbook: new Set([
    "id", "title", "description", "kind", "slashSlug", "defaultMode", "agentId",
    "promptTemplate", "autoSend", "showInLauncher", "showInContext", "acceptsInput",
    "pinned", "projectId",
  ]),
  schedule: new Set([
    "id", "orgId", "projectId", "title", "text", "startsAt", "timeZone", "cadence",
    "targetAgentId", "playbookId", "toolId", "toolInputJson", "toolGateMode",
    "onlyNotifyOnChange", "enabled", "setupRequired", "variableValues", "useSavedPrompt",
  ]),
  folder_watcher: new Set([
    "id", "orgId", "projectId", "title", "folderPath", "extensions", "recursive",
    "globPattern", "promptTemplate", "playbookId", "toolId", "toolGateMode",
    "targetAgentId", "enabled",
  ]),
  github_watcher: new Set([
    "id", "orgId", "projectId", "title", "endpointId", "repo", "events", "labelFilter",
    "ignoreSelf", "pollIntervalSec", "replyMode", "promptTemplate", "targetAgentId", "enabled",
  ]),
  connector_endpoint: new Set(["id", "platform", "identityKind", "label", "enabled", "externalAppId", "config"]),
  micro_tool: new Set([
    "id", "slug", "title", "description", "version", "sourceKind", "scopeMode",
    "projectId", "permissions", "inputSchema", "showInLauncher", "enabled", "hasPackageFiles",
  ]),
};

function hasUnknownFieldsTable(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_entity_unknown_fields'").get(),
  );
}

function normalizeLogicalKey(raw: string): string {
  return raw.trim().toLowerCase().slice(0, 240);
}

function logicalKeyForRawEntity(entityType: Exclude<SyncUnknownEntityType, "__workspace_root__">, obj: Record<string, unknown>): string | null {
  const str = (k: string) => (typeof obj[k] === "string" ? (obj[k] as string).trim() : "");
  switch (entityType) {
    case "organization":
      return normalizeLogicalKey(str("slug") || str("name") || str("id")) || null;
    case "project":
      return normalizeLogicalKey(str("spaceKey") || str("slug") || str("name") || str("id")) || null;
    case "agent":
      return normalizeLogicalKey(str("slug") || str("name") || str("id")) || null;
    case "memory": {
      const scope = str("scope");
      const key = str("key");
      return scope && key ? normalizeLogicalKey(`${scope}::${key}`) : null;
    }
    case "skill":
      return normalizeLogicalKey(str("id") || str("name")) || null;
    case "mcp_server":
      return normalizeLogicalKey(str("name") || str("id")) || null;
    case "playbook":
      return normalizeLogicalKey(str("slashSlug") || str("title") || str("id")) || null;
    case "schedule":
      return normalizeLogicalKey(str("title") || str("id")) || null;
    case "folder_watcher":
      return normalizeLogicalKey(str("title") || str("folderPath") || str("id")) || null;
    case "github_watcher":
      return normalizeLogicalKey(`${str("repo")}::${str("title")}` || str("id")) || null;
    case "connector_endpoint":
      return normalizeLogicalKey(`${str("platform")}::${str("label")}` || str("id")) || null;
    case "micro_tool":
      return normalizeLogicalKey(str("slug") || str("title") || str("id")) || null;
  }
}

function extractUnknownEntries(obj: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> | null {
  let extra: Record<string, unknown> | null = null;
  for (const [k, v] of Object.entries(obj)) {
    if (known.has(k) || v === undefined) continue;
    if (!extra) extra = {};
    extra[k] = v;
  }
  return extra;
}

function upsertUnknownFields(
  db: DatabaseSync,
  entityType: SyncUnknownEntityType,
  logicalKey: string,
  extra: Record<string, unknown> | null,
  now: number,
): void {
  if (!extra) {
    db.prepare("DELETE FROM sync_entity_unknown_fields WHERE entity_type = ? AND logical_key = ?")
      .run(entityType, logicalKey);
    return;
  }
  db.prepare(`
    INSERT INTO sync_entity_unknown_fields (entity_type, logical_key, extra_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(entity_type, logical_key) DO UPDATE SET
      extra_json = excluded.extra_json,
      updated_at = excluded.updated_at
  `).run(entityType, logicalKey, JSON.stringify(extra), now);
}

function loadUnknownFieldsMap(db: DatabaseSync): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  if (!hasUnknownFieldsTable(db)) return result;
  const rows = db
    .prepare("SELECT entity_type, logical_key, extra_json FROM sync_entity_unknown_fields")
    .all() as Array<{ entity_type: string; logical_key: string; extra_json: string }>;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.extra_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        result.set(`${row.entity_type}::${row.logical_key}`, parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore corrupt extra JSON
    }
  }
  return result;
}

const ARRAY_SECTIONS: ReadonlyArray<{
  prop: string;
  entityType: Exclude<SyncUnknownEntityType, "__workspace_root__" | "connector_endpoint">;
}> = [
  { prop: "organizations", entityType: "organization" },
  { prop: "projects", entityType: "project" },
  { prop: "agents", entityType: "agent" },
  { prop: "memories", entityType: "memory" },
  { prop: "skills", entityType: "skill" },
  { prop: "mcpServers", entityType: "mcp_server" },
  { prop: "playbooks", entityType: "playbook" },
  { prop: "schedules", entityType: "schedule" },
  { prop: "watchers", entityType: "folder_watcher" },
  { prop: "githubWatchers", entityType: "github_watcher" },
  { prop: "microTools", entityType: "micro_tool" },
];

/**
 * Captures any unknown top-level fields on incoming synced workspace payloads (both root
 * properties and individual entity properties) so an older client preserves newer-version
 * fields instead of wiping them on its next sync push.
 */
export function captureUnknownFieldsFromWorkspacePayload(
  db: DatabaseSync,
  workspace: Record<string, unknown>,
  now = Date.now(),
): number {
  if (!hasUnknownFieldsTable(db)) return 0;
  let capturedCount = 0;

  const rootExtra = extractUnknownEntries(workspace, KNOWN_WORKSPACE_ROOT_KEYS);
  if (rootExtra) {
    upsertUnknownFields(db, "__workspace_root__", "root", rootExtra, now);
    capturedCount += Object.keys(rootExtra).length;
  }

  for (const { prop, entityType } of ARRAY_SECTIONS) {
    const list = workspace[prop];
    if (!Array.isArray(list)) continue;
    const known = KNOWN_ENTITY_KEYS[entityType];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const key = logicalKeyForRawEntity(entityType, obj);
      if (!key) continue;
      const extra = extractUnknownEntries(obj, known);
      if (extra) {
        upsertUnknownFields(db, entityType, key, extra, now);
        capturedCount += Object.keys(extra).length;
      }
    }
  }

  const connectors = workspace.connectors;
  if (connectors && typeof connectors === "object" && !Array.isArray(connectors)) {
    const endpoints = (connectors as Record<string, unknown>).endpoints;
    if (Array.isArray(endpoints)) {
      const known = KNOWN_ENTITY_KEYS.connector_endpoint;
      for (const item of endpoints) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        const key = logicalKeyForRawEntity("connector_endpoint", obj);
        if (!key) continue;
        const extra = extractUnknownEntries(obj, known);
        if (extra) {
          upsertUnknownFields(db, "connector_endpoint", key, extra, now);
          capturedCount += Object.keys(extra).length;
        }
      }
    }
  }

  return capturedCount;
}

/**
 * Re-attaches preserved unknown fields onto an outgoing synced workspace payload before push.
 * Known local fields always take precedence over preserved unknown keys.
 */
export function applyPreservedUnknownFieldsToWorkspacePayload(
  db: DatabaseSync,
  workspace: Record<string, unknown>,
): number {
  const map = loadUnknownFieldsMap(db);
  if (map.size === 0) return 0;
  let restoredCount = 0;

  const rootExtra = map.get("__workspace_root__::root");
  if (rootExtra) {
    for (const [k, v] of Object.entries(rootExtra)) {
      if (!Object.hasOwn(workspace, k)) {
        workspace[k] = v;
        restoredCount += 1;
      }
    }
  }

  for (const { prop, entityType } of ARRAY_SECTIONS) {
    const list = workspace[prop];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const key = logicalKeyForRawEntity(entityType, obj);
      if (!key) continue;
      const extra = map.get(`${entityType}::${key}`);
      if (!extra) continue;
      for (const [k, v] of Object.entries(extra)) {
        if (!Object.hasOwn(obj, k)) {
          obj[k] = v;
          restoredCount += 1;
        }
      }
    }
  }

  const connectors = workspace.connectors;
  if (connectors && typeof connectors === "object" && !Array.isArray(connectors)) {
    const endpoints = (connectors as Record<string, unknown>).endpoints;
    if (Array.isArray(endpoints)) {
      for (const item of endpoints) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        const key = logicalKeyForRawEntity("connector_endpoint", obj);
        if (!key) continue;
        const extra = map.get(`connector_endpoint::${key}`);
        if (!extra) continue;
        for (const [k, v] of Object.entries(extra)) {
          if (!Object.hasOwn(obj, k)) {
            obj[k] = v;
            restoredCount += 1;
          }
        }
      }
    }
  }

  return restoredCount;
}
