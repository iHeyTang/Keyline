import { checkPortableBinding, portableSourceKey } from "./portable-flows.ts";
import { isPluginTarget, validatePluginFlow } from "./plugins/capability-flows.ts";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { canonicalJsonStringify, hashCanonicalObject } from "./sync-conflicts.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  getSignalFlowTriggers,
  type SignalEffectPolicy,
  type SignalEntityState,
  type SignalEntityStatus,
  type SignalFilterConfig,
  type SignalFlowRule,
  type SignalFlowRuleInput,
  type SignalFlowRunRecord,
  type SignalGovernorConfig,
  type SignalSourceConfig,
  type SignalSourceKind,
  type SignalTargetConfig,
  type SignalTriggerBinding,
  type SignalTriggerBindingInput,
  type SignalTriggerRole,
  type SignalTriggerRuntimeState,
} from "./protocol.ts";

export const MAX_TRIGGERS_PER_FLOW = 6;

// One provider can reuse the same entity IDs in different accounts, folders or tables.
// A polling interval, glob, view filter or password change alone doesn't move the object.
export function signalSourceIdentity(source: SignalSourceConfig): string {
  switch (source.kind) {
    case "folder": return hashCanonicalObject([source.kind, source.folderPath ? resolve(source.folderPath) : ""]);
    case "micro_tool": return hashCanonicalObject([source.kind, source.toolId, source.toolInput ?? {}]);
    case "web_url": return hashCanonicalObject([source.kind, source.url]);
    case "webhook": return hashCanonicalObject([source.kind, source.pathSlug]);
    case "connector_event": return hashCanonicalObject([source.kind, source.platform, source.endpointId, source.externalChatId]);
    case "github_repo": return hashCanonicalObject([source.kind, source.endpointId, source.repo]);
    case "feishu_bitable": {
      const key = portableSourceKey(source);
      const [base, table] = key ? JSON.parse(key) : [];
      return hashCanonicalObject([source.kind, source.endpointId, base, table]);
    }
    default: return hashCanonicalObject(source);
  }
}

function normalizeFlowTriggersInput(
  inputSource: SignalSourceConfig | undefined,
  inputTriggers: readonly SignalTriggerBindingInput[] | undefined,
  existing?: SignalFlowRule,
): { source: SignalSourceConfig; triggers: SignalTriggerBinding[]; persistTriggers: boolean } {
  const existingTriggers = existing ? getSignalFlowTriggers(existing) : [];
  let rawItems: SignalTriggerBindingInput[];

  if (Array.isArray(inputTriggers) && inputTriggers.length > 0) {
    if (inputTriggers.length > MAX_TRIGGERS_PER_FLOW) {
      throw new Error(`每条自动化规则最多配置 ${MAX_TRIGGERS_PER_FLOW} 路触发源。`);
    }
    rawItems = inputTriggers.map((item) => {
      if (!item || typeof item !== "object" || !item.source || typeof item.source !== "object" || typeof item.source.kind !== "string") {
        throw new Error("触发源配置无效：每路触发源必须提供合法的 source。");
      }
      return { ...item };
    });
    // Preserve backward compatibility for callers that spread `{ ...existing, source: nextSource }` without touching `triggers`.
    if (
      existing
      && existing.triggers
      && inputSource
      && isDeepStrictEqual(inputTriggers, existing.triggers)
      && !isDeepStrictEqual(inputSource, existing.source)
    ) {
      rawItems[0] = { ...rawItems[0]!, source: inputSource };
    }
  } else {
    if (!inputSource || typeof inputSource !== "object" || typeof inputSource.kind !== "string") {
      throw new Error("缺少数据源配置（source）。");
    }
    rawItems = [{ id: "primary", role: "primary", source: inputSource }];
  }

  const usedIds = new Set<string>();
  const triggers: SignalTriggerBinding[] = rawItems.map((item, idx) => {
    const role: SignalTriggerRole = item.role === "fallback"
      ? "fallback"
      : item.role === "primary"
        ? "primary"
        : (idx === 0 ? "primary" : "fallback");
    const label = typeof item.label === "string" && item.label.trim()
      ? item.label.trim().slice(0, 80)
      : undefined;
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    let id: string;
    if (rawId && rawId.length <= 80 && !usedIds.has(rawId)) {
      id = rawId;
    } else if (idx === 0 && !usedIds.has("primary")) {
      id = "primary";
    } else {
      const identity = signalSourceIdentity(item.source);
      const matchedExisting = existingTriggers.find(
        (prev) => !usedIds.has(prev.id) && signalSourceIdentity(prev.source) === identity,
      );
      id = matchedExisting ? matchedExisting.id : `strg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    }
    usedIds.add(id);
    return {
      id,
      role,
      ...(label ? { label } : {}),
      source: item.source,
    };
  });

  if (!triggers.some((t) => t.role === "primary")) {
    triggers[0] = { ...triggers[0]!, role: "primary" };
  }

  const persistTriggers = triggers.length > 1;
  if (!persistTriggers) {
    // Canonicalize single-trigger rules to `id: "primary"` so `signal_trigger_states`
    // and `getSignalFlowTriggers` never diverge when collapsing multi-trigger rules back to 1 source.
    triggers[0] = { ...triggers[0]!, id: "primary", role: "primary" };
  }

  return {
    source: triggers[0]!.source,
    triggers,
    persistTriggers,
  };
}

function resolveNextTriggersPreview(existing: SignalFlowRule | undefined, input: SignalFlowRuleInput): SignalTriggerBinding[] {
  try {
    return normalizeFlowTriggersInput(input.source, input.triggers, existing).triggers;
  } catch {
    return [{ id: "primary", role: "primary", source: input.source }];
  }
}

function scopeChanged(existing: SignalFlowRule, input: SignalFlowRuleInput): boolean {
  if (
    (input.orgId !== undefined && (input.orgId || undefined) !== existing.orgId)
    || (input.projectId !== undefined && (input.projectId || undefined) !== existing.projectId)
  ) {
    return true;
  }
  const existingIdentities = new Set(getSignalFlowTriggers(existing).map((t) => signalSourceIdentity(t.source)));
  const nextTriggers = resolveNextTriggersPreview(existing, input);
  // Adding or removing a fallback trigger keeps the shared entity ledger alive so triggers deduplicate across sources.
  // Only replacing ALL sources with completely disjoint identities archives the prior scope.
  return !nextTriggers.some((t) => existingIdentities.has(signalSourceIdentity(t.source)));
}

function triggerRangeSignature(source: SignalSourceConfig, filter: SignalFilterConfig): string {
  const { pollIntervalSec, seedExisting, ...selection } = source as SignalSourceConfig & { pollIntervalSec?: number; seedExisting?: boolean };
  const { packBinding, ...conditions } = filter;
  return canonicalJsonStringify([selection, conditions]);
}

export function needsTriggerBaseline(
  existingSource: SignalSourceConfig | undefined,
  existingFilter: SignalFilterConfig | undefined,
  existingCursor: string | undefined,
  nextSource: SignalSourceConfig,
  nextFilter: SignalFilterConfig | undefined,
  target: SignalTargetConfig,
): boolean {
  if (isPluginTarget(target) || nextSource.kind === "connector_event" || nextSource.kind === "webhook") return false;
  if (!existingSource) return false;
  if (signalSourceIdentity(existingSource) !== signalSourceIdentity(nextSource)) return true;
  if (existingCursor) return false;
  return triggerRangeSignature(existingSource, existingFilter ?? {}) !== triggerRangeSignature(nextSource, nextFilter ?? existingFilter ?? {});
}

// Treat a revision as an explicit boundary even when the original rule was configured
// to process existing items on creation. A live incremental cursor already is a boundary.
export function needsSignalBaseline(existing: SignalFlowRule, next: SignalFlowRuleInput): boolean {
  if (isPluginTarget(next.target)) return false;
  const nextTriggers = resolveNextTriggersPreview(existing, next);
  const primaryNext = nextTriggers[0]?.source ?? next.source;
  if (primaryNext.kind === "connector_event" || primaryNext.kind === "webhook") {
    return false;
  }
  if (scopeChanged(existing, next)) return true;
  if (signalSourceIdentity(existing.source) !== signalSourceIdentity(primaryNext)) return true;
  if (existing.cursor) return false;
  return triggerRangeSignature(existing.source, existing.filter) !== triggerRangeSignature(primaryNext, next.filter ?? existing.filter);
}

/**
 * Returns true if saving `next` over `existing` will require reseeding at least one pull trigger.
 */
export function needsAnyTriggerBaseline(existing: SignalFlowRule, next: SignalFlowRuleInput): boolean {
  if (needsSignalBaseline(existing, next)) return true;
  if (isPluginTarget(next.target)) return false;
  const existingTriggers = getSignalFlowTriggers(existing);
  const existingById = new Map(existingTriggers.map((t) => [t.id, t]));
  const nextTriggers = resolveNextTriggersPreview(existing, next);
  return nextTriggers.some((trg, idx) => {
    const prev = existingById.get(trg.id) ?? (idx === 0 ? (existingById.get("primary") ?? existingTriggers[0]) : undefined);
    const prevCursor = existing.triggerStates?.[prev?.id ?? trg.id]?.cursor ?? (idx === 0 ? existing.cursor : undefined);
    return needsTriggerBaseline(prev?.source, existing.filter, prevCursor, trg.source, next.filter ?? existing.filter, next.target);
  });
}

const baselineSetting = (id: string, triggerId?: string) => (
  triggerId && triggerId !== "primary" ? `baseline:${id}:${triggerId}` : `baseline:${id}`
);
const archivedScope = (id: string, orgId: string | null | undefined, projectId: string | null | undefined, source: SignalSourceConfig) =>
  "detached:" + hashCanonicalObject([id, orgId ?? null, projectId ?? null, signalSourceIdentity(source)]);

export interface SignalFlowGlobalSettings {
  maxConcurrentFlowMatters: number;
  defaultDailyDispatchLimit: number;
}

export const DEFAULT_SIGNAL_FLOW_GLOBAL_SETTINGS: SignalFlowGlobalSettings = {
  maxConcurrentFlowMatters: 3,
  defaultDailyDispatchLimit: 40,
};

export interface PendingBatchSignalRow {
  id: string;
  flowId: string;
  entityKey: string;
  signalJson: string;
  createdAt: number;
  flushAfter: number;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function normalizeGovernor(raw?: SignalGovernorConfig): SignalFlowRule["governor"] {
  const dedupMode = raw?.dedupMode === "once_per_entity"
    || raw?.dedupMode === "on_change_update_linked"
    || raw?.dedupMode === "on_change_new"
    || raw?.dedupMode === "always"
    ? raw.dedupMode
    : "on_change_update_linked";
  const clampInt = (val: unknown, fallback: number, min: number, max: number) => {
    const n = typeof val === "number" && Number.isFinite(val) ? Math.floor(val) : fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    dedupMode,
    maxConcurrentActive: clampInt(raw?.maxConcurrentActive, 2, 1, 20),
    maxDispatchPerRun: clampInt(raw?.maxDispatchPerRun, 5, 1, 50),
    dailyDispatchLimit: clampInt(raw?.dailyDispatchLimit, 30, 1, 500),
    cooldownSec: clampInt(raw?.cooldownSec, 0, 0, 86_400),
    batchWindowSec: clampInt(raw?.batchWindowSec, 0, 0, 86_400),
  };
}

export function normalizeEffectPolicy(raw?: SignalEffectPolicy): SignalEffectPolicy {
  const defaultWriteMode = raw?.defaultWriteMode === "auto"
    || raw?.defaultWriteMode === "block_for_approval"
    || raw?.defaultWriteMode === "stage_for_review"
    ? raw.defaultWriteMode
    : "stage_for_review";
  return {
    defaultWriteMode,
    ...(Array.isArray(raw?.autoApproveActions) && raw.autoApproveActions.length > 0
      ? { autoApproveActions: [...new Set(raw.autoApproveActions)] }
      : {}),
    ...(Array.isArray(raw?.stagedActionTemplates) && raw.stagedActionTemplates.length > 0
      ? { stagedActionTemplates: raw.stagedActionTemplates }
      : {}),
    ...(typeof raw?.autoNotifyOnStage === "boolean" ? { autoNotifyOnStage: raw.autoNotifyOnStage } : {}),
  };
}

type FlowRow = {
  id: string;
  org_id: string | null;
  project_id: string | null;
  title: string;
  description: string | null;
  enabled: number;
  source_json: string;
  triggers_json?: string | null;
  filter_json: string;
  governor_json: string;
  target_json: string;
  effect_policy_json: string;
  runtime_provider_id: string | null;
  runtime_override_json: string | null;
  cursor: string | null;
  seeded: number;
  trigger_count: number;
  consecutive_errors: number;
  last_polled_at: number | null;
  last_triggered_at: number | null;
  last_event_title: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type EntityRow = {
  source_id: string;
  entity_key: string;
  flow_id: string | null;
  source_kind: string | null;
  title: string | null;
  source_url: string | null;
  last_fingerprint: string;
  last_self_write_fingerprint: string | null;
  last_self_write_at: number | null;
  status: string;
  linked_target_kind: string | null;
  linked_target_id: string | null;
  trigger_count: number;
  first_seen_at: number;
  last_seen_at: number;
  last_triggered_at: number | null;
  origin_ref_json: string | null;
  metadata_json: string | null;
};

type TriggerStateRow = {
  flow_id: string;
  trigger_id: string;
  source_identity: string | null;
  cursor: string | null;
  seeded: number;
  trigger_count: number;
  consecutive_errors: number;
  last_polled_at: number | null;
  last_triggered_at: number | null;
  last_error: string | null;
  updated_at: number;
};

type RunRow = {
  id: string;
  flow_id: string;
  signal_entity_key: string | null;
  signal_title: string | null;
  outcome: string;
  target_kind: string | null;
  target_id: string | null;
  summary: string;
  created_at: number;
};

export class SignalFlowStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS signal_flow_rules (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        project_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        source_json TEXT NOT NULL,
        triggers_json TEXT,
        filter_json TEXT NOT NULL DEFAULT '{}',
        governor_json TEXT NOT NULL DEFAULT '{}',
        target_json TEXT NOT NULL,
        effect_policy_json TEXT NOT NULL DEFAULT '{}',
        runtime_provider_id TEXT,
        runtime_override_json TEXT,
        cursor TEXT,
        seeded INTEGER NOT NULL DEFAULT 0,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_polled_at INTEGER,
        last_triggered_at INTEGER,
        last_event_title TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signal_flow_rules_org
        ON signal_flow_rules(org_id, enabled, updated_at DESC);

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

      CREATE TABLE IF NOT EXISTS signal_entity_states (
        source_id TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        flow_id TEXT,
        source_kind TEXT,
        title TEXT,
        source_url TEXT,
        last_fingerprint TEXT NOT NULL,
        last_self_write_fingerprint TEXT,
        last_self_write_at INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        linked_target_kind TEXT,
        linked_target_id TEXT,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        last_triggered_at INTEGER,
        origin_ref_json TEXT,
        metadata_json TEXT,
        PRIMARY KEY (source_id, entity_key)
      );
      CREATE INDEX IF NOT EXISTS idx_signal_entity_states_flow
        ON signal_entity_states(flow_id, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_signal_entity_states_linked
        ON signal_entity_states(linked_target_kind, linked_target_id);

      CREATE TABLE IF NOT EXISTS signal_flow_runs (
        id TEXT PRIMARY KEY,
        flow_id TEXT NOT NULL,
        signal_entity_key TEXT,
        signal_title TEXT,
        outcome TEXT NOT NULL,
        target_kind TEXT,
        target_id TEXT,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signal_flow_runs_flow_time
        ON signal_flow_runs(flow_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS signal_flow_pending_batches (
        id TEXT PRIMARY KEY,
        flow_id TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        signal_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        flush_after INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signal_flow_batches_flush
        ON signal_flow_pending_batches(flow_id, flush_after ASC);

      CREATE TABLE IF NOT EXISTS signal_flow_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  // Runtime counters and cursor writes are not edits. A new snapshot token invalidates
  // in-flight reads even across pause/resume or two edits within the same millisecond.
  private readonly revisions = new Map<string, object>();
  private readonly snapshots = new WeakMap<SignalFlowRule, object>();
  private readonly dispatching = new Map<string, number>();

  isCurrent(flow: SignalFlowRule): boolean {
    return this.snapshots.has(flow) && this.snapshots.get(flow) === this.revisions.get(flow.id);
  }

  hasPendingBaseline(id: string, triggerId?: string): boolean {
    if (triggerId && triggerId !== "primary") {
      return Boolean(
        this.db.prepare("SELECT 1 FROM signal_flow_settings WHERE key = ?").get(baselineSetting(id, triggerId)),
      );
    }
    return !!this.db.prepare("SELECT 1 FROM signal_flow_settings WHERE key = ?").get(baselineSetting(id));
  }

  async dispatch<T>(flow: SignalFlowRule, work: () => Promise<T>): Promise<T> {
    if (!this.isCurrent(flow)) throw new Error("事件规则已更新，请按最新配置重试。");
    this.dispatching.set(flow.id, (this.dispatching.get(flow.id) ?? 0) + 1);
    try { return await work(); }
    finally {
      const left = (this.dispatching.get(flow.id) ?? 1) - 1;
      if (left) this.dispatching.set(flow.id, left);
      else this.dispatching.delete(flow.id);
    }
  }

  private mapTriggerState(row: TriggerStateRow): SignalTriggerRuntimeState {
    return {
      triggerId: row.trigger_id,
      ...(row.cursor ? { cursor: row.cursor } : {}),
      seeded: Boolean(row.seeded),
      triggerCount: Number(row.trigger_count) || 0,
      consecutiveErrors: Number(row.consecutive_errors) || 0,
      ...(row.last_polled_at != null ? { lastPolledAt: Number(row.last_polled_at) } : {}),
      ...(row.last_triggered_at != null ? { lastTriggeredAt: Number(row.last_triggered_at) } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
    };
  }

  private hasTriggerStatesTable(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signal_trigger_states'").get(),
    );
  }

  listTriggerStates(flowId: string): Record<string, SignalTriggerRuntimeState> {
    if (!this.hasTriggerStatesTable()) return {};
    const rows = this.db.prepare(
      `SELECT * FROM signal_trigger_states WHERE flow_id = ? ORDER BY updated_at DESC`,
    ).all(flowId) as TriggerStateRow[];
    const out: Record<string, SignalTriggerRuntimeState> = {};
    for (const row of rows) {
      out[row.trigger_id] = this.mapTriggerState(row);
    }
    return out;
  }

  getTriggerState(flowId: string, triggerId: string): SignalTriggerRuntimeState | undefined {
    if (this.hasTriggerStatesTable()) {
      const row = this.db.prepare(
        `SELECT * FROM signal_trigger_states WHERE flow_id = ? AND trigger_id = ?`,
      ).get(flowId, triggerId) as TriggerStateRow | undefined;
      if (row) return this.mapTriggerState(row);
    }
    if (triggerId === "primary") {
      const flow = this.getFlow(flowId);
      if (flow) {
        return {
          triggerId: "primary",
          ...(flow.cursor ? { cursor: flow.cursor } : {}),
          seeded: flow.seeded,
          triggerCount: flow.triggerCount,
          consecutiveErrors: flow.consecutiveErrors,
          ...(flow.lastPolledAt != null ? { lastPolledAt: flow.lastPolledAt } : {}),
          ...(flow.lastTriggeredAt != null ? { lastTriggeredAt: flow.lastTriggeredAt } : {}),
          ...(flow.lastError ? { lastError: flow.lastError } : {}),
        };
      }
    }
    return undefined;
  }

  private mapFlow(
    row: FlowRow,
    preloadedTriggerStates?: ReadonlyMap<string, Record<string, SignalTriggerRuntimeState>>,
  ): SignalFlowRule {
    const primarySource = parseJsonSafe<SignalSourceConfig>(row.source_json, { kind: "webhook" });
    const parsedTriggers = parseJsonSafe<SignalTriggerBinding[] | null>(row.triggers_json, null);
    const validTriggers = Array.isArray(parsedTriggers) && parsedTriggers.length > 1
      ? parsedTriggers.filter(
        (t): t is SignalTriggerBinding => Boolean(t && typeof t === "object" && typeof t.id === "string" && t.source && typeof t.source.kind === "string"),
      )
      : null;
    const hasMultiTriggers = Boolean(validTriggers && validTriggers.length > 1);
    const triggerStates = hasMultiTriggers
      ? (preloadedTriggerStates ? (preloadedTriggerStates.get(row.id) ?? {}) : this.listTriggerStates(row.id))
      : undefined;

    const flow: SignalFlowRule = {
      id: row.id,
      ...(row.org_id ? { orgId: row.org_id } : {}),
      ...(row.project_id ? { projectId: row.project_id } : {}),
      title: row.title,
      ...(row.description ? { description: row.description } : {}),
      enabled: Boolean(row.enabled),
      source: hasMultiTriggers ? validTriggers![0]!.source : primarySource,
      ...(hasMultiTriggers ? { triggers: validTriggers! } : {}),
      ...(hasMultiTriggers && triggerStates && Object.keys(triggerStates).length > 0 ? { triggerStates } : {}),
      filter: parseJsonSafe<SignalFilterConfig>(row.filter_json, {}),
      governor: normalizeGovernor(parseJsonSafe<SignalGovernorConfig>(row.governor_json, {})),
      target: parseJsonSafe<SignalTargetConfig>(row.target_json, { kind: "create_matter" }),
      effectPolicy: normalizeEffectPolicy(parseJsonSafe<SignalEffectPolicy>(row.effect_policy_json, { defaultWriteMode: "stage_for_review" })),
      ...(row.runtime_provider_id ? { runtimeProviderId: row.runtime_provider_id } : {}),
      ...(row.runtime_override_json
        ? (() => {
            const parsed = parseJsonSafe<Record<string, unknown> | undefined>(row.runtime_override_json, undefined);
            return parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0
              ? { runtimeOverride: parsed }
              : {};
          })()
        : {}),
      ...(row.cursor ? { cursor: row.cursor } : {}),
      seeded: Boolean(row.seeded),
      triggerCount: Number(row.trigger_count) || 0,
      consecutiveErrors: Number(row.consecutive_errors) || 0,
      ...(row.last_polled_at != null ? { lastPolledAt: Number(row.last_polled_at) } : {}),
      ...(row.last_triggered_at != null ? { lastTriggeredAt: Number(row.last_triggered_at) } : {}),
      ...(row.last_event_title ? { lastEventTitle: row.last_event_title } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
    const token = this.revisions.get(row.id) ?? {};
    this.revisions.set(row.id, token);
    this.snapshots.set(flow, token);
    return flow;
  }

  private mapEntity(row: EntityRow): SignalEntityState {
    const status = (["active", "queued", "completed", "ignored", "suppressed"] as const).includes(row.status as SignalEntityStatus)
      ? (row.status as SignalEntityStatus)
      : "active";
    return {
      sourceId: row.source_id,
      entityKey: row.entity_key,
      ...(row.flow_id ? { flowId: row.flow_id } : {}),
      ...(row.source_kind ? { sourceKind: row.source_kind as SignalSourceKind } : {}),
      ...(row.title ? { title: row.title } : {}),
      ...(row.source_url ? { sourceUrl: row.source_url } : {}),
      lastFingerprint: row.last_fingerprint,
      ...(row.last_self_write_fingerprint ? { lastSelfWriteFingerprint: row.last_self_write_fingerprint } : {}),
      ...(row.last_self_write_at != null ? { lastSelfWriteAt: Number(row.last_self_write_at) } : {}),
      status,
      ...(row.linked_target_kind ? { linkedTargetKind: row.linked_target_kind as SignalEntityState["linkedTargetKind"] } : {}),
      ...(row.linked_target_id ? { linkedTargetId: row.linked_target_id } : {}),
      triggerCount: Number(row.trigger_count) || 0,
      firstSeenAt: Number(row.first_seen_at),
      lastSeenAt: Number(row.last_seen_at),
      ...(row.last_triggered_at != null ? { lastTriggeredAt: Number(row.last_triggered_at) } : {}),
      ...(row.origin_ref_json ? { originRef: parseJsonSafe<Record<string, unknown>>(row.origin_ref_json, {}) } : {}),
      ...(row.metadata_json ? { metadata: parseJsonSafe<Record<string, unknown>>(row.metadata_json, {}) } : {}),
    };
  }

  listFlows(filter: { orgId?: string; enabledOnly?: boolean; pluginOrgId?: string | null } = {}): SignalFlowRule[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.orgId) {
      clauses.push("(org_id = ? OR (org_id IS NULL AND id NOT LIKE 'flow:plugin:%'))");
      params.push(filter.orgId);
    }
    if (filter.pluginOrgId !== undefined) {
      clauses.push("(id NOT LIKE 'flow:plugin:%' OR org_id = ?)");
      params.push(filter.pluginOrgId);
    }
    if (filter.enabledOnly) {
      clauses.push("enabled = 1");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT * FROM signal_flow_rules ${where} ORDER BY enabled DESC, updated_at DESC`,
    ).all(...(params as [])) as FlowRow[];
    const multiIds = rows.filter((r) => Boolean(r.triggers_json)).map((r) => r.id);
    const statesByFlow = new Map<string, Record<string, SignalTriggerRuntimeState>>();
    if (multiIds.length > 0 && this.hasTriggerStatesTable()) {
      const stateRows = this.db.prepare(
        `SELECT * FROM signal_trigger_states WHERE flow_id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC`,
      ).all(JSON.stringify(multiIds)) as TriggerStateRow[];
      for (const sRow of stateRows) {
        let bucket = statesByFlow.get(sRow.flow_id);
        if (!bucket) {
          bucket = {};
          statesByFlow.set(sRow.flow_id, bucket);
        }
        bucket[sRow.trigger_id] = this.mapTriggerState(sRow);
      }
    }
    return rows.map((r) => this.mapFlow(r, statesByFlow));
  }

  getFlow(id: string): SignalFlowRule | undefined {
    const row = this.db.prepare(`SELECT * FROM signal_flow_rules WHERE id = ?`).get(id) as FlowRow | undefined;
    return row ? this.mapFlow(row) : undefined;
  }

  assertPluginFlowScope(id: string, activeOrgId: string | null): void {
    if (!id.startsWith("flow:plugin:")) return;
    const flow = this.getFlow(id);
    if (!flow?.orgId || flow.orgId !== activeOrgId) throw new Error("订阅不属于当前组织。");
  }

  findWebhookTrigger(idOrSlug: string): { flow: SignalFlowRule; trigger: SignalTriggerBinding } | undefined {
    const clean = idOrSlug.trim();
    if (!clean) return undefined;
    const direct = this.getFlow(clean);
    if (direct && !isPluginTarget(direct.target)) {
      const directHook = getSignalFlowTriggers(direct).find((t) => t.source.kind === "webhook");
      if (directHook) return { flow: direct, trigger: directHook };
    }
    const all = this.listFlows({ enabledOnly: true });
    for (const f of all) {
      if (isPluginTarget(f.target)) continue;
      const matched = getSignalFlowTriggers(f).find(
        (t) => t.source.kind === "webhook" && t.source.pathSlug?.trim() === clean,
      );
      if (matched) return { flow: f, trigger: matched };
    }
    return undefined;
  }

  findWebhookFlow(idOrSlug: string): SignalFlowRule | undefined {
    return this.findWebhookTrigger(idOrSlug)?.flow;
  }

  upsertFlow(input: SignalFlowRuleInput, now = Date.now()): SignalFlowRule {
    if (input.id?.trim().startsWith("detached:")) throw new Error("事件规则标识无效。");
    if (isPluginTarget(input.target) || input.id?.trim().startsWith("flow:plugin:")) {
      throw new Error("请使用本地插件设置管理自动化规则。");
    }
    if (input.id && this.deliveryEntry("rule", input.id.trim())) throw new Error("此规则带有本机交付授权，请在自动化中编辑。");
    return this.saveFlow(input, now);
  }

  // Only the local workspace can create a delivery grant. These settings are never
  // part of a portable flow, a template, an MCP tool argument or a sync payload.
  saveDeliveryFlow(input: SignalFlowRuleInput, revoking = false) {
    if (isPluginTarget(input.target) || input.id?.startsWith("flow:plugin:")) throw new Error("无效的交付目标。");
    if (
      input.triggers !== undefined
      && !(
        Array.isArray(input.triggers)
        && input.triggers.length === 1
        && (input.triggers[0]?.role === undefined || input.triggers[0]?.role === "primary")
        && isDeepStrictEqual(input.triggers[0]?.source, input.source)
      )
    ) {
      throw new Error("本机自动交付规则仅支持单一仓库触发源。");
    }
    if (revoking && input.id) {
      // Revoking a grant alone cannot reroute a queued event. Any accompanying
      // edit still passes through saveFlow, including its dispatch/queue guard.
      const current = this.getFlow(input.id);
      if (current) {
        const config = (r:SignalFlowRuleInput) => canonicalJsonStringify([
          r.orgId, r.projectId, r.title, r.description, r.enabled, r.source, r.triggers ?? null, r.filter, r.target,
          normalizeGovernor(r.governor), normalizeEffectPolicy(r.effectPolicy),
          r.runtimeProviderId ?? null, r.runtimeOverride ?? null,
        ]);
        if (config({...current,...input}) === config(current)) return current;
      }
    }
    return this.saveFlow(input, Date.now());
  }

  deliveryEntry<T>(kind: "job"|"rule", id: string): T | undefined {
    const row = this.db.prepare("SELECT value_json FROM signal_flow_settings WHERE key = ?")
      .get("delivery:" + kind + ":" + id) as {value_json:string}|undefined;
    return row ? JSON.parse(row.value_json) as T : undefined;
  }

  saveDeliveryEntry(kind: "job"|"rule", id: string, value: object | null) {
    const key = "delivery:" + kind + ":" + id;
    if (value === null) this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ?").run(key);
    else this.db.prepare("INSERT OR REPLACE INTO signal_flow_settings(key,value_json,updated_at) VALUES(?,?,?)")
      .run(key,JSON.stringify(value),Date.now());
  }

  deliveryJobs<T>(flowId?:string) {
    return this.db.prepare(`SELECT value_json FROM signal_flow_settings WHERE key GLOB 'delivery:job:*'
      ${flowId ? "AND json_extract(value_json,'$.flowId') = ?" : "AND json_extract(value_json,'$.status') NOT IN ('done','blocked')"}
      ORDER BY updated_at DESC`).all(...(flowId ? [flowId] : [])).map(row=>JSON.parse(String(row.value_json)) as T);
  }

  blockedDeliveryJobs<T>(message: string) {
    return this.db.prepare(`SELECT value_json FROM signal_flow_settings WHERE key GLOB 'delivery:job:*'
      AND json_extract(value_json,'$.status') = 'blocked' AND json_extract(value_json,'$.message') = ?`)
      .all(message).map(row => JSON.parse(String(row.value_json)) as T);
  }

  maintenanceTaskJob<T>(taskId: string): T | undefined {
    const row = this.db.prepare(`SELECT value_json FROM signal_flow_settings WHERE key GLOB 'delivery:job:*'
      AND json_extract(value_json,'$.issueId') IS NOT NULL
      AND (json_extract(value_json,'$.taskId') = ? OR json_extract(value_json,'$.stepTaskId') = ?)
      LIMIT 1`).get(taskId, taskId) as { value_json: string } | undefined;
    return row ? JSON.parse(row.value_json) as T : undefined;
  }

  upsertPluginActionFlow(input: SignalFlowRuleInput, now = Date.now()): SignalFlowRule {
    validatePluginFlow(input);
    return this.saveFlow(input, now);
  }

  private checkImportedFlow(input: SignalFlowRuleInput, enabling: boolean) {
    const binding = input.filter?.packBinding;
    if (!binding) return;
    if (!binding.pending || enabling) checkPortableBinding(input);
    if (!enabling) return;
    const duplicate = this.listFlows({ orgId: input.orgId, enabledOnly: true }).some(other =>
      other.id !== input.id && other.filter.packBinding?.lineage === binding.lineage
      && input.source.kind === other.source.kind && portableSourceKey(input.source) === portableSourceKey(other.source));
    if (duplicate) throw new Error("同一套装的规则已在此来源运行。请先暂停原规则，或选择其他来源。");
  }

  assertCanRevise(id: string): void {
    // A waiting batch is addressed to the original partner, tool or account.
    // Pausing the rule and ignoring individual objects are still supported.
    if (this.dispatching.has(id)) throw new Error("事件正在派发，请稍后再保存。");
    if (this.db.prepare("SELECT 1 FROM signal_flow_pending_batches WHERE flow_id = ? LIMIT 1").get(id)
      || this.db.prepare("SELECT 1 FROM signal_entity_states WHERE source_id = ? AND status = 'queued' LIMIT 1").get(id)) {
      throw new Error("还有聚合或排队的事件。请等本批处理完成，或在来源记录中忽略不再需要的排队对象，再修改规则。");
    }
  }

  private saveFlow(input: SignalFlowRuleInput, now: number): SignalFlowRule {
    const existing = input.id?.trim() ? this.getFlow(input.id.trim()) : undefined;
    const id = existing?.id ?? input.id?.trim() ?? `flow:${randomUUID()}`;
    const title = input.title.trim() || "未命名连线流";
    const description = input.description?.trim() || null;
    const orgId = input.orgId !== undefined ? (input.orgId?.trim() || null) : (existing?.orgId ?? null);
    const projectId = input.projectId !== undefined ? (input.projectId?.trim() || null) : (existing?.projectId ?? null);
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing ? (existing.enabled ? 1 : 0) : 1);
    const { source: effectiveSource, triggers: normalizedTriggers, persistTriggers } = normalizeFlowTriggersInput(
      input.source,
      input.triggers,
      existing,
    );
    const triggersJson = persistTriggers ? JSON.stringify(normalizedTriggers) : null;
    const plugin = isPluginTarget(input.target);
    if (plugin && normalizedTriggers.length !== 1) {
      throw new Error("插件动作仅支持单一受信任业务事件源，禁止配置多触发源。");
    }
    const filter = { ...(input.filter ?? existing?.filter ?? {}) };
    const binding = existing?.filter.packBinding;
    if (binding) {
      if (binding.pending && enabled) throw new Error("请先配置并保存事件，再手动开启。");
      filter.packBinding = { ...binding, pending: binding.pending && filter.packBinding?.pending !== false };
    }
    const normalizedInput: SignalFlowRuleInput = {
      ...input,
      id,
      orgId: orgId ?? undefined,
      projectId,
      source: effectiveSource,
      ...(persistTriggers ? { triggers: normalizedTriggers } : { triggers: undefined }),
      filter,
    };
    this.checkImportedFlow(normalizedInput, !!enabled);
    const governor = normalizeGovernor(input.governor ?? existing?.governor);
    const effectPolicy = normalizeEffectPolicy(input.effectPolicy ?? existing?.effectPolicy);
    const runtimeProviderId = input.runtimeProviderId !== undefined
      ? (input.runtimeProviderId?.trim() || null)
      : (existing?.runtimeProviderId ?? null);
    const rawRuntimeOverride = input.runtimeOverride !== undefined
      ? input.runtimeOverride
      : existing?.runtimeOverride;
    const runtimeOverrideJson = rawRuntimeOverride && typeof rawRuntimeOverride === "object" && !Array.isArray(rawRuntimeOverride) && Object.keys(rawRuntimeOverride).length > 0
      ? JSON.stringify(rawRuntimeOverride)
      : null;
    const hasTriggerStates = this.hasTriggerStatesTable();
    const isPushOnly = (kind: SignalSourceKind) => kind === "connector_event" || kind === "webhook";

    if (existing) {
      if (plugin !== isPluginTarget(existing.target)) throw new Error("请使用本地插件设置管理自动化规则。");
      if (!plugin) this.assertCanRevise(id);
      const changeScope = !plugin && scopeChanged(existing, normalizedInput);
      const reseed = needsSignalBaseline(existing, normalizedInput);
      const pluginChanged = isPluginTarget(input.target) && isPluginTarget(existing.target) &&
        (!isDeepStrictEqual(input.target.plugin.filters,existing.target.plugin.filters)
          || !isDeepStrictEqual(input.target.paramsTemplate,existing.target.paramsTemplate)
          || !isDeepStrictEqual(effectiveSource, existing.source));
      const existingTriggersList = getSignalFlowTriggers(existing);
      const existingTriggersById = new Map(existingTriggersList.map((t) => [t.id, t]));
      const existingStates = this.listTriggerStates(id);

      const triggerPlans = normalizedTriggers.map((trg, idx) => {
        const prevTrg = existingTriggersById.get(trg.id)
          ?? (idx === 0 ? (existingTriggersById.get("primary") ?? existingTriggersList[0]) : undefined);
        const prevState = existingStates[trg.id]
          ?? (idx === 0 && prevTrg ? existingStates[prevTrg.id] : undefined)
          ?? (idx === 0
            ? {
                triggerId: trg.id,
                cursor: existing.cursor,
                seeded: existing.seeded,
                triggerCount: existing.triggerCount,
                consecutiveErrors: existing.consecutiveErrors,
                lastPolledAt: existing.lastPolledAt,
                lastTriggeredAt: existing.lastTriggeredAt,
                lastError: existing.lastError,
              }
            : undefined);
        const trgScopeChanged = Boolean(prevTrg && signalSourceIdentity(prevTrg.source) !== signalSourceIdentity(trg.source));
        const trgReseed = prevTrg
          ? needsTriggerBaseline(prevTrg.source, existing.filter, prevState?.cursor, trg.source, filter, input.target)
          : false;
        const trgSeeded = prevTrg && prevState?.seeded && !trgReseed && !trgScopeChanged && !changeScope && !pluginChanged ? 1 : 0;
        const trgCursor = (changeScope || trgScopeChanged || pluginChanged) ? null : (prevState?.cursor ?? null);
        const trgResetErrors = Boolean(enabled && (trgReseed || trgScopeChanged || (plugin && (!existing.enabled || pluginChanged))));
        return {
          trg,
          prevState,
          trgReseed,
          trgScopeChanged,
          trgSeeded,
          trgCursor,
          trgResetErrors,
        };
      });

      const primaryPlan = triggerPlans[0]!;
      const seeded = persistTriggers
        ? (triggerPlans.every((p) => isPushOnly(p.trg.source.kind) || p.trgSeeded === 1) ? 1 : 0)
        : (existing.seeded && !reseed && !changeScope && !pluginChanged ? 1 : 0);
      const cursor = (changeScope || pluginChanged || primaryPlan.trgScopeChanged)
        ? null
        : primaryPlan.trgCursor;
      const resume = enabled && (reseed || triggerPlans.some((p) => p.trgResetErrors) || (plugin && (!existing.enabled || pluginChanged))) ? 1 : 0;

      this.db.exec("SAVEPOINT revise_signal_flow");
      try {
        if (changeScope) {
          // Keep the old namespace out of the current source ledger. If the user later
          // restores that source, its ignores and task links return, without replaying.
          const move = this.db.prepare(`UPDATE signal_entity_states SET source_id = ?, flow_id = ?
            WHERE source_id = ? AND (flow_id = ? OR flow_id IS NULL)`);
          move.run(archivedScope(id, existing.orgId, existing.projectId, existing.source), id, id, id);
          move.run(id, id, archivedScope(id, orgId, projectId, effectiveSource), id);
        }

        // Remove stale per-trigger baseline markers & runtime state rows for removed or renamed triggers
        const activeTriggerIds = new Set(normalizedTriggers.map((t) => t.id));
        for (const prevTrg of existingTriggersList) {
          if (!activeTriggerIds.has(prevTrg.id)) {
            this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ?").run(baselineSetting(id, prevTrg.id));
            if (hasTriggerStates) {
              this.db.prepare("DELETE FROM signal_trigger_states WHERE flow_id = ? AND trigger_id = ?").run(id, prevTrg.id);
            }
          }
        }
        if (primaryPlan.trg.id !== "primary") {
          this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ?").run(baselineSetting(id));
        }

        for (let idx = 0; idx < triggerPlans.length; idx += 1) {
          const plan = triggerPlans[idx]!;
          const needsBaselineMark = idx === 0 ? (reseed || plan.trgReseed) : plan.trgReseed;
          if (needsBaselineMark) {
            this.db.prepare("INSERT OR REPLACE INTO signal_flow_settings(key,value_json,updated_at) VALUES (?, 'true', ?)")
              .run(baselineSetting(id, plan.trg.id), now);
          } else if (plan.trgScopeChanged || changeScope) {
            this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ?").run(baselineSetting(id, plan.trg.id));
          }
          if (hasTriggerStates) {
            this.db.prepare(`
              INSERT INTO signal_trigger_states (
                flow_id, trigger_id, source_identity, cursor, seeded,
                trigger_count, consecutive_errors, last_polled_at, last_triggered_at, last_error, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(flow_id, trigger_id) DO UPDATE SET
                source_identity = excluded.source_identity,
                cursor = excluded.cursor,
                seeded = excluded.seeded,
                consecutive_errors = CASE WHEN ? THEN 0 ELSE signal_trigger_states.consecutive_errors END,
                last_error = CASE WHEN ? THEN NULL ELSE signal_trigger_states.last_error END,
                updated_at = excluded.updated_at
            `).run(
              id,
              plan.trg.id,
              signalSourceIdentity(plan.trg.source),
              plan.trgCursor,
              plan.trgSeeded,
              plan.prevState?.triggerCount ?? 0,
              plan.trgResetErrors ? 0 : (plan.prevState?.consecutiveErrors ?? 0),
              plan.prevState?.lastPolledAt ?? null,
              plan.prevState?.lastTriggeredAt ?? null,
              plan.trgResetErrors ? null : (plan.prevState?.lastError ?? null),
              now,
              plan.trgResetErrors ? 1 : 0,
              plan.trgResetErrors ? 1 : 0,
            );
          }
        }

        this.db.prepare(`
          UPDATE signal_flow_rules
          SET org_id = ?, project_id = ?, title = ?, description = ?, enabled = ?,
              source_json = ?, triggers_json = ?, filter_json = ?, governor_json = ?, target_json = ?, effect_policy_json = ?,
              runtime_provider_id = ?, runtime_override_json = ?,
              cursor = ?, seeded = ?, updated_at = ?,
              consecutive_errors = CASE WHEN ? THEN 0 ELSE consecutive_errors END,
              last_error = CASE WHEN ? THEN NULL ELSE last_error END
          WHERE id = ?
        `).run(
          orgId,
          projectId,
          title,
          description,
          enabled,
          JSON.stringify(effectiveSource),
          triggersJson,
          JSON.stringify(filter),
          JSON.stringify(governor),
          JSON.stringify(input.target),
          JSON.stringify(effectPolicy),
          runtimeProviderId,
          runtimeOverrideJson,
          cursor,
          seeded,
          now,
          resume,
          resume,
          id,
        );
        this.db.exec("RELEASE SAVEPOINT revise_signal_flow");
      } catch (err) {
        this.db.exec("ROLLBACK TO SAVEPOINT revise_signal_flow; RELEASE SAVEPOINT revise_signal_flow");
        throw err;
      }
    } else {
      this.db.prepare(`
        INSERT INTO signal_flow_rules (
          id, org_id, project_id, title, description, enabled,
          source_json, triggers_json, filter_json, governor_json, target_json, effect_policy_json,
          runtime_provider_id, runtime_override_json,
          cursor, seeded, trigger_count, consecutive_errors, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?)
      `).run(
        id,
        orgId,
        projectId,
        title,
        description,
        enabled,
        JSON.stringify(effectiveSource),
        triggersJson,
        JSON.stringify(filter),
        JSON.stringify(governor),
        JSON.stringify(input.target),
        JSON.stringify(effectPolicy),
        runtimeProviderId,
        runtimeOverrideJson,
        now,
        now,
      );
      if (hasTriggerStates) {
        const insertState = this.db.prepare(`
          INSERT OR REPLACE INTO signal_trigger_states (
            flow_id, trigger_id, source_identity, cursor, seeded,
            trigger_count, consecutive_errors, last_polled_at, last_triggered_at, last_error, updated_at
          ) VALUES (?, ?, ?, NULL, 0, 0, 0, NULL, NULL, NULL, ?)
        `);
        for (const trg of normalizedTriggers) {
          insertState.run(id, trg.id, signalSourceIdentity(trg.source), now);
        }
      }
    }
    this.revisions.delete(id);
    return this.getFlow(id)!;
  }

  setFlowEnabled(id: string, enabled: boolean, now = Date.now()): SignalFlowRule {
    const existing = this.getFlow(id);
    if (!existing) throw new Error(`未找到连线流规则：${id}`);
    if (enabled && this.deliveryEntry("rule", id)) throw new Error("请在本机重新确认自动交付规则。");
    if (enabled) this.checkImportedFlow(existing, true);
    if (enabled && isPluginTarget(existing.target)) throw new Error("请使用本地插件设置重新授权自动化规则。");
    this.db.prepare(`
      UPDATE signal_flow_rules
      SET enabled = ?, consecutive_errors = CASE WHEN ? = 1 THEN 0 ELSE consecutive_errors END, updated_at = ?
      WHERE id = ?
    `).run(enabled ? 1 : 0, enabled ? 1 : 0, now, id);
    if (enabled && this.hasTriggerStatesTable()) {
      this.db.prepare(`
        UPDATE signal_trigger_states
        SET consecutive_errors = 0, updated_at = ?
        WHERE flow_id = ?
      `).run(now, id);
    }
    if (enabled !== existing.enabled) this.revisions.delete(id);
    return this.getFlow(id)!;
  }

  deleteFlow(id: string): { id: string } {
    this.revisions.delete(id);
    this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ? OR key LIKE ?").run(
      baselineSetting(id),
      `${baselineSetting(id)}:%`,
    );
    this.saveDeliveryEntry("rule",id,null);
    this.db.prepare("DELETE FROM signal_flow_settings WHERE key GLOB 'delivery:job:*' AND json_extract(value_json,'$.flowId') = ?").run(id);
    if (this.hasTriggerStatesTable()) {
      this.db.prepare(`DELETE FROM signal_trigger_states WHERE flow_id = ?`).run(id);
    }
    this.db.prepare(`DELETE FROM signal_flow_pending_batches WHERE flow_id = ?`).run(id);
    this.db.prepare(`DELETE FROM signal_flow_runs WHERE flow_id = ?`).run(id);
    this.db.prepare(`DELETE FROM signal_entity_states WHERE flow_id = ?`).run(id);
    this.db.prepare(`DELETE FROM signal_flow_rules WHERE id = ?`).run(id);
    return { id };
  }

  recordTriggerPollState(
    flowId: string,
    triggerId: string,
    patch: {
      polledAt: number;
      sourceIdentity?: string;
      cursor?: string | null;
      seeded?: boolean;
      error?: string | null;
      incrementTrigger?: number;
      lastTriggeredAt?: number;
      lastEventTitle?: string;
    },
  ): void {
    const existing = this.getFlow(flowId);
    if (!existing) return;
    const triggers = getSignalFlowTriggers(existing);
    const primaryId = triggers[0]?.id ?? "primary";
    const resolvedTriggerId = triggerId.trim() || primaryId;
    const isMulti = triggers.length > 1;
    const isPrimary = resolvedTriggerId === primaryId || resolvedTriggerId === "primary";

    const prevTriggerState = this.getTriggerState(flowId, resolvedTriggerId);
    const prevConsecutiveErrors = prevTriggerState
      ? prevTriggerState.consecutiveErrors
      : (isPrimary ? existing.consecutiveErrors : 0);
    const prevTriggerCount = prevTriggerState
      ? prevTriggerState.triggerCount
      : (isPrimary ? existing.triggerCount : 0);
    const prevCursor = prevTriggerState
      ? (prevTriggerState.cursor ?? null)
      : (isPrimary ? (existing.cursor ?? null) : null);
    const prevSeeded = prevTriggerState
      ? prevTriggerState.seeded
      : (isPrimary ? existing.seeded : false);

    const nextTrgConsecutiveErrors = patch.error ? prevConsecutiveErrors + 1 : 0;
    const nextTrgTriggerCount = prevTriggerCount + (patch.incrementTrigger ?? 0);
    const nextTrgCursor = patch.cursor === undefined ? prevCursor : patch.cursor;
    const nextTrgSeeded = patch.seeded !== undefined ? (patch.seeded ? 1 : 0) : (prevSeeded ? 1 : 0);

    if (this.hasTriggerStatesTable()) {
      const matchedTrigger = triggers.find((t) => t.id === resolvedTriggerId);
      const identity = patch.sourceIdentity ?? (matchedTrigger ? signalSourceIdentity(matchedTrigger.source) : null);
      this.db.prepare(`
        INSERT INTO signal_trigger_states (
          flow_id, trigger_id, source_identity, cursor, seeded,
          trigger_count, consecutive_errors, last_polled_at, last_triggered_at, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(flow_id, trigger_id) DO UPDATE SET
          source_identity = COALESCE(excluded.source_identity, signal_trigger_states.source_identity),
          cursor = excluded.cursor,
          seeded = excluded.seeded,
          trigger_count = excluded.trigger_count,
          consecutive_errors = excluded.consecutive_errors,
          last_polled_at = excluded.last_polled_at,
          last_triggered_at = COALESCE(excluded.last_triggered_at, signal_trigger_states.last_triggered_at),
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `).run(
        flowId,
        resolvedTriggerId,
        identity,
        nextTrgCursor,
        nextTrgSeeded,
        nextTrgTriggerCount,
        nextTrgConsecutiveErrors,
        patch.polledAt,
        patch.lastTriggeredAt ?? null,
        patch.error ?? null,
        patch.polledAt,
      );
    }

    if (patch.seeded) {
      this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ?").run(baselineSetting(flowId, resolvedTriggerId));
    }

    const nextFlowTriggerCount = existing.triggerCount + (patch.incrementTrigger ?? 0);
    const nextFlowCursor = isPrimary ? nextTrgCursor : (existing.cursor ?? null);

    let nextFlowSeeded = nextTrgSeeded;
    let nextFlowConsecutiveErrors = patch.error ? existing.consecutiveErrors + 1 : 0;
    let nextFlowError: string | null = patch.error ?? null;

    if (isMulti && this.hasTriggerStatesTable()) {
      const states = this.listTriggerStates(flowId);
      const pullTriggers = triggers.filter((t) => t.source.kind !== "connector_event" && t.source.kind !== "webhook");
      nextFlowSeeded = pullTriggers.length === 0 || pullTriggers.every((t) => Boolean(states[t.id]?.seeded)) ? 1 : 0;
      const errStates = Object.values(states).filter((s) => s.consecutiveErrors > 0);
      nextFlowConsecutiveErrors = errStates.reduce((max, s) => Math.max(max, s.consecutiveErrors), 0);
      nextFlowError = patch.error
        ?? (errStates.length > 0 ? (errStates[0]?.lastError ?? null) : null);
      if (nextFlowSeeded === 1) {
        this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ?").run(baselineSetting(flowId));
      }
    }

    this.db.prepare(`
      UPDATE signal_flow_rules
      SET last_polled_at = ?,
          cursor = ?,
          seeded = ?,
          last_error = ?,
          consecutive_errors = ?,
          trigger_count = ?,
          last_triggered_at = COALESCE(?, last_triggered_at),
          last_event_title = COALESCE(?, last_event_title),
          updated_at = ?
      WHERE id = ?
    `).run(
      patch.polledAt,
      nextFlowCursor,
      nextFlowSeeded,
      nextFlowError,
      nextFlowConsecutiveErrors,
      nextFlowTriggerCount,
      patch.lastTriggeredAt ?? null,
      patch.lastEventTitle ?? null,
      patch.polledAt,
      flowId,
    );
  }

  recordPollState(
    flowId: string,
    patch: {
      polledAt: number;
      cursor?: string | null;
      seeded?: boolean;
      error?: string | null;
      incrementTrigger?: number;
      lastTriggeredAt?: number;
      lastEventTitle?: string;
    },
  ): void {
    const existing = this.getFlow(flowId);
    if (!existing) return;
    const primaryId = getSignalFlowTriggers(existing)[0]?.id ?? "primary";
    this.recordTriggerPollState(flowId, primaryId, patch);
  }

  getEntityState(sourceId: string, entityKey: string): SignalEntityState | undefined {
    const row = this.db.prepare(
      `SELECT * FROM signal_entity_states WHERE source_id = ? AND entity_key = ?`,
    ).get(sourceId, entityKey) as EntityRow | undefined;
    return row ? this.mapEntity(row) : undefined;
  }

  findEntityByLinkedTarget(
    linkedTargetKind: NonNullable<SignalEntityState["linkedTargetKind"]>,
    linkedTargetId: string,
    preferBatchOrigin = false,
  ): SignalEntityState | undefined {
    // A batch links to the same task as each member. Only the user-facing
    // origin prefers the complete batch over the last member acknowledged.
    const order = preferBatchOrigin
      ? "(instr(entity_key, 'batch:' || source_id || ':') = 1 AND title LIKE '% · 合并处理 % 条记录') DESC, "
      : "";
    const row = this.db.prepare(
      `SELECT * FROM signal_entity_states WHERE linked_target_kind = ? AND linked_target_id = ? AND source_id NOT LIKE 'detached:%' ORDER BY ${order}last_seen_at DESC LIMIT 1`,
    ).get(linkedTargetKind, linkedTargetId) as EntityRow | undefined;
    return row ? this.mapEntity(row) : undefined;
  }

  findEntitiesByLinkedTargets(
    linkedTargetKind: NonNullable<SignalEntityState["linkedTargetKind"]>,
    linkedTargetIds: readonly string[],
    preferBatchOrigin = false,
  ): Map<string, SignalEntityState> {
    const result = new Map<string, SignalEntityState>();
    if (!linkedTargetIds.length) return result;
    const order = preferBatchOrigin
      ? "(instr(entity_key, 'batch:' || source_id || ':') = 1 AND title LIKE '% · 合并处理 % 条记录') DESC, "
      : "";
    const rows = this.db.prepare(
      `SELECT * FROM signal_entity_states
       WHERE linked_target_kind = ?
         AND linked_target_id IN (SELECT value FROM json_each(?))
         AND source_id NOT LIKE 'detached:%'
       ORDER BY linked_target_id, ${order}last_seen_at DESC`,
    ).all(linkedTargetKind, JSON.stringify([...new Set(linkedTargetIds)])) as EntityRow[];
    for (const row of rows) {
      if (row.linked_target_id && !result.has(row.linked_target_id)) {
        result.set(row.linked_target_id, this.mapEntity(row));
      }
    }
    return result;
  }

  assertPluginEntityScope(sourceId: string, entityKey: string, orgId: string | null): void {
    const id = this.getEntityState(sourceId, entityKey)?.flowId;
    if (id) this.assertPluginFlowScope(id, orgId);
  }

  listEntityStates(filter: {
    pluginOrgId?: string | null;
    flowId?: string;
    sourceId?: string;
    status?: SignalEntityStatus;
    limit?: number;
  } = {}): SignalEntityState[] {
    const clauses: string[] = ["source_id NOT LIKE 'detached:%'"];
    const params: unknown[] = [];
    if (filter.pluginOrgId !== undefined) {
      clauses.push(`(flow_id IS NULL OR flow_id NOT LIKE 'flow:plugin:%' OR
        flow_id IN (SELECT id FROM signal_flow_rules WHERE org_id = ?))`);
      params.push(filter.pluginOrgId);
    }
    if (filter.flowId) {
      clauses.push("flow_id = ?");
      params.push(filter.flowId);
    }
    if (filter.sourceId) {
      clauses.push("source_id = ?");
      params.push(filter.sourceId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const rows = this.db.prepare(
      `SELECT * FROM signal_entity_states ${where} ORDER BY last_seen_at DESC LIMIT ?`,
    ).all(...(params as []), limit) as EntityRow[];
    return rows.map((r) => this.mapEntity(r));
  }

  upsertEntityState(input: {
    sourceId: string;
    entityKey: string;
    flowId?: string;
    sourceKind?: SignalSourceKind;
    title?: string;
    sourceUrl?: string;
    fingerprint: string;
    status?: SignalEntityStatus;
    linkedTargetKind?: SignalEntityState["linkedTargetKind"];
    linkedTargetId?: string;
    incrementTrigger?: boolean;
    originRef?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    at?: number;
  }): SignalEntityState {
    const now = input.at ?? Date.now();
    const existing = this.getEntityState(input.sourceId, input.entityKey);
    if (existing) {
      // An asynchronous delivery can finish after the user has muted this object.
      // Update its receipt and task link, but only an explicit status change may re-enable it.
      const nextStatus = existing.status === "ignored" || existing.status === "suppressed"
        ? existing.status : input.status ?? existing.status;
      const nextLinkedKind = input.linkedTargetKind ?? existing.linkedTargetKind ?? null;
      const nextLinkedId = input.linkedTargetId ?? existing.linkedTargetId ?? null;
      const nextTriggerCount = existing.triggerCount + (input.incrementTrigger ? 1 : 0);
      const nextLastTriggered = input.incrementTrigger ? now : (existing.lastTriggeredAt ?? null);
      this.db.prepare(`
        UPDATE signal_entity_states
        SET flow_id = COALESCE(?, flow_id),
            source_kind = COALESCE(?, source_kind),
            title = COALESCE(?, title),
            source_url = COALESCE(?, source_url),
            last_fingerprint = ?,
            status = ?,
            linked_target_kind = ?,
            linked_target_id = ?,
            trigger_count = ?,
            last_seen_at = ?,
            last_triggered_at = ?,
            origin_ref_json = COALESCE(?, origin_ref_json),
            metadata_json = COALESCE(?, metadata_json)
        WHERE source_id = ? AND entity_key = ?
      `).run(
        input.flowId ?? null,
        input.sourceKind ?? null,
        input.title ?? null,
        input.sourceUrl ?? null,
        input.fingerprint,
        nextStatus,
        nextLinkedKind,
        nextLinkedId,
        nextTriggerCount,
        now,
        nextLastTriggered,
        input.originRef ? JSON.stringify(input.originRef) : null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.sourceId,
        input.entityKey,
      );
    } else {
      this.db.prepare(`
        INSERT INTO signal_entity_states (
          source_id, entity_key, flow_id, source_kind, title, source_url,
          last_fingerprint, status, linked_target_kind, linked_target_id,
          trigger_count, first_seen_at, last_seen_at, last_triggered_at,
          origin_ref_json, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.sourceId,
        input.entityKey,
        input.flowId ?? null,
        input.sourceKind ?? null,
        input.title ?? null,
        input.sourceUrl ?? null,
        input.fingerprint,
        input.status ?? "active",
        input.linkedTargetKind ?? null,
        input.linkedTargetId ?? null,
        input.incrementTrigger ? 1 : 0,
        now,
        now,
        input.incrementTrigger ? now : null,
        input.originRef ? JSON.stringify(input.originRef) : null,
        input.metadata ? JSON.stringify(input.metadata) : null,
      );
    }
    return this.getEntityState(input.sourceId, input.entityKey)!;
  }

  setEntityStatus(
    sourceId: string,
    entityKey: string,
    status: SignalEntityStatus,
    at = Date.now(),
  ): SignalEntityState | undefined {
    const existing = this.getEntityState(sourceId, entityKey);
    if (!existing) return undefined;
    // Explicitly ignoring an item also cancels its pending batch membership. Leaving
    // it queued would replay it after a quick re-follow and keep a paused rule locked.
    if (existing.status === "queued" && (status === "ignored" || status === "suppressed")) {
      this.db.prepare("DELETE FROM signal_flow_pending_batches WHERE flow_id = ? AND entity_key = ?").run(sourceId, entityKey);
    }
    this.db.prepare(`
      UPDATE signal_entity_states
      SET status = ?, last_seen_at = ?
      WHERE source_id = ? AND entity_key = ?
    `).run(status, at, sourceId, entityKey);
    return this.getEntityState(sourceId, entityKey);
  }

  resetEntityState(sourceId: string, entityKey: string): boolean {
    const res = this.db.prepare(
      `DELETE FROM signal_entity_states WHERE source_id = ? AND entity_key = ?`,
    ).run(sourceId, entityKey);
    return Number(res.changes) > 0;
  }

  recordSelfWrite(
    sourceId: string,
    entityKey: string,
    fingerprint: string,
    at = Date.now(),
  ): void {
    const existing = this.getEntityState(sourceId, entityKey);
    if (existing) {
      this.db.prepare(`
        UPDATE signal_entity_states
        SET last_self_write_fingerprint = ?, last_self_write_at = ?, last_seen_at = ?
        WHERE source_id = ? AND entity_key = ?
      `).run(fingerprint, at, at, sourceId, entityKey);
    } else {
      this.db.prepare(`
        INSERT INTO signal_entity_states (
          source_id, entity_key, last_fingerprint, last_self_write_fingerprint, last_self_write_at,
          status, trigger_count, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, 'completed', 0, ?, ?)
      `).run(sourceId, entityKey, fingerprint, fingerprint, at, at, at);
    }
  }

  recordFlowRun(input: Omit<SignalFlowRunRecord, "id" | "createdAt"> & { createdAt?: number }): SignalFlowRunRecord {
    const id = `flr:${randomUUID()}`;
    const createdAt = input.createdAt ?? Date.now();
    this.db.prepare(`
      INSERT INTO signal_flow_runs (
        id, flow_id, signal_entity_key, signal_title, outcome, target_kind, target_id, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.flowId,
      input.signalEntityKey ?? null,
      input.signalTitle ?? null,
      input.outcome,
      input.targetKind ?? null,
      input.targetId ?? null,
      input.summary,
      createdAt,
    );
    // Keep all dispatches that still count towards today's limit. A burst
    // of queued items must not evict them from the last 300 activity rows.
    const midnight = new Date(createdAt).setHours(0, 0, 0, 0);
    this.db.prepare(`
      DELETE FROM signal_flow_runs
      WHERE flow_id = ? AND (created_at < ? OR outcome NOT IN ('dispatched', 'updated_linked'))
        AND id NOT IN (
          SELECT id FROM signal_flow_runs WHERE flow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 300
        )
    `).run(input.flowId, midnight, input.flowId);
    return {
      id,
      flowId: input.flowId,
      ...(input.signalEntityKey ? { signalEntityKey: input.signalEntityKey } : {}),
      ...(input.signalTitle ? { signalTitle: input.signalTitle } : {}),
      outcome: input.outcome,
      ...(input.targetKind ? { targetKind: input.targetKind } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {}),
      summary: input.summary,
      createdAt,
    };
  }

  listFlowRuns(flowId: string, limit = 40): SignalFlowRunRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db.prepare(
      `SELECT * FROM signal_flow_runs WHERE flow_id = ? ORDER BY created_at DESC LIMIT ?`,
    ).all(flowId, safeLimit) as RunRow[];
    return rows.map((r) => ({
      id: r.id,
      flowId: r.flow_id,
      ...(r.signal_entity_key ? { signalEntityKey: r.signal_entity_key } : {}),
      ...(r.signal_title ? { signalTitle: r.signal_title } : {}),
      outcome: r.outcome as SignalFlowRunRecord["outcome"],
      ...(r.target_kind ? { targetKind: r.target_kind as SignalTargetConfig["kind"] } : {}),
      ...(r.target_id ? { targetId: r.target_id } : {}),
      summary: r.summary,
      createdAt: Number(r.created_at),
    }));
  }

  countDispatchedSince(flowId: string, sinceMs: number): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM signal_flow_runs
      WHERE flow_id = ? AND outcome IN ('dispatched', 'updated_linked') AND created_at >= ?
    `).get(flowId, sinceMs) as { cnt?: number } | undefined;
    return Number(row?.cnt) || 0;
  }

  enqueueBatchSignal(flowId: string, entityKey: string, signal: unknown, windowSec: number, now = Date.now()): void {
    const existingEarliest = this.db.prepare(
      `SELECT MIN(flush_after) AS earliest FROM signal_flow_pending_batches
       WHERE flow_id = ? AND flush_after > ? AND flush_after < ?`,
    ).get(flowId, now, Number.MAX_SAFE_INTEGER) as { earliest?: number | null } | undefined;
    const flushAfter = typeof existingEarliest?.earliest === "number" && existingEarliest.earliest > now
      ? existingEarliest.earliest
      : now + Math.max(5, windowSec) * 1000;
    this.db.prepare(`
      INSERT INTO signal_flow_pending_batches (id, flow_id, entity_key, signal_json, created_at, flush_after)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`bat:${randomUUID()}`, flowId, entityKey, JSON.stringify(signal), now, flushAfter);
  }

  listDueBatchFlowIds(now = Date.now()): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT flow_id FROM signal_flow_pending_batches WHERE flush_after <= ?
    `).all(now) as Array<{ flow_id: string }>;
    return rows.map((r) => r.flow_id);
  }

  // Read one window at a time. A delivery keeps its rows until the target
  // acknowledges it, even after a process restart, pause or governor delay.
  pendingBatchWindow(flowId: string, until: number, limit: number): PendingBatchSignalRow[] {
    return this.db.prepare(`
      SELECT id, flow_id AS flowId, entity_key AS entityKey, signal_json AS signalJson,
        created_at AS createdAt, flush_after AS flushAfter
      FROM signal_flow_pending_batches
      WHERE flow_id = ? AND flush_after = (
        SELECT MIN(flush_after) FROM signal_flow_pending_batches WHERE flow_id = ? AND flush_after <= ?
      ) ORDER BY created_at, rowid LIMIT ?
    `).all(flowId, flowId, until, limit) as unknown as PendingBatchSignalRow[];
  }

  finishBatchRows(flowId: string, ids: string[], hold = false): void {
    // Never replay an ambiguous external write. Held rows remain visible in
    // the ledger, where users may clear them explicitly by ignoring an item.
    const action = hold ? `UPDATE signal_flow_pending_batches SET flush_after = ${Number.MAX_SAFE_INTEGER}`
      : "DELETE FROM signal_flow_pending_batches";
    this.db.prepare(`${action} WHERE flow_id = ? AND id IN (SELECT value FROM json_each(?))`)
      .run(flowId, JSON.stringify(ids));
  }

  hasPendingItem(flowId: string, entityKey: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM signal_flow_pending_batches WHERE flow_id = ? AND entity_key = ? LIMIT 1`)
      .get(flowId, entityKey);
  }

  getGlobalSettings(): SignalFlowGlobalSettings {
    const row = this.db.prepare(
      `SELECT value_json FROM signal_flow_settings WHERE key = 'global'`,
    ).get() as { value_json?: string } | undefined;
    const parsed = parseJsonSafe<Partial<SignalFlowGlobalSettings>>(row?.value_json, {});
    return {
      maxConcurrentFlowMatters: Math.max(1, Math.min(20, Math.floor(parsed.maxConcurrentFlowMatters ?? DEFAULT_SIGNAL_FLOW_GLOBAL_SETTINGS.maxConcurrentFlowMatters))),
      defaultDailyDispatchLimit: Math.max(1, Math.min(500, Math.floor(parsed.defaultDailyDispatchLimit ?? DEFAULT_SIGNAL_FLOW_GLOBAL_SETTINGS.defaultDailyDispatchLimit))),
    };
  }

  updateGlobalSettings(patch: Partial<SignalFlowGlobalSettings>, now = Date.now()): SignalFlowGlobalSettings {
    const current = this.getGlobalSettings();
    const next: SignalFlowGlobalSettings = {
      maxConcurrentFlowMatters: Math.max(1, Math.min(20, Math.floor(patch.maxConcurrentFlowMatters ?? current.maxConcurrentFlowMatters))),
      defaultDailyDispatchLimit: Math.max(1, Math.min(500, Math.floor(patch.defaultDailyDispatchLimit ?? current.defaultDailyDispatchLimit))),
    };
    this.db.prepare(`
      INSERT INTO signal_flow_settings (key, value_json, updated_at)
      VALUES ('global', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(next), now);
    return next;
  }
}
