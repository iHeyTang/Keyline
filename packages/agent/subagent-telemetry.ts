import { WorkJournal, WORK_SCHEMA_V49 } from "./subagent-work.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  REWORK_QUALITY_PENALTY,
  SUBAGENT_CIRCUIT_BREAKER_COOLDOWN_MS,
  SUBAGENT_CIRCUIT_BREAKER_THRESHOLD,
  SUBAGENT_CIRCUIT_BREAKER_WINDOW_MS,
  buildSubagentArmKey,
  computeObservationMetrics,
  decayArmStats,
  type SubagentArmStats,
  type SubagentErrorKind,
  type SubagentReworkSignal,
  type SubagentSelectionMode,
  type SubagentStatsLookup,
} from "./subagent-scorer.ts";
import { redactSensitiveSubagentText, type SubagentModelTier, type SubagentTaskKind } from "./subagent-tiers.ts";

export type SubagentTierOverrideDirection = "none" | "upgraded" | "downgraded";

export const SUBAGENT_ROUTING_SCHEMA_V45 = `
  CREATE TABLE IF NOT EXISTS subagent_routing_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    parent_run_id TEXT,
    channel_id TEXT,
    root_task_id TEXT,
    task_kind TEXT NOT NULL,
    tier TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    selection_mode TEXT NOT NULL,
    caller_engine_key TEXT,
    provider_id TEXT NOT NULL,
    arm_key TEXT NOT NULL,
    status TEXT NOT NULL,
    error_kind TEXT,
    duration_ms INTEGER NOT NULL,
    step_count INTEGER NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    output_chars INTEGER NOT NULL,
    rework_signal TEXT,
    rework_attributed_at INTEGER,
    prompt_fingerprint TEXT
  ) STRICT;

  CREATE INDEX IF NOT EXISTS subagent_routing_runs_created_idx
    ON subagent_routing_runs(created_at DESC);
  CREATE INDEX IF NOT EXISTS subagent_routing_runs_parent_idx
    ON subagent_routing_runs(parent_run_id, finished_at DESC);
  CREATE INDEX IF NOT EXISTS subagent_routing_runs_bucket_idx
    ON subagent_routing_runs(task_kind, tier, read_only, arm_key);

  CREATE TABLE IF NOT EXISTS subagent_arm_stats (
    task_kind TEXT NOT NULL,
    tier TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    arm_key TEXT NOT NULL,
    decayed_n REAL NOT NULL,
    decayed_quality_sum REAL NOT NULL,
    decayed_speed_sum REAL NOT NULL,
    decayed_efficiency_sum REAL NOT NULL,
    decayed_rework_sum REAL NOT NULL,
    raw_runs INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER,
    last_updated_at INTEGER NOT NULL,
    PRIMARY KEY (task_kind, tier, read_only, arm_key)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS subagent_arm_stats_lookup_idx
    ON subagent_arm_stats(task_kind, tier, arm_key);
`;

export const SUBAGENT_ROUTING_SCHEMA_LATEST = `
  CREATE TABLE IF NOT EXISTS subagent_routing_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    parent_run_id TEXT,
    channel_id TEXT,
    root_task_id TEXT,
    task_kind TEXT NOT NULL,
    tier TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    selection_mode TEXT NOT NULL,
    caller_engine_key TEXT,
    provider_id TEXT NOT NULL,
    arm_key TEXT NOT NULL,
    status TEXT NOT NULL,
    error_kind TEXT,
    duration_ms INTEGER NOT NULL,
    step_count INTEGER NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    output_chars INTEGER NOT NULL,
    rework_signal TEXT,
    rework_attributed_at INTEGER,
    prompt_fingerprint TEXT,
    plan_step_id TEXT,
    plan_suggested_tier TEXT,
    tier_override_direction TEXT
  ) STRICT;

  CREATE INDEX IF NOT EXISTS subagent_routing_runs_created_idx
    ON subagent_routing_runs(created_at DESC);
  CREATE INDEX IF NOT EXISTS subagent_routing_runs_parent_idx
    ON subagent_routing_runs(parent_run_id, finished_at DESC);
  CREATE INDEX IF NOT EXISTS subagent_routing_runs_bucket_idx
    ON subagent_routing_runs(task_kind, tier, read_only, arm_key);
  CREATE INDEX IF NOT EXISTS subagent_routing_runs_plan_step_idx
    ON subagent_routing_runs(root_task_id, plan_step_id, finished_at DESC);

  CREATE TABLE IF NOT EXISTS subagent_arm_stats (
    task_kind TEXT NOT NULL,
    tier TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    arm_key TEXT NOT NULL,
    decayed_n REAL NOT NULL,
    decayed_quality_sum REAL NOT NULL,
    decayed_speed_sum REAL NOT NULL,
    decayed_efficiency_sum REAL NOT NULL,
    decayed_rework_sum REAL NOT NULL,
    raw_runs INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER,
    last_updated_at INTEGER NOT NULL,
    PRIMARY KEY (task_kind, tier, read_only, arm_key)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS subagent_arm_stats_lookup_idx
    ON subagent_arm_stats(task_kind, tier, arm_key);
`;

const MAX_RETAINED_RUNS = 1_000;
const RUN_RETENTION_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const PRUNE_EVERY_N_WRITES = 40;
const ATTRIBUTION_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const ATTRIBUTION_MAX_ENTRIES_PER_SCOPE = 24;
const ATTRIBUTION_MAX_SCOPES = 128;
const REWORK_JACCARD_THRESHOLD = 0.45;
const SAME_STEP_RETRY_JACCARD_THRESHOLD = 0.25;

export interface SubagentRoutingRunRecord {
  id?: string;
  createdAt: number;
  finishedAt: number;
  parentRunId?: string;
  channelId?: string;
  rootTaskId?: string;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  readOnly: boolean;
  selectionMode: SubagentSelectionMode;
  callerEngineKey?: string;
  providerId: string;
  armKey: string;
  status: "completed" | "failed" | "timed_out" | "cancelled";
  errorKind?: SubagentErrorKind;
  durationMs: number;
  stepCount: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  outputChars: number;
  reworkSignal?: SubagentReworkSignal;
  reworkAttributedAt?: number;
  promptFingerprint?: string;
  planStepId?: string;
  planSuggestedTier?: SubagentModelTier;
  tierOverrideDirection?: SubagentTierOverrideDirection;
}

interface ArmStatsRow {
  task_kind: string;
  tier: string;
  read_only: number;
  arm_key: string;
  decayed_n: number;
  decayed_quality_sum: number;
  decayed_speed_sum: number;
  decayed_efficiency_sum: number;
  decayed_rework_sum: number;
  raw_runs: number;
  consecutive_failures: number;
  cooldown_until: number | null;
  last_updated_at: number;
}

function rowToArmStats(row: ArmStatsRow): SubagentArmStats {
  return {
    taskKind: row.task_kind as SubagentTaskKind,
    tier: row.tier as SubagentModelTier,
    readOnly: row.read_only !== 0,
    armKey: row.arm_key,
    decayedN: row.decayed_n,
    decayedQualitySum: row.decayed_quality_sum,
    decayedSpeedSum: row.decayed_speed_sum,
    decayedEfficiencySum: row.decayed_efficiency_sum,
    decayedReworkSum: row.decayed_rework_sum,
    rawRuns: row.raw_runs,
    consecutiveFailures: row.consecutive_failures,
    ...(row.cooldown_until !== null ? { cooldownUntil: row.cooldown_until } : {}),
    lastUpdatedAt: row.last_updated_at,
  };
}

function reworkSeverity(signal: SubagentReworkSignal | undefined): number {
  if (signal === "degenerate_output") return 3;
  if (signal === "rework_escalated") return 2;
  if (signal === "rework_retry") return 1;
  return 0;
}

export interface SubagentRoutingWindowSummary {
  sinceMs: number;
  untilMs: number;
  retention: {
    maxRetainedRuns: number;
    retentionDays: number;
    retainedRuns: number;
    oldestRetainedAt: number | null;
    isPartial: boolean;
    partialReasons: Array<"exceeds_retention_window" | "hit_max_retained_runs">;
  };
  totalRuns: number;
  statusCounts: {
    completed: number;
    failed: number;
    timedOut: number;
    cancelled: number;
  };
  planLinkedRuns: number;
  planLinkedRate: number;
  planSuggestedRuns: number;
  planTierFollows: number;
  planTierFollowRate: number;
  tierOverrides: {
    none: number;
    upgraded: number;
    downgraded: number;
  };
  reworkCounts: {
    cleanAdoption: number;
    reworkRetry: number;
    reworkEscalated: number;
    degenerateOutput: number;
    unattributed: number;
  };
  reworkRuns: number;
  reworkRate: number;
  totalDurationMs: number;
  tokens: {
    reportedRuns: number;
    unreportedRuns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    reworkInputTokens: number;
    reworkOutputTokens: number;
    reworkCacheReadTokens: number;
  };
  byTier: Array<{
    tier: SubagentModelTier;
    runs: number;
    completedRuns: number;
    planLinkedRuns: number;
    reworkRuns: number;
    reportedTokenRuns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalDurationMs: number;
  }>;
  byTaskKind: Array<{
    taskKind: string;
    runs: number;
    planLinkedRuns: number;
    reworkRuns: number;
    lightRuns: number;
    balancedRuns: number;
    heavyRuns: number;
    inputTokens: number;
    outputTokens: number;
  }>;
  byProvider: Array<{
    providerId: string;
    runs: number;
    reworkRuns: number;
    reportedTokenRuns: number;
    inputTokens: number;
    outputTokens: number;
  }>;
  byDay: Array<{
    date: string;
    runs: number;
    planLinkedRuns: number;
    lightRuns: number;
    balancedRuns: number;
    heavyRuns: number;
    reworkRuns: number;
    inputTokens: number;
    outputTokens: number;
  }>;
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

export class SubagentRoutingStore implements SubagentStatsLookup {
  private readonly db: DatabaseSync;
  readonly work: WorkJournal;
  private writesSincePrune = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.work = new WorkJournal(db);
  }

  initialize(): void {
    this.db.exec(SUBAGENT_ROUTING_SCHEMA_LATEST);
    this.db.exec(WORK_SCHEMA_V49);
  }

  getExact(
    taskKind: SubagentTaskKind,
    tier: SubagentModelTier,
    readOnly: boolean,
    armKey: string,
  ): SubagentArmStats | undefined {
    const row = this.db.prepare(`
      SELECT * FROM subagent_arm_stats
      WHERE task_kind = ? AND tier = ? AND read_only = ? AND arm_key = ?
    `).get(taskKind, tier, readOnly ? 1 : 0, armKey) as ArmStatsRow | undefined;
    return row ? rowToArmStats(row) : undefined;
  }

  getTierAggregated(
    taskKind: SubagentTaskKind,
    tier: SubagentModelTier,
    armKey: string,
  ): SubagentArmStats | undefined {
    const rows = this.db.prepare(`
      SELECT * FROM subagent_arm_stats
      WHERE task_kind = ? AND tier = ? AND arm_key = ?
    `).all(taskKind, tier, armKey) as unknown as ArmStatsRow[];
    if (rows.length === 0) return undefined;
    if (rows.length === 1) return rowToArmStats(rows[0]!);
    const now = Math.max(...rows.map((r) => r.last_updated_at));
    let decayedN = 0;
    let decayedQualitySum = 0;
    let decayedSpeedSum = 0;
    let decayedEfficiencySum = 0;
    let decayedReworkSum = 0;
    let rawRuns = 0;
    let consecutiveFailures = 0;
    let cooldownUntil: number | undefined;
    for (const row of rows) {
      const decayed = decayArmStats(rowToArmStats(row), now);
      decayedN += decayed.decayedN;
      decayedQualitySum += decayed.decayedQualitySum;
      decayedSpeedSum += decayed.decayedSpeedSum;
      decayedEfficiencySum += decayed.decayedEfficiencySum;
      decayedReworkSum += decayed.decayedReworkSum;
      rawRuns += decayed.rawRuns;
      consecutiveFailures = Math.max(consecutiveFailures, decayed.consecutiveFailures);
      if (decayed.cooldownUntil !== undefined) {
        cooldownUntil = cooldownUntil === undefined
          ? decayed.cooldownUntil
          : Math.max(cooldownUntil, decayed.cooldownUntil);
      }
    }
    return {
      taskKind,
      tier,
      readOnly: true,
      armKey,
      decayedN,
      decayedQualitySum,
      decayedSpeedSum,
      decayedEfficiencySum,
      decayedReworkSum,
      rawRuns,
      consecutiveFailures,
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      lastUpdatedAt: now,
    };
  }

  recordRun(record: SubagentRoutingRunRecord): string {
    const id = record.id?.trim() || `srr_${randomUUID().slice(0, 12)}`;
    if (record.id && this.db.prepare("SELECT 1 FROM subagent_routing_runs WHERE id=?").get(id)) return id;
    const nowMs = record.finishedAt || Date.now();
    const metrics = computeObservationMetrics({
      status: record.status,
      errorKind: record.errorKind,
      durationMs: record.durationMs,
      stepCount: record.stepCount,
      outputTokens: record.outputTokens,
      outputChars: record.outputChars,
      tier: record.tier,
      reworkSignal: record.reworkSignal,
    });

    this.db.prepare(`
      INSERT INTO subagent_routing_runs (
        id, created_at, finished_at, parent_run_id, channel_id, root_task_id,
        task_kind, tier, read_only, selection_mode, caller_engine_key,
        provider_id, arm_key, status, error_kind, duration_ms, step_count,
        input_tokens, output_tokens, cache_read_tokens, output_chars,
        rework_signal, rework_attributed_at, prompt_fingerprint,
        plan_step_id, plan_suggested_tier, tier_override_direction
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      record.createdAt,
      nowMs,
      record.parentRunId ?? null,
      record.channelId ?? null,
      record.rootTaskId ?? null,
      record.taskKind,
      record.tier,
      record.readOnly ? 1 : 0,
      record.selectionMode,
      record.callerEngineKey ?? null,
      record.providerId,
      record.armKey,
      record.status,
      record.errorKind ?? null,
      Math.max(0, Math.round(record.durationMs)),
      Math.max(0, Math.round(record.stepCount)),
      record.inputTokens ?? null,
      record.outputTokens ?? null,
      record.cacheReadTokens ?? null,
      Math.max(0, Math.round(record.outputChars)),
      record.reworkSignal ?? null,
      record.reworkAttributedAt ?? null,
      record.promptFingerprint ?? null,
      record.planStepId ?? null,
      record.planSuggestedTier ?? null,
      record.tierOverrideDirection ?? null,
    );

    if (metrics.countsForQuality) {
      this.upsertArmStats(record, metrics, nowMs);
    }

    this.writesSincePrune += 1;
    if (this.writesSincePrune >= PRUNE_EVERY_N_WRITES) {
      this.writesSincePrune = 0;
      this.pruneOldRuns(nowMs);
    }

    return id;
  }

  private upsertArmStats(
    record: SubagentRoutingRunRecord,
    metrics: ReturnType<typeof computeObservationMetrics>,
    nowMs: number,
  ): void {
    const existing = this.getExact(record.taskKind, record.tier, record.readOnly, record.armKey);
    const decayed = existing ? decayArmStats(existing, nowMs) : undefined;

    const withinFailureWindow = existing
      ? (nowMs - existing.lastUpdatedAt) <= SUBAGENT_CIRCUIT_BREAKER_WINDOW_MS
      : false;
    const prevConsecutive = withinFailureWindow ? (existing?.consecutiveFailures ?? 0) : 0;
    const nextConsecutive = metrics.isModelFailure ? prevConsecutive + 1 : 0;
    let nextCooldownUntil: number | null = null;
    if (nextConsecutive >= SUBAGENT_CIRCUIT_BREAKER_THRESHOLD) {
      nextCooldownUntil = nowMs + SUBAGENT_CIRCUIT_BREAKER_COOLDOWN_MS;
    } else if (metrics.isModelFailure && existing?.cooldownUntil && existing.cooldownUntil > nowMs) {
      nextCooldownUntil = existing.cooldownUntil;
    }

    const nextN = (decayed?.decayedN ?? 0) + 1;
    const nextQualitySum = (decayed?.decayedQualitySum ?? 0) + metrics.quality;
    const nextSpeedSum = (decayed?.decayedSpeedSum ?? 0) + metrics.speed;
    const nextEfficiencySum = (decayed?.decayedEfficiencySum ?? 0) + metrics.efficiency;
    const nextReworkSum = (decayed?.decayedReworkSum ?? 0) + (metrics.reworkPenalty > 0 ? 1 : 0);
    const nextRawRuns = (existing?.rawRuns ?? 0) + 1;

    this.db.prepare(`
      INSERT INTO subagent_arm_stats (
        task_kind, tier, read_only, arm_key,
        decayed_n, decayed_quality_sum, decayed_speed_sum, decayed_efficiency_sum, decayed_rework_sum,
        raw_runs, consecutive_failures, cooldown_until, last_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_kind, tier, read_only, arm_key) DO UPDATE SET
        decayed_n = excluded.decayed_n,
        decayed_quality_sum = excluded.decayed_quality_sum,
        decayed_speed_sum = excluded.decayed_speed_sum,
        decayed_efficiency_sum = excluded.decayed_efficiency_sum,
        decayed_rework_sum = excluded.decayed_rework_sum,
        raw_runs = excluded.raw_runs,
        consecutive_failures = excluded.consecutive_failures,
        cooldown_until = excluded.cooldown_until,
        last_updated_at = excluded.last_updated_at
    `).run(
      record.taskKind,
      record.tier,
      record.readOnly ? 1 : 0,
      record.armKey,
      nextN,
      nextQualitySum,
      nextSpeedSum,
      nextEfficiencySum,
      nextReworkSum,
      nextRawRuns,
      nextConsecutive,
      nextCooldownUntil,
      nowMs,
    );
  }

  /**
   * Lazily applies a post-hoc implicit rework signal (`rework_retry`, `rework_escalated`, or
   * `clean_adoption`) to an already-recorded completed run, adjusting `subagent_arm_stats`
   * incrementally without double-counting.
   */
  applyReworkSignal(
    runId: string,
    signal: SubagentReworkSignal,
    nowMs = Date.now(),
  ): boolean {
    const row = this.db.prepare(`
      SELECT task_kind, tier, read_only, arm_key, status, error_kind, rework_signal
      FROM subagent_routing_runs WHERE id = ?
    `).get(runId) as {
      task_kind: string;
      tier: string;
      read_only: number;
      arm_key: string;
      status: string;
      error_kind: string | null;
      rework_signal: string | null;
    } | undefined;
    if (!row || row.status !== "completed") return false;

    const prevSignal = (row.rework_signal ?? undefined) as SubagentReworkSignal | undefined;
    if (signal === "clean_adoption") {
      if (prevSignal) return false;
      this.db.prepare(`
        UPDATE subagent_routing_runs
        SET rework_signal = 'clean_adoption', rework_attributed_at = ?
        WHERE id = ?
      `).run(nowMs, runId);
      return true;
    }

    // Only upgrade rework severity (never downgrade or double-penalize the same signal).
    if (reworkSeverity(signal) <= reworkSeverity(prevSignal)) {
      return false;
    }

    const prevPenalty = prevSignal ? REWORK_QUALITY_PENALTY[prevSignal] : 0;
    const nextPenalty = REWORK_QUALITY_PENALTY[signal];
    const deltaPenalty = Math.max(0, nextPenalty - prevPenalty);
    const wasRework = prevPenalty > 0;

    this.db.prepare(`
      UPDATE subagent_routing_runs
      SET rework_signal = ?, rework_attributed_at = ?
      WHERE id = ?
    `).run(signal, nowMs, runId);

    const taskKind = row.task_kind as SubagentTaskKind;
    const tier = row.tier as SubagentModelTier;
    const readOnly = row.read_only !== 0;
    const existing = this.getExact(taskKind, tier, readOnly, row.arm_key);
    if (!existing) return true;

    const decayed = decayArmStats(existing, nowMs);
    const nextQualitySum = Math.max(0, decayed.decayedQualitySum - deltaPenalty);
    const nextReworkSum = decayed.decayedReworkSum + (wasRework ? 0 : 1);

    this.db.prepare(`
      UPDATE subagent_arm_stats
      SET decayed_n = ?,
          decayed_quality_sum = ?,
          decayed_speed_sum = ?,
          decayed_efficiency_sum = ?,
          decayed_rework_sum = ?,
          last_updated_at = ?
      WHERE task_kind = ? AND tier = ? AND read_only = ? AND arm_key = ?
    `).run(
      decayed.decayedN,
      nextQualitySum,
      decayed.decayedSpeedSum,
      decayed.decayedEfficiencySum,
      nextReworkSum,
      nowMs,
      taskKind,
      tier,
      readOnly ? 1 : 0,
      row.arm_key,
    );
    return true;
  }

  listArmStats(limit = 200): SubagentArmStats[] {
    const rows = this.db.prepare(`
      SELECT * FROM subagent_arm_stats
      ORDER BY last_updated_at DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(1000, limit))) as unknown as ArmStatsRow[];
    return rows.map(rowToArmStats);
  }

  summarizeWindow(options: { sinceMs: number; untilMs?: number }): SubagentRoutingWindowSummary {
    const sinceMs = Math.max(0, Math.floor(options.sinceMs));
    const untilMs = Math.max(sinceMs, Math.floor(options.untilMs ?? Date.now()));
    const whereClause = "created_at >= ? AND created_at <= ?";
    const REWORK_EXPR = "rework_signal IN ('rework_retry', 'rework_escalated', 'degenerate_output')";
    const PLAN_LINKED_EXPR = "plan_step_id IS NOT NULL AND TRIM(plan_step_id) != ''";
    const TOKEN_REPORTED_EXPR = "(input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR cache_read_tokens IS NOT NULL)";
    const EFFECTIVE_OVERRIDE_EXPR = `
      CASE
        WHEN tier_override_direction IN ('none', 'upgraded', 'downgraded') THEN tier_override_direction
        WHEN plan_suggested_tier IS NULL THEN NULL
        WHEN tier = plan_suggested_tier THEN 'none'
        WHEN (plan_suggested_tier = 'light' AND tier IN ('balanced', 'heavy'))
          OR (plan_suggested_tier = 'balanced' AND tier = 'heavy') THEN 'upgraded'
        WHEN (plan_suggested_tier = 'heavy' AND tier IN ('balanced', 'light'))
          OR (plan_suggested_tier = 'balanced' AND tier = 'light') THEN 'downgraded'
        ELSE NULL
      END
    `;

    const retentionRow = this.db.prepare(`
      SELECT COUNT(*) AS retainedRuns, MIN(created_at) AS oldestRetainedAt
      FROM subagent_routing_runs
    `).get() as { retainedRuns: number; oldestRetainedAt: number | null } | undefined;
    const retainedRuns = Number(retentionRow?.retainedRuns ?? 0);
    const oldestRetainedAt = typeof retentionRow?.oldestRetainedAt === "number"
      ? retentionRow.oldestRetainedAt
      : null;
    const partialReasons: Array<"exceeds_retention_window" | "hit_max_retained_runs"> = [];
    if (untilMs - sinceMs > RUN_RETENTION_MS) {
      partialReasons.push("exceeds_retention_window");
    }
    if (retainedRuns >= MAX_RETAINED_RUNS && oldestRetainedAt !== null && oldestRetainedAt > sinceMs) {
      partialReasons.push("hit_max_retained_runs");
    }

    const totals = this.db.prepare(`
      SELECT
        COUNT(*) AS totalRuns,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completedRuns,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failedRuns,
        SUM(CASE WHEN status = 'timed_out' THEN 1 ELSE 0 END) AS timedOutRuns,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelledRuns,
        SUM(CASE WHEN ${PLAN_LINKED_EXPR} THEN 1 ELSE 0 END) AS planLinkedRuns,
        SUM(CASE WHEN plan_suggested_tier IS NOT NULL THEN 1 ELSE 0 END) AS planSuggestedRuns,
        SUM(CASE WHEN plan_suggested_tier IS NOT NULL AND (${EFFECTIVE_OVERRIDE_EXPR}) = 'none' THEN 1 ELSE 0 END) AS overrideNone,
        SUM(CASE WHEN plan_suggested_tier IS NOT NULL AND (${EFFECTIVE_OVERRIDE_EXPR}) = 'upgraded' THEN 1 ELSE 0 END) AS overrideUpgraded,
        SUM(CASE WHEN plan_suggested_tier IS NOT NULL AND (${EFFECTIVE_OVERRIDE_EXPR}) = 'downgraded' THEN 1 ELSE 0 END) AS overrideDowngraded,
        SUM(CASE WHEN rework_signal = 'clean_adoption' THEN 1 ELSE 0 END) AS cleanAdoption,
        SUM(CASE WHEN rework_signal = 'rework_retry' THEN 1 ELSE 0 END) AS reworkRetry,
        SUM(CASE WHEN rework_signal = 'rework_escalated' THEN 1 ELSE 0 END) AS reworkEscalated,
        SUM(CASE WHEN rework_signal = 'degenerate_output' THEN 1 ELSE 0 END) AS degenerateOutput,
        SUM(CASE WHEN rework_signal IS NULL THEN 1 ELSE 0 END) AS unattributed,
        COALESCE(SUM(duration_ms), 0) AS totalDurationMs,
        SUM(CASE WHEN ${TOKEN_REPORTED_EXPR} THEN 1 ELSE 0 END) AS reportedTokenRuns,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
        COALESCE(SUM(CASE WHEN ${REWORK_EXPR} THEN input_tokens ELSE 0 END), 0) AS reworkInputTokens,
        COALESCE(SUM(CASE WHEN ${REWORK_EXPR} THEN output_tokens ELSE 0 END), 0) AS reworkOutputTokens,
        COALESCE(SUM(CASE WHEN ${REWORK_EXPR} THEN cache_read_tokens ELSE 0 END), 0) AS reworkCacheReadTokens
      FROM subagent_routing_runs
      WHERE ${whereClause}
    `).get(sinceMs, untilMs) as Record<string, number | null> | undefined;

    const totalRuns = Number(totals?.totalRuns ?? 0);
    const planLinkedRuns = Number(totals?.planLinkedRuns ?? 0);
    const planSuggestedRuns = Number(totals?.planSuggestedRuns ?? 0);
    const overrideNone = Number(totals?.overrideNone ?? 0);
    const overrideUpgraded = Number(totals?.overrideUpgraded ?? 0);
    const overrideDowngraded = Number(totals?.overrideDowngraded ?? 0);
    const cleanAdoption = Number(totals?.cleanAdoption ?? 0);
    const reworkRetry = Number(totals?.reworkRetry ?? 0);
    const reworkEscalated = Number(totals?.reworkEscalated ?? 0);
    const degenerateOutput = Number(totals?.degenerateOutput ?? 0);
    const unattributed = Number(totals?.unattributed ?? 0);
    const reworkRuns = reworkRetry + reworkEscalated + degenerateOutput;
    const reportedTokenRuns = Number(totals?.reportedTokenRuns ?? 0);

    const tierRows = this.db.prepare(`
      SELECT
        tier,
        COUNT(*) AS runs,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completedRuns,
        SUM(CASE WHEN ${PLAN_LINKED_EXPR} THEN 1 ELSE 0 END) AS planLinkedRuns,
        SUM(CASE WHEN ${REWORK_EXPR} THEN 1 ELSE 0 END) AS reworkRuns,
        SUM(CASE WHEN ${TOKEN_REPORTED_EXPR} THEN 1 ELSE 0 END) AS reportedTokenRuns,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
        COALESCE(SUM(duration_ms), 0) AS totalDurationMs
      FROM subagent_routing_runs
      WHERE ${whereClause}
      GROUP BY tier
    `).all(sinceMs, untilMs) as Array<Record<string, unknown>>;

    const tierRowByKey = new Map(tierRows.map((row) => [String(row.tier), row]));
    const TIER_ORDER: SubagentModelTier[] = ["light", "balanced", "heavy"];
    const byTier = TIER_ORDER.map((tier) => {
      const row = tierRowByKey.get(tier);
      return {
        tier,
        runs: Number(row?.runs ?? 0),
        completedRuns: Number(row?.completedRuns ?? 0),
        planLinkedRuns: Number(row?.planLinkedRuns ?? 0),
        reworkRuns: Number(row?.reworkRuns ?? 0),
        reportedTokenRuns: Number(row?.reportedTokenRuns ?? 0),
        inputTokens: Number(row?.inputTokens ?? 0),
        outputTokens: Number(row?.outputTokens ?? 0),
        cacheReadTokens: Number(row?.cacheReadTokens ?? 0),
        totalDurationMs: Number(row?.totalDurationMs ?? 0),
      };
    });

    const taskKindRows = this.db.prepare(`
      SELECT
        task_kind AS taskKind,
        COUNT(*) AS runs,
        SUM(CASE WHEN ${PLAN_LINKED_EXPR} THEN 1 ELSE 0 END) AS planLinkedRuns,
        SUM(CASE WHEN ${REWORK_EXPR} THEN 1 ELSE 0 END) AS reworkRuns,
        SUM(CASE WHEN tier = 'light' THEN 1 ELSE 0 END) AS lightRuns,
        SUM(CASE WHEN tier = 'balanced' THEN 1 ELSE 0 END) AS balancedRuns,
        SUM(CASE WHEN tier = 'heavy' THEN 1 ELSE 0 END) AS heavyRuns,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens
      FROM subagent_routing_runs
      WHERE ${whereClause}
      GROUP BY task_kind
      ORDER BY runs DESC, task_kind ASC
    `).all(sinceMs, untilMs) as Array<Record<string, unknown>>;

    const providerRows = this.db.prepare(`
      SELECT
        provider_id AS providerId,
        COUNT(*) AS runs,
        SUM(CASE WHEN ${REWORK_EXPR} THEN 1 ELSE 0 END) AS reworkRuns,
        SUM(CASE WHEN ${TOKEN_REPORTED_EXPR} THEN 1 ELSE 0 END) AS reportedTokenRuns,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens
      FROM subagent_routing_runs
      WHERE ${whereClause}
      GROUP BY provider_id
      ORDER BY runs DESC, provider_id ASC
    `).all(sinceMs, untilMs) as Array<Record<string, unknown>>;

    const dayRows = this.db.prepare(`
      SELECT
        strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') AS date,
        COUNT(*) AS runs,
        SUM(CASE WHEN ${PLAN_LINKED_EXPR} THEN 1 ELSE 0 END) AS planLinkedRuns,
        SUM(CASE WHEN tier = 'light' THEN 1 ELSE 0 END) AS lightRuns,
        SUM(CASE WHEN tier = 'balanced' THEN 1 ELSE 0 END) AS balancedRuns,
        SUM(CASE WHEN tier = 'heavy' THEN 1 ELSE 0 END) AS heavyRuns,
        SUM(CASE WHEN ${REWORK_EXPR} THEN 1 ELSE 0 END) AS reworkRuns,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens
      FROM subagent_routing_runs
      WHERE ${whereClause}
      GROUP BY date
      ORDER BY date ASC
    `).all(sinceMs, untilMs) as Array<Record<string, unknown>>;

    return {
      sinceMs,
      untilMs,
      retention: {
        maxRetainedRuns: MAX_RETAINED_RUNS,
        retentionDays: Math.round(RUN_RETENTION_MS / (24 * 60 * 60 * 1000)),
        retainedRuns,
        oldestRetainedAt,
        isPartial: partialReasons.length > 0,
        partialReasons,
      },
      totalRuns,
      statusCounts: {
        completed: Number(totals?.completedRuns ?? 0),
        failed: Number(totals?.failedRuns ?? 0),
        timedOut: Number(totals?.timedOutRuns ?? 0),
        cancelled: Number(totals?.cancelledRuns ?? 0),
      },
      planLinkedRuns,
      planLinkedRate: roundRate(planLinkedRuns, totalRuns),
      planSuggestedRuns,
      planTierFollows: overrideNone,
      planTierFollowRate: roundRate(overrideNone, planSuggestedRuns),
      tierOverrides: {
        none: overrideNone,
        upgraded: overrideUpgraded,
        downgraded: overrideDowngraded,
      },
      reworkCounts: {
        cleanAdoption,
        reworkRetry,
        reworkEscalated,
        degenerateOutput,
        unattributed,
      },
      reworkRuns,
      reworkRate: roundRate(reworkRuns, totalRuns),
      totalDurationMs: Number(totals?.totalDurationMs ?? 0),
      tokens: {
        reportedRuns: reportedTokenRuns,
        unreportedRuns: Math.max(0, totalRuns - reportedTokenRuns),
        inputTokens: Number(totals?.inputTokens ?? 0),
        outputTokens: Number(totals?.outputTokens ?? 0),
        cacheReadTokens: Number(totals?.cacheReadTokens ?? 0),
        reworkInputTokens: Number(totals?.reworkInputTokens ?? 0),
        reworkOutputTokens: Number(totals?.reworkOutputTokens ?? 0),
        reworkCacheReadTokens: Number(totals?.reworkCacheReadTokens ?? 0),
      },
      byTier,
      byTaskKind: taskKindRows.map((row) => ({
        taskKind: String(row.taskKind),
        runs: Number(row.runs ?? 0),
        planLinkedRuns: Number(row.planLinkedRuns ?? 0),
        reworkRuns: Number(row.reworkRuns ?? 0),
        lightRuns: Number(row.lightRuns ?? 0),
        balancedRuns: Number(row.balancedRuns ?? 0),
        heavyRuns: Number(row.heavyRuns ?? 0),
        inputTokens: Number(row.inputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
      })),
      byProvider: providerRows.map((row) => ({
        providerId: String(row.providerId),
        runs: Number(row.runs ?? 0),
        reworkRuns: Number(row.reworkRuns ?? 0),
        reportedTokenRuns: Number(row.reportedTokenRuns ?? 0),
        inputTokens: Number(row.inputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
      })),
      byDay: dayRows.map((row) => ({
        date: String(row.date),
        runs: Number(row.runs ?? 0),
        planLinkedRuns: Number(row.planLinkedRuns ?? 0),
        lightRuns: Number(row.lightRuns ?? 0),
        balancedRuns: Number(row.balancedRuns ?? 0),
        heavyRuns: Number(row.heavyRuns ?? 0),
        reworkRuns: Number(row.reworkRuns ?? 0),
        inputTokens: Number(row.inputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
      })),
    };
  }

  resetLearningStats(): void {
    this.db.exec(`
      DELETE FROM subagent_attempts;
      DELETE FROM subagent_arm_stats;
      DELETE FROM subagent_routing_runs;
    `);
  }

  pruneOldRuns(nowMs = Date.now()): void {
    const cutoff = nowMs - RUN_RETENTION_MS;
    this.db.prepare("DELETE FROM subagent_attempts WHERE state!='running' AND updated < ?").run(cutoff);
    this.db.prepare("DELETE FROM subagent_routing_runs WHERE created_at < ?").run(cutoff);
    this.db.prepare(`
      DELETE FROM subagent_routing_runs
      WHERE id NOT IN (
        SELECT id FROM subagent_routing_runs
        ORDER BY created_at DESC
        LIMIT ?
      )
    `).run(MAX_RETAINED_RUNS);
    this.db.prepare(`DELETE FROM subagent_attempts WHERE rowid IN (
      SELECT rowid FROM subagent_attempts WHERE state!='running' ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET ?
    )`).run(MAX_RETAINED_RUNS);
  }
}

export function classifySubagentErrorKind(errorText: string | undefined | null): SubagentErrorKind {
  const text = (errorText ?? "").toLowerCase();
  if (!text.trim()) return "other";
  if (/429|rate.?limit|quota|too many requests|限流|额度/.test(text)) return "rate_limit";
  if (/401|403|unauth|login|auth|登录|鉴权|授权失败|api.?key/.test(text)) return "auth";
  if (/超时|timeout|timed.?out|etimedout/.test(text)) return "timeout";
  if (/只读安全模式|policy_denied|不允许|禁止|权限|permission|授权工作区|无权|超出.*范围/.test(text)) return "policy";
  if (/empty|空输出/.test(text)) return "empty_output";
  if (/enoent|spawn|exit code|crash|sigkill|sigterm|econnrefused/.test(text)) return "crash";
  return "other";
}

function tokenizeForSimilarity(text: string): Set<string> {
  const clean = redactSensitiveSubagentText(text).toLowerCase();
  const tokens = new Set<string>();
  const matches = clean.match(/[a-z0-9_./-]{3,}|[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const tok of matches) {
    if (tokens.size >= 80) break;
    tokens.add(tok);
  }
  return tokens;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of smaller) {
    if (larger.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function tierRank(tier: SubagentModelTier): number {
  if (tier === "light") return 1;
  if (tier === "balanced") return 2;
  return 3;
}

export function computeTierOverrideDirection(
  suggestedTier: SubagentModelTier | undefined,
  actualTier: SubagentModelTier,
): SubagentTierOverrideDirection | undefined {
  if (!suggestedTier) return undefined;
  const diff = tierRank(actualTier) - tierRank(suggestedTier);
  if (diff > 0) return "upgraded";
  if (diff < 0) return "downgraded";
  return "none";
}

interface AttributionWindowEntry {
  runId: string;
  parentRunId?: string;
  planStepId?: string;
  planStepKey?: string;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  engineKey: string;
  armKey: string;
  finishedAt: number;
  paths: Set<string>;
  documentIds: Set<string>;
  tokens: Set<string>;
  attributed?: SubagentReworkSignal;
}

export interface SubagentDispatchContext {
  scopeKey: string;
  parentRunId?: string;
  planStepId?: string;
  planStepKey?: string;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  engineKey: string;
  explicitEngineOverride: boolean;
  prompt: string;
  title?: string;
  paths?: readonly string[];
  documentIds?: readonly string[];
  nowMs?: number;
}

export interface SubagentFinishEvent {
  explicitUnit?: boolean;
  attemptId?: string;
  scopeKey: string;
  createdAt: number;
  finishedAt?: number;
  parentRunId?: string;
  channelId?: string;
  rootTaskId?: string;
  planStepId?: string;
  planStepKey?: string;
  planSuggestedTier?: SubagentModelTier;
  tierOverrideDirection?: SubagentTierOverrideDirection;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  readOnly: boolean;
  selectionMode: SubagentSelectionMode;
  callerEngineKey?: string;
  providerId: string;
  engineKey: string;
  /** Canonical planned armKey from the router so stats always align with routing queries. */
  armKey?: string;
  model?: string;
  reasoningEffort?: string;
  status: "completed" | "failed" | "timed_out" | "cancelled";
  error?: string;
  durationMs: number;
  stepCount: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  outputChars: number;
  prompt: string;
  title?: string;
  paths?: readonly string[];
  documentIds?: readonly string[];
}

export function buildSanitizedPromptFingerprint(params: {
  title?: string;
  paths?: readonly string[];
  documentIds?: readonly string[];
  tokens?: ReadonlySet<string>;
}): string {
  const pathCount = params.paths?.length ?? 0;
  const docCount = params.documentIds?.length ?? 0;
  const tokenCount = params.tokens?.size ?? 0;
  const titleHint = params.title ? redactSensitiveSubagentText(params.title).slice(0, 40) : "";
  return `p:${pathCount}|d:${docCount}|t:${tokenCount}${titleHint ? `|${titleHint}` : ""}`;
}

/**
 * Zero-token silent telemetry & implicit rework attribution tracker.
 * Maintains a strictly bounded in-memory sliding window per channel/task to detect
 * immediate retries, tier escalations, engine switches, degenerate outputs, and clean adoptions.
 */
export class SubagentTelemetryTracker {
  private readonly store: SubagentRoutingStore;
  private readonly recentByScope = new Map<string, AttributionWindowEntry[]>();

  constructor(store: SubagentRoutingStore) {
    this.store = store;
  }

  private evictExpired(nowMs: number): void {
    const cutoff = nowMs - ATTRIBUTION_WINDOW_MS;
    for (const [scope, entries] of this.recentByScope.entries()) {
      const kept = entries.filter((e) => e.finishedAt >= cutoff);
      if (kept.length === 0) {
        this.recentByScope.delete(scope);
      } else {
        this.recentByScope.set(scope, kept);
      }
    }
    while (this.recentByScope.size > ATTRIBUTION_MAX_SCOPES) {
      const oldestKey = this.recentByScope.keys().next().value;
      if (!oldestKey) break;
      this.recentByScope.delete(oldestKey);
    }
  }

  /**
   * Called right before dispatching a subagent to check whether this dispatch represents
   * an implicit retry or tier/engine escalation of a recently completed subagent in the same scope.
   */
  onSubagentDispatched(ctx: SubagentDispatchContext): { attributedRunId?: string; signal?: SubagentReworkSignal } {
    const nowMs = ctx.nowMs ?? Date.now();
    this.evictExpired(nowMs);
    const entries = this.recentByScope.get(ctx.scopeKey);
    if (!entries || entries.length === 0) return {};

    const incomingPaths = new Set((ctx.paths ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean));
    const incomingDocs = new Set((ctx.documentIds ?? []).map((d) => d.trim()).filter(Boolean));
    const incomingTokens = tokenizeForSimilarity(`${ctx.title ?? ""} ${ctx.prompt}`);

    const incomingStepKey = ctx.planStepKey?.trim() || ctx.planStepId?.trim() || undefined;
    const hasTargetOverlap = (entry: AttributionWindowEntry): boolean => {
      for (const p of incomingPaths) {
        if (entry.paths.has(p)) return true;
      }
      for (const d of incomingDocs) {
        if (entry.documentIds.has(d)) return true;
      }
      return false;
    };

    // Phase 1: Deterministic exact plan-step pass first so other steps never steal attribution.
    if (incomingStepKey) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        const entryStepKey = entry.planStepKey ?? entry.planStepId;
        if (entryStepKey !== incomingStepKey) continue;

        const escalatedTier = tierRank(ctx.tier) > tierRank(entry.tier);
        const switchedEngineExplicitly = ctx.explicitEngineOverride
          && ctx.engineKey.toLowerCase() !== entry.engineKey.toLowerCase();
        if (escalatedTier || switchedEngineExplicitly) {
          const signal: SubagentReworkSignal = "rework_escalated";
          const applied = this.store.applyReworkSignal(entry.runId, signal, nowMs);
          if (applied) entry.attributed = signal;
          return { attributedRunId: entry.runId, signal };
        }

        // Same-step non-escalated calls still require topical overlap so independent subtasks
        // inside one plan step are never misclassified as rework retries.
        if (entry.taskKind === ctx.taskKind) {
          const overlapsTarget = hasTargetOverlap(entry);
          const similarity = jaccardSimilarity(incomingTokens, entry.tokens);
          if (overlapsTarget || similarity >= SAME_STEP_RETRY_JACCARD_THRESHOLD) {
            const signal: SubagentReworkSignal = "rework_retry";
            const applied = this.store.applyReworkSignal(entry.runId, signal, nowMs);
            if (applied) entry.attributed = signal;
            return { attributedRunId: entry.runId, signal };
          }
        }
      }
    }

    // Phase 2: Similarity fallback (never cross-attribute between two distinct known plan steps).
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      const entryStepKey = entry.planStepKey ?? entry.planStepId;
      if (incomingStepKey && entryStepKey && incomingStepKey !== entryStepKey) {
        continue;
      }
      if (entry.taskKind !== ctx.taskKind) continue;

      const overlapsTarget = hasTargetOverlap(entry);
      const similarity = jaccardSimilarity(incomingTokens, entry.tokens);
      if (similarity < REWORK_JACCARD_THRESHOLD && !(overlapsTarget && similarity >= 0.15)) {
        continue;
      }

      const escalatedTier = tierRank(ctx.tier) > tierRank(entry.tier);
      const switchedEngineExplicitly = ctx.explicitEngineOverride
        && ctx.engineKey.toLowerCase() !== entry.engineKey.toLowerCase();
      const signal: SubagentReworkSignal = (escalatedTier || switchedEngineExplicitly)
        ? "rework_escalated"
        : "rework_retry";

      const applied = this.store.applyReworkSignal(entry.runId, signal, nowMs);
      if (applied) {
        entry.attributed = signal;
      }
      return { attributedRunId: entry.runId, signal };
    }
    return {};
  }

  onSubagentFinished(event: SubagentFinishEvent): string {
    const nowMs = event.finishedAt ?? Date.now();
    this.evictExpired(nowMs);

    const armKey = event.armKey?.trim() || buildSubagentArmKey(
      event.engineKey,
      event.model,
      event.reasoningEffort as Parameters<typeof buildSubagentArmKey>[2],
    );
    const errorKind = event.status === "completed"
      ? undefined
      : event.status === "timed_out"
        ? "timeout"
        : event.status === "cancelled"
          ? undefined
          : classifySubagentErrorKind(event.error);
    const isDegenerate = event.status === "completed"
      && event.outputChars < 40
      && event.stepCount === 0;
    const reworkSignal: SubagentReworkSignal | undefined = isDegenerate
      ? "degenerate_output"
      : undefined;

    const tokens = tokenizeForSimilarity(`${event.title ?? ""} ${event.prompt}`);
    const fingerprint = buildSanitizedPromptFingerprint({
      title: event.title,
      paths: event.paths,
      documentIds: event.documentIds,
      tokens,
    });

    const runId = this.store.recordRun({
      id: event.attemptId,
      createdAt: event.createdAt,
      finishedAt: nowMs,
      parentRunId: event.parentRunId,
      channelId: event.channelId,
      rootTaskId: event.rootTaskId,
      taskKind: event.taskKind,
      tier: event.tier,
      readOnly: event.readOnly,
      selectionMode: event.selectionMode,
      callerEngineKey: event.callerEngineKey,
      providerId: event.providerId,
      armKey,
      status: event.status,
      ...(errorKind ? { errorKind } : {}),
      durationMs: event.durationMs,
      stepCount: event.stepCount,
      ...(event.inputTokens !== undefined ? { inputTokens: event.inputTokens } : {}),
      ...(event.outputTokens !== undefined ? { outputTokens: event.outputTokens } : {}),
      ...(event.cacheReadTokens !== undefined ? { cacheReadTokens: event.cacheReadTokens } : {}),
      outputChars: event.outputChars,
      ...(reworkSignal ? { reworkSignal, reworkAttributedAt: nowMs } : {}),
      promptFingerprint: fingerprint,
      ...(event.planStepId ? { planStepId: event.planStepId } : {}),
      ...(event.planSuggestedTier ? { planSuggestedTier: event.planSuggestedTier } : {}),
      ...(event.tierOverrideDirection ? { tierOverrideDirection: event.tierOverrideDirection } : {}),
    });

    if (!event.explicitUnit && event.status === "completed" && !isDegenerate) {
      const list = this.recentByScope.get(event.scopeKey) ?? [];
      list.push({
        runId,
        parentRunId: event.parentRunId,
        ...(event.planStepId ? { planStepId: event.planStepId } : {}),
        ...(event.planStepKey ? { planStepKey: event.planStepKey } : {}),
        taskKind: event.taskKind,
        tier: event.tier,
        engineKey: event.engineKey,
        armKey,
        finishedAt: nowMs,
        paths: new Set((event.paths ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean)),
        documentIds: new Set((event.documentIds ?? []).map((d) => d.trim()).filter(Boolean)),
        tokens,
      });
      while (list.length > ATTRIBUTION_MAX_ENTRIES_PER_SCOPE) {
        list.shift();
      }
      this.recentByScope.set(event.scopeKey, list);
    }

    return runId;
  }

  /**
   * Called when a parent run finishes cleanly; marks any unattributed completed subagent runs
   * belonging to that parent run as `clean_adoption`.
   */
  onParentRunCompleted(parentRunId: string, nowMs = Date.now()): void {
    if (!parentRunId) return;
    for (const entries of this.recentByScope.values()) {
      for (const entry of entries) {
        if (entry.parentRunId !== parentRunId || entry.attributed) continue;
        if (this.store.applyReworkSignal(entry.runId, "clean_adoption", nowMs)) {
          entry.attributed = "clean_adoption";
        }
      }
    }
  }
}
