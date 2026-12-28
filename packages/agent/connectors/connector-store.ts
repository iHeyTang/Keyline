import { legacyConnectorDefaults } from "./plugins/bundled-onboarding.ts";
import { ConnectorInbox, CONNECTOR_INBOX_SQL } from "./connector-inbox.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  isImChatPlatform,
  normalizeRelayPolicy,
  normalizeScopePolicy,
  normalizeTriagePolicy,
  type ConnectorEndpointStatus,
  type ConnectorIdentityKind,
  type ConnectorMode,
  type ConnectorOutboundPolicy,
  type ConnectorPlatform,
  type ConnectorSourceKind,
  type ConnectorTrustScope,
  type ExternalActorAlias,
  type ExternalChannelLink,
  type ExternalEventRecord,
  type GroupRelayChain,
  type PartnerBinding,
  type PartnerConnectorRecord,
  type PartnerConnectorUpsertInput,
  type PlatformEndpoint,
  type PlatformEndpointConfig,
  type PlatformEndpointUpsertInput,
  type TriageLevel,
} from "./types.ts";

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const CONNECTOR_CHAT_ORIGINS_SQL = `
  -- Bind each IM conversation set to its original account. Legacy rows
  -- acquire this guard on open without changing their channel or event IDs.
  CREATE TABLE IF NOT EXISTS connector_chat_origins (
    endpoint_id TEXT PRIMARY KEY REFERENCES platform_endpoints(id) ON DELETE CASCADE,
    app_id TEXT,
    actor_id TEXT
  ) STRICT;
`;

export class ConnectorStore {
  private readonly db: DatabaseSync;

  readonly inbox: ConnectorInbox;

  constructor(db: DatabaseSync) {
    this.inbox = new ConnectorInbox(db);
    this.db = db;
  }

  initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS platform_endpoints (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        identity_kind TEXT NOT NULL DEFAULT 'bot',
        label TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        credential_key TEXT NOT NULL,
        external_app_id TEXT,
        external_actor_id TEXT,
        external_actor_name TEXT,
        config_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'idle',
        last_connected_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS partner_bindings (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1,
        modes_json TEXT NOT NULL DEFAULT '["interactive"]',
        scope_json TEXT NOT NULL DEFAULT '{}',
        outbound_policy TEXT NOT NULL DEFAULT 'require_approval',
        relay_policy_json TEXT NOT NULL DEFAULT '{}',
        triage_policy_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(agent_id, endpoint_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS external_channel_links (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        external_thread_id TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL,
        trust_scope TEXT NOT NULL,
        external_title TEXT NOT NULL,
        linked_project_ids_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        last_message_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(endpoint_id, external_chat_id, external_thread_id)
      ) STRICT;

      ${CONNECTOR_CHAT_ORIGINS_SQL}

      CREATE TABLE IF NOT EXISTS external_actor_aliases (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        external_open_id TEXT NOT NULL,
        canonical_actor_id TEXT,
        user_id TEXT,
        is_owner INTEGER NOT NULL DEFAULT 0,
        managed_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        display_name TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE(endpoint_id, external_open_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS external_events (
        id TEXT PRIMARY KEY,
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        external_event_id TEXT NOT NULL,
        channel_link_id TEXT REFERENCES external_channel_links(id) ON DELETE SET NULL,
        source_kind TEXT NOT NULL,
        actor_alias_id TEXT REFERENCES external_actor_aliases(id) ON DELETE SET NULL,
        sender_name TEXT,
        text TEXT NOT NULL,
        source_url TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        triage_level TEXT NOT NULL DEFAULT 'P2',
        triage_reason TEXT,
        digested_at INTEGER,
        handled_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE(endpoint_id, external_event_id)
      ) STRICT;

      ${CONNECTOR_INBOX_SQL}
      CREATE TABLE IF NOT EXISTS connector_cursors (
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        cursor_key TEXT NOT NULL,
        cursor_value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (endpoint_id, cursor_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS group_relay_chains (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        root_human_message_id TEXT NOT NULL,
        last_sent_external_msg_id TEXT,
        from_agent_id TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 1,
        max_hops INTEGER NOT NULL DEFAULT 2,
        visited_agent_ids_json TEXT NOT NULL DEFAULT '[]',
        handoff_summary TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS external_posted_ids (
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        external_item_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (endpoint_id, external_item_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS partner_bindings_agent_idx ON partner_bindings(agent_id, enabled);
      CREATE INDEX IF NOT EXISTS partner_bindings_endpoint_idx ON partner_bindings(endpoint_id);
      CREATE INDEX IF NOT EXISTS external_channel_links_agent_idx ON external_channel_links(agent_id, last_message_at DESC);
      CREATE INDEX IF NOT EXISTS external_channel_links_chat_idx ON external_channel_links(platform, external_chat_id);
      CREATE INDEX IF NOT EXISTS external_actor_aliases_canon_idx ON external_actor_aliases(platform, canonical_actor_id);
      CREATE INDEX IF NOT EXISTS external_actor_aliases_managed_idx ON external_actor_aliases(platform, managed_agent_id);
      CREATE INDEX IF NOT EXISTS external_events_digest_idx ON external_events(endpoint_id, digested_at, created_at);
      CREATE INDEX IF NOT EXISTS external_events_channel_created_idx ON external_events(channel_link_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS group_relay_chains_lookup_idx ON group_relay_chains(platform, external_chat_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS external_posted_ids_created_idx ON external_posted_ids(created_at);
    `);
  }

  private normalizeExternalLinkTrustScope(
    sourceKind: ConnectorSourceKind,
    trustScope: ConnectorTrustScope,
  ): ConnectorTrustScope {
    if (sourceKind === "group" && trustScope === "owner") {
      return "trusted_external";
    }
    return trustScope;
  }

  private rowToEndpoint(row: Record<string, unknown>): PlatformEndpoint {
    return {
      id: String(row.id),
      platform: String(row.platform) as ConnectorPlatform,
      identityKind: String(row.identity_kind ?? "bot") as ConnectorIdentityKind,
      label: String(row.label),
      enabled: row.enabled === undefined ? String(row.status ?? "idle") !== "disabled" : Boolean(row.enabled),
      credentialKey: String(row.credential_key),
      ...(row.external_app_id ? { externalAppId: String(row.external_app_id) } : {}),
      ...(row.external_actor_id ? { externalActorId: String(row.external_actor_id) } : {}),
      ...(row.external_actor_name ? { externalActorName: String(row.external_actor_name) } : {}),
      config: parseJson<PlatformEndpointConfig>(row.config_json, {}),
      status: String(row.status ?? "idle") as ConnectorEndpointStatus,
      ...(typeof row.last_connected_at === "number" ? { lastConnectedAt: row.last_connected_at } : {}),
      ...(row.last_error ? { lastError: String(row.last_error) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToBinding(row: Record<string, unknown>): PartnerBinding {
    const rawModes = parseJson<string[]>(row.modes_json, ["interactive"]);
    const modes = rawModes.filter((m): m is ConnectorMode =>
      m === "interactive" || m === "observe_and_digest" || m === "draft_and_approve" || m === "tool_only",
    );
    return {
      id: String(row.id),
      agentId: String(row.agent_id),
      endpointId: String(row.endpoint_id),
      enabled: Boolean(row.enabled),
      modes: modes.length ? modes : ["interactive"],
      scope: normalizeScopePolicy(parseJson(row.scope_json, {})),
      outboundPolicy: (row.outbound_policy === "auto_in_allowlist" || row.outbound_policy === "read_only"
        ? row.outbound_policy
        : "require_approval") as ConnectorOutboundPolicy,
      relayPolicy: normalizeRelayPolicy(parseJson(row.relay_policy_json, {})),
      triagePolicy: normalizeTriagePolicy(parseJson(row.triage_policy_json, {})),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToChannelLink(row: Record<string, unknown>): ExternalChannelLink {
    const thread = typeof row.external_thread_id === "string" && row.external_thread_id.trim()
      ? row.external_thread_id
      : undefined;
    const sourceKind = String(row.source_kind) as ConnectorSourceKind;
    const trustScope = this.normalizeExternalLinkTrustScope(
      sourceKind,
      String(row.trust_scope) as ConnectorTrustScope,
    );
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      agentId: String(row.agent_id),
      endpointId: String(row.endpoint_id),
      platform: String(row.platform) as ConnectorPlatform,
      externalChatId: String(row.external_chat_id),
      ...(thread ? { externalThreadId: thread } : {}),
      sourceKind,
      trustScope,
      externalTitle: String(row.external_title),
      linkedProjectIds: parseJson<string[]>(row.linked_project_ids_json, []).filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      ),
      metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}),
      lastMessageAt: Number(row.last_message_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToActorAlias(row: Record<string, unknown>): ExternalActorAlias {
    return {
      id: String(row.id),
      platform: String(row.platform) as ConnectorPlatform,
      endpointId: String(row.endpoint_id),
      externalOpenId: String(row.external_open_id),
      ...(row.canonical_actor_id ? { canonicalActorId: String(row.canonical_actor_id) } : {}),
      ...(row.user_id ? { userId: String(row.user_id) } : {}),
      isOwner: Boolean(row.is_owner),
      ...(row.managed_agent_id ? { managedAgentId: String(row.managed_agent_id) } : {}),
      ...(row.display_name ? { displayName: String(row.display_name) } : {}),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToEvent(row: Record<string, unknown>): ExternalEventRecord {
    return {
      id: String(row.id),
      endpointId: String(row.endpoint_id),
      externalEventId: String(row.external_event_id),
      ...(row.channel_link_id ? { channelLinkId: String(row.channel_link_id) } : {}),
      sourceKind: String(row.source_kind) as ConnectorSourceKind,
      ...(row.actor_alias_id ? { actorAliasId: String(row.actor_alias_id) } : {}),
      ...(row.sender_name ? { senderName: String(row.sender_name) } : {}),
      text: String(row.text),
      ...(row.source_url ? { sourceUrl: String(row.source_url) } : {}),
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
      triageLevel: String(row.triage_level ?? "P2") as TriageLevel,
      ...(row.triage_reason ? { triageReason: String(row.triage_reason) } : {}),
      ...(typeof row.digested_at === "number" ? { digestedAt: row.digested_at } : {}),
      ...(typeof row.handled_at === "number" ? { handledAt: row.handled_at } : {}),
      createdAt: Number(row.created_at),
    };
  }

  private rowToRelayChain(row: Record<string, unknown>): GroupRelayChain {
    return {
      id: String(row.id),
      platform: String(row.platform) as ConnectorPlatform,
      externalChatId: String(row.external_chat_id),
      rootHumanMessageId: String(row.root_human_message_id),
      ...(row.last_sent_external_msg_id ? { lastSentExternalMsgId: String(row.last_sent_external_msg_id) } : {}),
      fromAgentId: String(row.from_agent_id),
      toAgentId: String(row.to_agent_id),
      hopCount: Number(row.hop_count),
      maxHops: Number(row.max_hops),
      visitedAgentIds: parseJson<string[]>(row.visited_agent_ids_json, []),
      ...(row.handoff_summary ? { handoffSummary: String(row.handoff_summary) } : {}),
      status: String(row.status) as GroupRelayChain["status"],
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  getEndpoint(endpointId: string): PlatformEndpoint | undefined {
    const row = this.db.prepare("SELECT * FROM platform_endpoints WHERE id = ?").get(endpointId) as Record<string, unknown> | undefined;
    return row ? this.rowToEndpoint(row) : undefined;
  }

  listEndpoints(platform?: ConnectorPlatform): PlatformEndpoint[] {
    const rows = (platform
      ? this.db.prepare("SELECT * FROM platform_endpoints WHERE platform = ? ORDER BY updated_at DESC").all(platform)
      : this.db.prepare("SELECT * FROM platform_endpoints ORDER BY updated_at DESC").all()) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEndpoint(r));
  }

  getBinding(bindingId: string): PartnerBinding | undefined {
    const row = this.db.prepare("SELECT * FROM partner_bindings WHERE id = ?").get(bindingId) as Record<string, unknown> | undefined;
    return row ? this.rowToBinding(row) : undefined;
  }

  listBindingsForEndpoint(endpointId: string): PartnerBinding[] {
    const rows = this.db.prepare("SELECT * FROM partner_bindings WHERE endpoint_id = ? ORDER BY created_at ASC")
      .all(endpointId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToBinding(r));
  }

  listBindingsForAgent(agentId: string): PartnerBinding[] {
    const rows = this.db.prepare("SELECT * FROM partner_bindings WHERE agent_id = ? ORDER BY created_at ASC")
      .all(agentId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToBinding(r));
  }

  listPartnerConnectors(agentId?: string): PartnerConnectorRecord[] {
    const bindings = agentId
      ? this.listBindingsForAgent(agentId)
      : (this.db.prepare("SELECT * FROM partner_bindings ORDER BY updated_at DESC").all() as Record<string, unknown>[])
        .map((r) => this.rowToBinding(r));
    const knownGroupsStmt = this.db.prepare(`
      SELECT external_title AS title
      FROM external_channel_links
      WHERE endpoint_id = ? AND agent_id = ? AND source_kind = 'group' AND trim(external_title) != ''
      ORDER BY last_message_at DESC
      LIMIT 16
    `);
    const results: PartnerConnectorRecord[] = [];
    for (const binding of bindings) {
      const endpoint = this.getEndpoint(binding.endpointId);
      if (!endpoint) continue;
      const channelCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS cnt FROM external_channel_links WHERE endpoint_id = ? AND agent_id = ?")
          .get(endpoint.id, binding.agentId) as { cnt?: number } | undefined)?.cnt ?? 0,
      );
      const undigestedCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS cnt FROM external_events WHERE endpoint_id = ? AND digested_at IS NULL AND triage_level != 'P3'")
          .get(endpoint.id) as { cnt?: number } | undefined)?.cnt ?? 0,
      );
      const groupRows = knownGroupsStmt.all(endpoint.id, binding.agentId) as { title?: string }[];
      const seenGroups = new Set<string>();
      const knownGroups: string[] = [];
      for (const gr of groupRows) {
        const cleanTitle = typeof gr.title === "string" ? gr.title.trim() : "";
        if (!cleanTitle || seenGroups.has(cleanTitle)) continue;
        seenGroups.add(cleanTitle);
        knownGroups.push(cleanTitle);
        if (knownGroups.length >= 6) break;
      }
      results.push({
        binding,
        endpoint,
        channelCount,
        undigestedCount,
        ...(knownGroups.length > 0 ? { knownGroups } : {}),
      });
    }
    return results;
  }

  upsertEndpoint(input: PlatformEndpointUpsertInput, now = Date.now()): PlatformEndpoint {
    const endpointId = input.endpointId?.trim() || `ep:${input.platform}:${randomUUID().slice(0, 8)}`;
    const existingEndpoint = this.getEndpoint(endpointId);
    const credentialKey = existingEndpoint?.credentialKey ?? `connector:${endpointId}`;
    if (existingEndpoint && existingEndpoint.platform !== input.platform) throw new Error("不能跨平台替换已有账号。");
    const defaults = legacyConnectorDefaults(input);
    const identityKind: ConnectorIdentityKind = input.identityKind ?? existingEndpoint?.identityKind ?? defaults.identityKind;
    const label = input.label.trim() || existingEndpoint?.label || `${input.platform} 连接`;
    const mergedConfig: PlatformEndpointConfig = {
      ...(existingEndpoint?.config ?? {}),
      ...(input.config ?? {}),
    };
    const enabled = input.enabled ?? existingEndpoint?.enabled ?? true;
    const externalAppId = input.externalAppId?.trim()
      || defaults.externalAppId
      || existingEndpoint?.externalAppId
      || null;

    if (existingEndpoint) {
      const nextStatus: ConnectorEndpointStatus = !enabled
        ? "disabled"
        : existingEndpoint.status === "disabled"
          ? "idle"
          : existingEndpoint.status;
      this.db.prepare(`
        UPDATE platform_endpoints
        SET platform = ?, identity_kind = ?, label = ?, enabled = ?, external_app_id = ?, config_json = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.platform,
        identityKind,
        label,
        enabled ? 1 : 0,
        externalAppId,
        JSON.stringify(mergedConfig),
        nextStatus,
        now,
        endpointId,
      );
    } else {
      this.db.prepare(`
        INSERT INTO platform_endpoints (
          id, platform, identity_kind, label, enabled, credential_key, external_app_id,
          external_actor_id, external_actor_name, config_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
      `).run(
        endpointId,
        input.platform,
        identityKind,
        label,
        enabled ? 1 : 0,
        credentialKey,
        externalAppId,
        JSON.stringify(mergedConfig),
        enabled ? "idle" : "disabled",
        now,
        now,
      );
    }
    const saved = this.getEndpoint(endpointId);
    if (!saved) throw new Error("保存外部连接失败。");
    return saved;
  }

  setEndpointEnabled(endpointId: string, enabled: boolean, now = Date.now()): PlatformEndpoint {
    const existing = this.getEndpoint(endpointId);
    if (!existing) throw new Error(`未找到外部连接：${endpointId}`);
    const nextStatus: ConnectorEndpointStatus = enabled
      ? (existing.status === "disabled" ? "idle" : existing.status)
      : "disabled";
    this.db.prepare("UPDATE platform_endpoints SET enabled = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, nextStatus, now, endpointId);
    const updated = this.getEndpoint(endpointId);
    if (!updated) throw new Error("更新外部连接状态失败。");
    return updated;
  }

  deleteEndpoint(endpointId: string): { deletedEndpointId?: string; credentialKey?: string } {
    const existing = this.getEndpoint(endpointId);
    if (!existing) return {};
    this.db.prepare("DELETE FROM platform_endpoints WHERE id = ?").run(existing.id);
    return { deletedEndpointId: existing.id, credentialKey: existing.credentialKey };
  }

  recordPostedExternalItem(endpointId: string, externalItemId: string, now = Date.now()) {
    const cleanId = externalItemId.trim();
    if (!cleanId) return;
    this.db.prepare(`
      INSERT OR REPLACE INTO external_posted_ids (endpoint_id, external_item_id, created_at)
      VALUES (?, ?, ?)
    `).run(endpointId, cleanId, now);
  }

  hasPostedExternalItem(endpointId: string, externalItemId: string): boolean {
    const cleanId = externalItemId.trim();
    if (!cleanId) return false;
    const row = this.db.prepare(`
      SELECT 1 FROM external_posted_ids WHERE endpoint_id = ? AND external_item_id = ? LIMIT 1
    `).get(endpointId, cleanId);
    return Boolean(row);
  }

  pruneOldPostedExternalItems(maxAgeMs = 30 * 24 * 60 * 60 * 1000, now = Date.now()) {
    this.db.prepare("DELETE FROM external_posted_ids WHERE created_at < ?").run(now - maxAgeMs);
  }

  validateBindingTarget(input: PartnerConnectorUpsertInput) {
    const existingBinding = input.bindingId ? this.getBinding(input.bindingId) : undefined;
    const requestedEndpointId = input.endpointId?.trim() || existingBinding?.endpointId;
    const existingEndpoint = requestedEndpointId ? this.getEndpoint(requestedEndpointId) : undefined;

    if (existingBinding && (existingBinding.agentId !== input.agentId || existingBinding.endpointId !== requestedEndpointId)) {
      throw new Error("绑定与当前伙伴或账号不匹配。");
    }
    const exclusive = existingEndpoint && isImChatPlatform(existingEndpoint.platform);
    if (exclusive && input.transferFromOtherAgent !== true &&
        this.listBindingsForEndpoint(existingEndpoint.id).some(b => b.agentId !== input.agentId)) {
      throw new Error("该机器人当前已绑定其他伙伴，请先确认转绑或选择其他连接。");
    }

    return { existingBinding, requestedEndpointId, existingEndpoint, exclusive };
  }

  upsertPartnerConnector(input: PartnerConnectorUpsertInput, now = Date.now()): PartnerConnectorRecord {
    const { existingBinding, requestedEndpointId, existingEndpoint, exclusive } = this.validateBindingTarget(input);
    // When binding to an existing endpoint without specifying label/enabled, preserve software-level endpoint settings
    const endpoint = this.upsertEndpoint({
      ...(requestedEndpointId ? { endpointId: requestedEndpointId } : {}),
      platform: input.platform,
      ...(input.identityKind ? { identityKind: input.identityKind } : {}),
      label: input.label.trim() || existingEndpoint?.label || `${input.platform} 连接`,
      enabled: existingEndpoint
        ? (input.enabled === true ? true : existingEndpoint.enabled)
        : (input.enabled ?? true),
      ...(input.externalAppId ? { externalAppId: input.externalAppId } : {}),
      ...(input.config ? { config: input.config } : {}),
      ...(input.secrets ? { secrets: input.secrets } : {}),
    }, now);
    const endpointId = endpoint.id;

    if (exclusive) {
      // Only one agent owns an IM connection. Also reconcile archived links
      // when a previous owner was explicitly unbound before the new bind.
      if (input.transferFromOtherAgent === true) {
        this.db.prepare("DELETE FROM partner_bindings WHERE endpoint_id = ? AND agent_id != ?")
          .run(endpointId, input.agentId);
      }
      this.db.prepare(`
        UPDATE channels SET primary_agent_id = ?
        WHERE id IN (SELECT channel_id FROM external_channel_links WHERE endpoint_id = ? AND agent_id != ?)
      `).run(input.agentId, endpointId, input.agentId);
      this.db.prepare("UPDATE external_channel_links SET agent_id = ?, updated_at = ? WHERE endpoint_id = ? AND agent_id != ?")
        .run(input.agentId, now, endpointId, input.agentId);
    }

    const bindingId = existingBinding?.id
      ?? (this.db.prepare("SELECT id FROM partner_bindings WHERE agent_id = ? AND endpoint_id = ?")
        .get(input.agentId, endpointId) as { id?: string } | undefined)?.id
      ?? `bind:${randomUUID().slice(0, 10)}`;

    const enabled = input.enabled ?? existingBinding?.enabled ?? true;
    const rawModes: ConnectorMode[] = input.modes?.length
      ? [...new Set(input.modes)]
      : (existingBinding?.modes ?? ["interactive"]);
    const scope = normalizeScopePolicy({ ...(existingBinding?.scope ?? {}), ...(input.scope ?? {}) });
    const outboundPolicy: ConnectorOutboundPolicy = input.outboundPolicy ?? existingBinding?.outboundPolicy ?? "require_approval";
    // Keep outboundPolicy as the single source of truth; migrate legacy draft_and_approve mode cleanly
    const modes: ConnectorMode[] = rawModes.includes("draft_and_approve") && outboundPolicy !== "require_approval"
      ? [...new Set(rawModes.map((m) => (m === "draft_and_approve" ? "interactive" : m)))]
      : rawModes;
    const relayPolicy = normalizeRelayPolicy({ ...(existingBinding?.relayPolicy ?? {}), ...(input.relayPolicy ?? {}) });
    const triagePolicy = normalizeTriagePolicy({ ...(existingBinding?.triagePolicy ?? {}), ...(input.triagePolicy ?? {}) });

    this.db.prepare(`
      INSERT INTO partner_bindings (
        id, agent_id, endpoint_id, enabled, modes_json, scope_json,
        outbound_policy, relay_policy_json, triage_policy_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        enabled = excluded.enabled,
        modes_json = excluded.modes_json,
        scope_json = excluded.scope_json,
        outbound_policy = excluded.outbound_policy,
        relay_policy_json = excluded.relay_policy_json,
        triage_policy_json = excluded.triage_policy_json,
        updated_at = excluded.updated_at
    `).run(
      bindingId,
      input.agentId,
      endpointId,
      enabled ? 1 : 0,
      JSON.stringify(modes),
      JSON.stringify(scope),
      outboundPolicy,
      JSON.stringify(relayPolicy),
      JSON.stringify(triagePolicy),
      existingBinding?.createdAt ?? now,
      now,
    );

    const record = this.listPartnerConnectors(input.agentId).find((item) => item.binding.id === bindingId);
    if (!record) throw new Error("保存伙伴外部连接失败。");
    return record;
  }

  setBindingEnabled(bindingId: string, enabled: boolean, now = Date.now()): PartnerConnectorRecord {
    const binding = this.getBinding(bindingId);
    if (!binding) throw new Error(`未找到连接绑定：${bindingId}`);
    this.db.prepare("UPDATE partner_bindings SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, now, bindingId);
    if (enabled) {
      // Activating a partner binding ensures the underlying software endpoint is enabled too
      const ep = this.getEndpoint(binding.endpointId);
      if (ep && !ep.enabled) {
        this.setEndpointEnabled(ep.id, true, now);
      }
    }
    const record = this.listPartnerConnectors(binding.agentId).find((item) => item.binding.id === bindingId);
    if (!record) throw new Error("更新连接状态失败。");
    return record;
  }

  setBindingOutboundPolicy(
    bindingId: string,
    outboundPolicy: ConnectorOutboundPolicy,
    now = Date.now(),
  ): PartnerConnectorRecord {
    const binding = this.getBinding(bindingId);
    if (!binding) throw new Error(`未找到连接绑定：${bindingId}`);
    const cleanedModes: ConnectorMode[] = binding.modes.includes("draft_and_approve")
      ? [...new Set(binding.modes.map((m) => (m === "draft_and_approve" ? "interactive" : m)))]
      : binding.modes;
    this.db.prepare("UPDATE partner_bindings SET outbound_policy = ?, modes_json = ?, updated_at = ? WHERE id = ?")
      .run(outboundPolicy, JSON.stringify(cleanedModes.length ? cleanedModes : ["interactive"]), now, bindingId);
    const record = this.listPartnerConnectors(binding.agentId).find((item) => item.binding.id === bindingId);
    if (!record) throw new Error("更新外发策略失败。");
    return record;
  }

  deleteBinding(bindingId: string): {
    unboundEndpointId?: string;
    remainingBindings: number;
    deletedEndpointId?: string;
    credentialKey?: string;
  } {
    const binding = this.getBinding(bindingId);
    if (!binding) return { remainingBindings: 0 };
    this.db.prepare("DELETE FROM partner_bindings WHERE id = ?").run(bindingId);
    const remaining = this.listBindingsForEndpoint(binding.endpointId);
    // Software-level endpoints outlive partner bindings (so notifications, OAuth, and keychain secrets stay intact)
    return {
      unboundEndpointId: binding.endpointId,
      remainingBindings: remaining.length,
    };
  }

  updateEndpointStatus(
    endpointId: string,
    status: ConnectorEndpointStatus,
    error?: string,
    now = Date.now(),
  ) {
    const connectedAt = status === "connected" ? now : undefined;
    if (connectedAt !== undefined) {
      this.db.prepare(`
        UPDATE platform_endpoints
        SET status = ?, last_connected_at = ?, last_error = NULL, updated_at = ?
        WHERE id = ?
      `).run(status, connectedAt, now, endpointId);
    } else {
      this.db.prepare(`
        UPDATE platform_endpoints
        SET status = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(status, error ?? null, now, endpointId);
    }
  }

  updateEndpointIdentity(
    endpointId: string,
    identity: { externalAppId?: string; externalActorId?: string; externalActorName?: string },
    now = Date.now(),
  ) {
    const existing = this.getEndpoint(endpointId);
    if (!existing) return;
    this.db.prepare(`
      UPDATE platform_endpoints
      SET external_app_id = COALESCE(?, external_app_id),
          external_actor_id = COALESCE(?, external_actor_id),
          external_actor_name = COALESCE(?, external_actor_name),
          updated_at = ?
      WHERE id = ?
    `).run(
      identity.externalAppId ?? null,
      identity.externalActorId ?? null,
      identity.externalActorName ?? null,
      now,
      endpointId,
    );
  }

  patchEndpointConfig(
    endpointId: string,
    patch: Partial<PlatformEndpointConfig>,
    now = Date.now(),
  ): PlatformEndpoint | undefined {
    const existing = this.getEndpoint(endpointId);
    if (!existing) return undefined;
    const nextConfig: PlatformEndpointConfig = {
      ...existing.config,
      ...patch,
    };
    this.db.prepare(`
      UPDATE platform_endpoints
      SET config_json = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(nextConfig), now, endpointId);
    return {
      ...existing,
      config: nextConfig,
      updatedAt: now,
    };
  }

  matchesChatOrigin(endpoint: PlatformEndpoint): boolean {
    // A stored origin remains authoritative while its connector is offline,
    // disabled or not installed during an upgrade.
    const origin = this.db.prepare("SELECT app_id, actor_id FROM connector_chat_origins WHERE endpoint_id = ?")
      .get(endpoint.id) as { app_id?: string; actor_id?: string } | undefined;
    return (!origin?.app_id || origin.app_id === endpoint.externalAppId) &&
      (!origin?.actor_id || origin.actor_id === endpoint.externalActorId);
  }

  rememberChatOrigin(endpoint: PlatformEndpoint) {
    if (!isImChatPlatform(endpoint.platform)) return;
    if (!this.matchesChatOrigin(endpoint)) throw new Error("会话原账号身份已变更，请为新账号添加独立连接。");
    this.db.prepare(`
      INSERT INTO connector_chat_origins(endpoint_id, app_id, actor_id) VALUES (?, ?, ?)
      ON CONFLICT(endpoint_id) DO UPDATE SET
        app_id = COALESCE(app_id, excluded.app_id), actor_id = COALESCE(actor_id, excluded.actor_id)
    `).run(endpoint.id, endpoint.externalAppId ?? null, endpoint.externalActorId ?? null);
  }

  findChannelLinkByChannelId(channelId: string): ExternalChannelLink | undefined {
    const row = this.db.prepare("SELECT * FROM external_channel_links WHERE channel_id = ?")
      .get(channelId) as Record<string, unknown> | undefined;
    return row ? this.rowToChannelLink(row) : undefined;
  }

  findChannelLinkByExternal(
    endpointId: string,
    externalChatId: string,
    externalThreadId = "",
  ): ExternalChannelLink | undefined {
    const row = this.db.prepare(`
      SELECT * FROM external_channel_links
      WHERE endpoint_id = ? AND external_chat_id = ? AND external_thread_id = ?
    `).get(endpointId, externalChatId, externalThreadId) as Record<string, unknown> | undefined;
    return row ? this.rowToChannelLink(row) : undefined;
  }

  listChannelLinksForAgent(agentId: string, platform?: ConnectorPlatform): ExternalChannelLink[] {
    const rows = (platform
      ? this.db.prepare(`
          SELECT * FROM external_channel_links
          WHERE agent_id = ? AND platform = ?
          ORDER BY last_message_at DESC
        `).all(agentId, platform)
      : this.db.prepare(`
          SELECT * FROM external_channel_links
          WHERE agent_id = ?
          ORDER BY last_message_at DESC
        `).all(agentId)) as Record<string, unknown>[];
    return rows.map((r) => this.rowToChannelLink(r));
  }

  listChannelLinksInExternalChat(platform: ConnectorPlatform, externalChatId: string): ExternalChannelLink[] {
    const rows = this.db.prepare(`
      SELECT * FROM external_channel_links
      WHERE platform = ? AND external_chat_id = ?
      ORDER BY last_message_at DESC
    `).all(platform, externalChatId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToChannelLink(r));
  }

  listChannelLinksForEndpoint(endpointId: string): ExternalChannelLink[] {
    const rows = this.db.prepare(`
      SELECT * FROM external_channel_links
      WHERE endpoint_id = ?
      ORDER BY last_message_at DESC
    `).all(endpointId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToChannelLink(r));
  }

  listChannelLinksByChannelIds(channelIds: string[]): ExternalChannelLink[] {
    const clean = [...new Set(channelIds.map((id) => id.trim()).filter(Boolean))];
    if (clean.length === 0) return [];
    const placeholders = clean.map(() => "?").join(",");
    const rows = this.db.prepare(`
      SELECT * FROM external_channel_links
      WHERE channel_id IN (${placeholders})
      ORDER BY last_message_at DESC
    `).all(...clean) as Record<string, unknown>[];
    return rows.map((r) => this.rowToChannelLink(r));
  }

  upsertChannelLink(input: {
    channelId: string;
    agentId: string;
    endpointId: string;
    platform: ConnectorPlatform;
    externalChatId: string;
    externalThreadId?: string;
    sourceKind: ConnectorSourceKind;
    trustScope: ConnectorTrustScope;
    externalTitle: string;
    metadata?: Record<string, unknown>;
    lastMessageAt?: number;
  }, now = Date.now()): ExternalChannelLink {
    const endpoint = this.getEndpoint(input.endpointId);
    if (endpoint) this.rememberChatOrigin(endpoint);
    const threadKey = input.externalThreadId?.trim() ?? "";
    const existing = this.findChannelLinkByExternal(input.endpointId, input.externalChatId, threadKey);
    const id = existing?.id ?? `extlink:${randomUUID().slice(0, 10)}`;
    const mergedMeta = { ...(existing?.metadata ?? {}), ...(input.metadata ?? {}) };
    const lastMessageAt = Math.max(existing?.lastMessageAt ?? 0, input.lastMessageAt ?? now);
    const normalizedTrustScope = this.normalizeExternalLinkTrustScope(input.sourceKind, input.trustScope);
    if (existing) {
      this.db.prepare(`
        UPDATE external_channel_links
        SET source_kind = ?, trust_scope = ?, external_title = ?, metadata_json = ?,
            last_message_at = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.sourceKind,
        normalizedTrustScope,
        input.externalTitle,
        JSON.stringify(mergedMeta),
        lastMessageAt,
        now,
        existing.id,
      );
      return this.findChannelLinkByExternal(input.endpointId, input.externalChatId, threadKey)!;
    }
    this.db.prepare(`
      INSERT INTO external_channel_links (
        id, channel_id, agent_id, endpoint_id, platform, external_chat_id, external_thread_id,
        source_kind, trust_scope, external_title, metadata_json, last_message_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.channelId,
      input.agentId,
      input.endpointId,
      input.platform,
      input.externalChatId,
      threadKey,
      input.sourceKind,
      normalizedTrustScope,
      input.externalTitle,
      JSON.stringify(mergedMeta),
      lastMessageAt,
      now,
      now,
    );
    return this.findChannelLinkByExternal(input.endpointId, input.externalChatId, threadKey)!;
  }

  setExternalChannelLinkedProjects(channelId: string, projectIds: string[], now = Date.now()): ExternalChannelLink | undefined {
    const cleanIds = [...new Set(
      (Array.isArray(projectIds) ? projectIds : [])
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean),
    )].slice(0, 32);
    this.db.prepare(
      "UPDATE external_channel_links SET linked_project_ids_json = ?, updated_at = ? WHERE channel_id = ?",
    ).run(JSON.stringify(cleanIds), now, channelId);
    const row = this.db.prepare("SELECT * FROM external_channel_links WHERE channel_id = ?").get(channelId) as Record<string, unknown> | undefined;
    return row ? this.rowToChannelLink(row) : undefined;
  }

  unlinkProjectFromExternalChannels(projectId: string, now = Date.now()): void {
    const cleanId = projectId.trim();
    if (!cleanId) return;
    const links = this.db.prepare("SELECT id, linked_project_ids_json FROM external_channel_links").all() as Array<{
      id: string;
      linked_project_ids_json: string;
    }>;
    const updateLink = this.db.prepare(
      "UPDATE external_channel_links SET linked_project_ids_json = ?, updated_at = ? WHERE id = ?",
    );
    for (const row of links) {
      const current = parseJson<string[]>(row.linked_project_ids_json, []);
      if (current.includes(cleanId)) {
        updateLink.run(JSON.stringify(current.filter((id) => id !== cleanId)), now, row.id);
      }
    }
    const bindings = this.db.prepare("SELECT id, scope_json FROM partner_bindings").all() as Array<{
      id: string;
      scope_json: string;
    }>;
    const updateBinding = this.db.prepare(
      "UPDATE partner_bindings SET scope_json = ?, updated_at = ? WHERE id = ?",
    );
    for (const row of bindings) {
      const scope = parseJson<Record<string, unknown>>(row.scope_json, {});
      if (Array.isArray(scope.linkedProjectIds) && scope.linkedProjectIds.includes(cleanId)) {
        const nextIds = (scope.linkedProjectIds as unknown[]).filter((id) => id !== cleanId);
        const nextScope = { ...scope };
        if (nextIds.length > 0) nextScope.linkedProjectIds = nextIds;
        else delete nextScope.linkedProjectIds;
        updateBinding.run(JSON.stringify(nextScope), now, row.id);
      }
    }
  }

  upsertActorAlias(input: {
    platform: ConnectorPlatform;
    endpointId: string;
    externalOpenId: string;
    canonicalActorId?: string;
    userId?: string;
    isOwner?: boolean;
    managedAgentId?: string;
    displayName?: string;
  }, now = Date.now()): ExternalActorAlias {
    const existing = this.db.prepare(`
      SELECT * FROM external_actor_aliases WHERE endpoint_id = ? AND external_open_id = ?
    `).get(input.endpointId, input.externalOpenId) as Record<string, unknown> | undefined;
    const id = existing ? String(existing.id) : `actor:${randomUUID().slice(0, 10)}`;
    const isOwner = input.isOwner !== undefined ? (input.isOwner ? 1 : 0) : (existing ? Number(existing.is_owner) : 0);
    this.db.prepare(`
      INSERT INTO external_actor_aliases (
        id, platform, endpoint_id, external_open_id, canonical_actor_id, user_id,
        is_owner, managed_agent_id, display_name, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint_id, external_open_id) DO UPDATE SET
        canonical_actor_id = COALESCE(excluded.canonical_actor_id, external_actor_aliases.canonical_actor_id),
        user_id = COALESCE(excluded.user_id, external_actor_aliases.user_id),
        is_owner = CASE WHEN excluded.is_owner = 1 THEN 1 ELSE external_actor_aliases.is_owner END,
        managed_agent_id = COALESCE(excluded.managed_agent_id, external_actor_aliases.managed_agent_id),
        display_name = COALESCE(excluded.display_name, external_actor_aliases.display_name),
        updated_at = excluded.updated_at
    `).run(
      id,
      input.platform,
      input.endpointId,
      input.externalOpenId,
      input.canonicalActorId ?? null,
      input.userId ?? null,
      isOwner,
      input.managedAgentId ?? null,
      input.displayName ?? null,
      now,
    );
    const row = this.db.prepare("SELECT * FROM external_actor_aliases WHERE endpoint_id = ? AND external_open_id = ?")
      .get(input.endpointId, input.externalOpenId) as Record<string, unknown>;
    return this.rowToActorAlias(row);
  }

  findActorAlias(endpointId: string, externalOpenId: string): ExternalActorAlias | undefined {
    const row = this.db.prepare("SELECT * FROM external_actor_aliases WHERE endpoint_id = ? AND external_open_id = ?")
      .get(endpointId, externalOpenId) as Record<string, unknown> | undefined;
    return row ? this.rowToActorAlias(row) : undefined;
  }

  findAliasForManagedAgentInEndpoint(endpointId: string, managedAgentId: string): ExternalActorAlias | undefined {
    const row = this.db.prepare(`
      SELECT * FROM external_actor_aliases
      WHERE endpoint_id = ? AND managed_agent_id = ?
      ORDER BY updated_at DESC LIMIT 1
    `).get(endpointId, managedAgentId) as Record<string, unknown> | undefined;
    return row ? this.rowToActorAlias(row) : undefined;
  }

  findManagedAgentByActor(params: {
    platform: ConnectorPlatform;
    endpointId: string;
    senderOpenId?: string;
    senderCanonicalId?: string;
    senderName?: string;
  }): { agentId: string; endpointId: string } | undefined {
    // 1. Direct alias lookup in viewer endpoint
    if (params.senderOpenId) {
      const alias = this.findActorAlias(params.endpointId, params.senderOpenId);
      if (alias?.managedAgentId) {
        const peerBinding = this.listBindingsForAgent(alias.managedAgentId)
          .find((b) => this.getEndpoint(b.endpointId)?.platform === params.platform);
        return { agentId: alias.managedAgentId, endpointId: peerBinding?.endpointId ?? params.endpointId };
      }
    }
    // 2. Match against all locally managed endpoints of the same platform by externalActorId or canonicalActorId
    const endpoints = this.listEndpoints(params.platform);
    for (const ep of endpoints) {
      if (params.senderOpenId && ep.externalActorId && ep.externalActorId === params.senderOpenId) {
        const b = this.listBindingsForEndpoint(ep.id)[0];
        if (b) return { agentId: b.agentId, endpointId: ep.id };
      }
      if (params.senderCanonicalId && ep.externalActorId && ep.externalActorId === params.senderCanonicalId) {
        const b = this.listBindingsForEndpoint(ep.id)[0];
        if (b) return { agentId: b.agentId, endpointId: ep.id };
      }
    }
    // 3. Cross-endpoint canonical match (e.g. Feishu union_id matches another managed endpoint's known alias)
    if (params.senderCanonicalId) {
      const row = this.db.prepare(`
        SELECT managed_agent_id, endpoint_id FROM external_actor_aliases
        WHERE platform = ? AND canonical_actor_id = ? AND managed_agent_id IS NOT NULL
        LIMIT 1
      `).get(params.platform, params.senderCanonicalId) as { managed_agent_id?: string; endpoint_id?: string } | undefined;
      if (row?.managed_agent_id) {
        return { agentId: row.managed_agent_id, endpointId: row.endpoint_id ?? params.endpointId };
      }
    }
    return undefined;
  }

  recordEventIdempotent(input: {
    endpointId: string;
    externalEventId: string;
    channelLinkId?: string;
    sourceKind: ConnectorSourceKind;
    actorAliasId?: string;
    senderName?: string;
    text: string;
    sourceUrl?: string;
    payload?: Record<string, unknown>;
    triageLevel: TriageLevel;
    triageReason?: string;
    createdAt?: number;
  }): { inserted: boolean; record: ExternalEventRecord } {
    const existing = this.db.prepare(`
      SELECT * FROM external_events WHERE endpoint_id = ? AND external_event_id = ?
    `).get(input.endpointId, input.externalEventId) as Record<string, unknown> | undefined;
    if (existing) {
      return { inserted: false, record: this.rowToEvent(existing) };
    }
    const id = `extev:${randomUUID().slice(0, 12)}`;
    const createdAt = input.createdAt ?? Date.now();
    this.db.prepare(`
      INSERT INTO external_events (
        id, endpoint_id, external_event_id, channel_link_id, source_kind,
        actor_alias_id, sender_name, text, source_url, payload_json,
        triage_level, triage_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.endpointId,
      input.externalEventId,
      input.channelLinkId ?? null,
      input.sourceKind,
      input.actorAliasId ?? null,
      input.senderName ?? null,
      input.text,
      input.sourceUrl ?? null,
      JSON.stringify(input.payload ?? {}),
      input.triageLevel,
      input.triageReason ?? null,
      createdAt,
    );
    const row = this.db.prepare("SELECT * FROM external_events WHERE id = ?").get(id) as Record<string, unknown>;
    return { inserted: true, record: this.rowToEvent(row) };
  }

  listEvents(params: {
    endpointId?: string;
    agentId?: string;
    undigestedOnly?: boolean;
    limit?: number;
  } = {}): ExternalEventRecord[] {
    const limit = Math.max(1, Math.min(200, params.limit ?? 50));
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (params.endpointId) {
      where.push("e.endpoint_id = ?");
      args.push(params.endpointId);
    }
    if (params.agentId) {
      where.push("EXISTS (SELECT 1 FROM partner_bindings pb WHERE pb.endpoint_id = e.endpoint_id AND pb.agent_id = ?)");
      args.push(params.agentId);
    }
    if (params.undigestedOnly) {
      where.push("e.digested_at IS NULL AND e.triage_level != 'P3'");
    }
    const sql = `
      SELECT e.* FROM external_events e
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY e.created_at DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...args, limit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEvent(r));
  }

  markEventsDigested(eventIds: string[], now = Date.now()) {
    if (!eventIds.length) return;
    const stmt = this.db.prepare("UPDATE external_events SET digested_at = ? WHERE id = ?");
    for (const id of eventIds) stmt.run(now, id);
  }

  markEventHandled(eventId: string, now = Date.now()) {
    this.db.prepare("UPDATE external_events SET handled_at = ? WHERE id = ?").run(now, eventId);
  }

  listRecentEventsForChannelLink(channelLinkId: string, limit = 10): ExternalEventRecord[] {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const rows = this.db.prepare(`
      SELECT * FROM external_events
      WHERE channel_link_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(channelLinkId, safeLimit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEvent(r)).reverse();
  }

  findEventById(endpointId: string, eventId: string): ExternalEventRecord | undefined {
    const row = this.db.prepare("SELECT * FROM external_events WHERE endpoint_id = ? AND id = ?")
      .get(endpointId, eventId) as Record<string, unknown> | undefined;
    return row ? this.rowToEvent(row) : undefined;
  }

  /** Keyset pagination keeps a selected origin usable when later messages arrive. */
  searchLinkedMessages(endpointId: string, query: string, beforeId?: string) {
    const before = beforeId ? this.findEventById(endpointId, beforeId) : undefined;
    if (beforeId && !before) throw new Error("消息列表已变化，请重新搜索。");
    const rows = this.db.prepare(`
      SELECT e.* FROM external_events e
      JOIN external_channel_links c ON c.id = e.channel_link_id AND c.endpoint_id = e.endpoint_id
      WHERE e.endpoint_id = ?
        AND json_extract(e.payload_json, '$.externalChatId') = c.external_chat_id
        AND json_extract(e.payload_json, '$.externalMessageId') IS NOT NULL
        AND (? IS NULL OR (e.created_at,e.id) < (?,?))
        AND instr(lower(c.external_title || ' ' || coalesce(e.sender_name, '') || ' ' || e.text),lower(?)) > 0
      ORDER BY e.created_at DESC, e.id DESC LIMIT 51
    `).all(endpointId, before?.createdAt ?? null, before?.createdAt ?? null, before?.id ?? null, query.trim()) as Record<string, unknown>[];
    const items = rows.slice(0,50).map(r => this.rowToEvent(r));
    return { items, nextPageToken: rows.length > items.length ? items.at(-1)?.id : undefined };
  }

  findEventByExternalMessageId(endpointId: string, externalMessageId: string): ExternalEventRecord | undefined {
    const cleanId = externalMessageId.trim();
    if (!cleanId) return undefined;
    const row = this.db.prepare(`
      SELECT * FROM external_events
      WHERE endpoint_id = ?
        AND json_extract(payload_json, '$.externalMessageId') = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(endpointId, cleanId) as Record<string, unknown> | undefined;
    return row ? this.rowToEvent(row) : undefined;
  }

  listEventsForThread(
    channelLinkId: string,
    params: { threadId?: string; rootMessageId?: string; limit?: number; before?: { createdAt: number; id: string } },
  ): ExternalEventRecord[] {
    const threadId = params.threadId?.trim();
    const rootMessageId = params.rootMessageId?.trim();
    if (!threadId && !rootMessageId) return [];
    const safeLimit = Math.max(1, Math.min(40, params.limit ?? 15));
    const clauses: string[] = [];
    const args: (string | number)[] = [channelLinkId];
    if (threadId) {
      clauses.push("json_extract(payload_json, '$.externalThreadId') = ?");
      args.push(threadId);
    }
    if (rootMessageId) {
      clauses.push("json_extract(payload_json, '$.externalMessageId') = ?");
      args.push(rootMessageId);
      clauses.push("json_extract(payload_json, '$.rootMessageId') = ?");
      args.push(rootMessageId);
      clauses.push("json_extract(payload_json, '$.parentMessageId') = ?");
      args.push(rootMessageId);
    }
    const before = params.before;
    if (before) args.push(before.createdAt, before.id);
    const rows = this.db.prepare(`
      SELECT * FROM external_events
      WHERE channel_link_id = ?
        AND (${clauses.join(" OR ")})
        ${before ? "AND (created_at, id) < (?, ?)" : ""}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...args, safeLimit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEvent(r)).reverse();
  }

  getCursor(endpointId: string, cursorKey: string): string | null {
    const row = this.db.prepare("SELECT cursor_value FROM connector_cursors WHERE endpoint_id = ? AND cursor_key = ?")
      .get(endpointId, cursorKey) as { cursor_value?: string } | undefined;
    return row?.cursor_value ?? null;
  }

  setCursor(endpointId: string, cursorKey: string, value: string, now = Date.now()) {
    this.db.prepare(`
      INSERT INTO connector_cursors (endpoint_id, cursor_key, cursor_value, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(endpoint_id, cursor_key) DO UPDATE SET
        cursor_value = excluded.cursor_value,
        updated_at = excluded.updated_at
    `).run(endpointId, cursorKey, value, now);
  }

  createRelayChain(input: {
    platform: ConnectorPlatform;
    externalChatId: string;
    rootHumanMessageId: string;
    lastSentExternalMsgId?: string;
    fromAgentId: string;
    toAgentId: string;
    hopCount: number;
    maxHops: number;
    visitedAgentIds: string[];
    handoffSummary?: string;
    ttlMs?: number;
  }, now = Date.now()): GroupRelayChain {
    const id = `relay:${randomUUID().slice(0, 12)}`;
    const expiresAt = now + (input.ttlMs ?? 5 * 60 * 1000);
    this.db.prepare(`
      INSERT INTO group_relay_chains (
        id, platform, external_chat_id, root_human_message_id, last_sent_external_msg_id,
        from_agent_id, to_agent_id, hop_count, max_hops, visited_agent_ids_json,
        handoff_summary, status, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(
      id,
      input.platform,
      input.externalChatId,
      input.rootHumanMessageId,
      input.lastSentExternalMsgId ?? null,
      input.fromAgentId,
      input.toAgentId,
      input.hopCount,
      input.maxHops,
      JSON.stringify([...new Set(input.visitedAgentIds)]),
      input.handoffSummary ?? null,
      expiresAt,
      now,
      now,
    );
    const row = this.db.prepare("SELECT * FROM group_relay_chains WHERE id = ?").get(id) as Record<string, unknown>;
    return this.rowToRelayChain(row);
  }

  updateRelaySentMessageId(chainId: string, externalMessageId: string, now = Date.now()) {
    this.db.prepare("UPDATE group_relay_chains SET last_sent_external_msg_id = ?, updated_at = ? WHERE id = ?")
      .run(externalMessageId, now, chainId);
  }

  consumeActiveRelayToken(params: {
    platform: ConnectorPlatform;
    externalChatId: string;
    fromAgentId: string;
    toAgentId: string;
    externalMessageId?: string;
  }, now = Date.now()): GroupRelayChain | undefined {
    this.expireStaleRelayChains(now);
    let row: Record<string, unknown> | undefined;
    if (params.externalMessageId) {
      row = this.db.prepare(`
        SELECT * FROM group_relay_chains
        WHERE platform = ? AND external_chat_id = ? AND status = 'active'
          AND from_agent_id = ? AND to_agent_id = ? AND last_sent_external_msg_id = ?
          AND expires_at > ?
        ORDER BY created_at DESC LIMIT 1
      `).get(
        params.platform,
        params.externalChatId,
        params.fromAgentId,
        params.toAgentId,
        params.externalMessageId,
        now,
      ) as Record<string, unknown> | undefined;
    }
    if (!row) {
      row = this.db.prepare(`
        SELECT * FROM group_relay_chains
        WHERE platform = ? AND external_chat_id = ? AND status = 'active'
          AND from_agent_id = ? AND to_agent_id = ? AND expires_at > ?
        ORDER BY created_at DESC LIMIT 1
      `).get(
        params.platform,
        params.externalChatId,
        params.fromAgentId,
        params.toAgentId,
        now,
      ) as Record<string, unknown> | undefined;
    }
    if (!row) return undefined;
    const chain = this.rowToRelayChain(row);
    this.db.prepare("UPDATE group_relay_chains SET status = 'consumed', updated_at = ? WHERE id = ?")
      .run(now, chain.id);
    return { ...chain, status: "consumed", updatedAt: now };
  }

  getLatestRelayChainForChat(platform: ConnectorPlatform, externalChatId: string): GroupRelayChain | undefined {
    const row = this.db.prepare(`
      SELECT * FROM group_relay_chains
      WHERE platform = ? AND external_chat_id = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(platform, externalChatId) as Record<string, unknown> | undefined;
    return row ? this.rowToRelayChain(row) : undefined;
  }

  cancelActiveRelayChainsForChat(platform: ConnectorPlatform, externalChatId: string, now = Date.now()) {
    this.db.prepare(`
      UPDATE group_relay_chains
      SET status = 'cancelled', updated_at = ?
      WHERE platform = ? AND external_chat_id = ? AND status = 'active'
    `).run(now, platform, externalChatId);
  }

  expireStaleRelayChains(now = Date.now()) {
    this.db.prepare(`
      UPDATE group_relay_chains
      SET status = 'expired', updated_at = ?
      WHERE status = 'active' AND expires_at <= ?
    `).run(now, now);
  }
}
