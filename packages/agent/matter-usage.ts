import type { DatabaseSync } from "node:sqlite";
import { resolveUsageBreakdown } from "./execution-trace.ts";
import {
  CROSS_TURN_RESUMABLE_APPROVAL_KINDS,
  type ApprovalActionKind,
  type ApprovalStatus,
  type MatterTokenBreakdown,
  type MatterUsage,
  type RunStatus,
  type RunUsage,
} from "./protocol.ts";

type Interval = { start: number; end: number };
type RunRow = Interval & { id: string; agentId: string | null; status: RunStatus; lastActivity: number | null };
type ApprovalRow = {
  runId: string | null;
  actionKind: ApprovalActionKind;
  status: ApprovalStatus;
  start: number;
  resolvedAt: number | null;
};
type LedgerRow = {
  runId: string | null;
  agentId: string | null;
  providerId: string | null;
  providerPreset: string | null;
  inputTokens: number;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number;
  duration: number;
  end: number;
};

type NormalizedLedgerRow = {
  runId: string | null;
  agentId: string | null;
  providerId: string | null;
  tokens: number;
  duration: number;
  end: number;
};

function coveredTime(intervals: Interval[]): number {
  let lastEnd = 0;
  let total = 0;
  for (const { start, end } of intervals.sort((a, b) => a.start - b.start)) {
    total += Math.max(0, end - Math.max(start, lastEnd));
    lastEnd = Math.max(lastEnd, end);
  }
  return total;
}

type Totals = Map<string, number>;

function breakdown(db: DatabaseSync, totals: Totals, table: "agents" | "runtime_providers"): MatterTokenBreakdown[] {
  if (!totals.size) return [];
  const rows = db.prepare(`SELECT id, name FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...totals.keys()])) as { id: string; name: string }[];
  const names = new Map(rows.map(({ id, name }) => [id, name]));
  return [...totals].map(([id, tokens]) => ({ id: id || undefined, name: names.get(id), tokens }))
    .sort((a, b) => b.tokens - a.tokens);
}

/** Read only the hovered tree. The conversation page omits older turns and superseded attempts. */
export function readMatterUsage(
  db: DatabaseSync, rootId: string, now: number,
  readActivities: (runIds: string[]) => Map<string, { runtimeProviderId?: string; usage?: RunUsage }>,
): MatterUsage {
  const runs = db.prepare(`WITH tree AS (
      SELECT id, run_id FROM background_tasks WHERE id = ? OR root_task_id = ?
    )
    SELECT id, agent_id AS agentId, status, created_at AS start,
      CASE WHEN status = 'running' THEN ? ELSE updated_at END AS end,
      CASE WHEN status = 'interrupted' THEN (
          SELECT created_at FROM events WHERE run_id = runs.id AND kind != 'interrupted' ORDER BY seq DESC LIMIT 1
        ) END AS lastActivity
    FROM runs WHERE id IN (SELECT run_id FROM tree)
      OR background_task_id IN (SELECT id FROM tree)
      OR foreground_task_id IN (SELECT id FROM tree)
      OR topic_id IN (SELECT id FROM tree)`).all(rootId, rootId, now) as RunRow[];
  const rawLedger = db.prepare(`SELECT u.run_id AS runId, u.agent_id AS agentId, u.provider_id AS providerId,
      rp.preset AS providerPreset,
      u.input_tokens AS inputTokens, u.cached_input_tokens AS cachedInputTokens,
      u.cache_write_tokens AS cacheWriteTokens, u.output_tokens AS outputTokens,
      u.duration_ms AS duration, u.created_at AS end
    FROM usage_ledger u
    LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
    WHERE u.root_task_id = ? ORDER BY u.created_at, u.rowid`).all(rootId) as LedgerRow[];
  const ledger: NormalizedLedgerRow[] = rawLedger.map((row) => ({
    runId: row.runId,
    agentId: row.agentId,
    providerId: row.providerId,
    tokens: resolveUsageBreakdown({
      inputTokens: row.inputTokens,
      ...(row.cachedInputTokens !== null ? { cachedInputTokens: row.cachedInputTokens } : {}),
      ...(row.cacheWriteTokens !== null ? { cacheWriteTokens: row.cacheWriteTokens } : {}),
      outputTokens: row.outputTokens,
    }, row.providerPreset ?? row.providerId ?? undefined).effectiveTotalTokens,
    duration: row.duration,
    end: row.end,
  }));
  const approvals = db.prepare(`WITH tree AS (
      SELECT id FROM background_tasks WHERE id = ? OR root_task_id = ?
    )
    SELECT run_id AS runId, action_kind AS actionKind, status, created_at AS start, resolved_at AS resolvedAt
    FROM approval_requests
    WHERE root_task_id = ? OR task_id IN (SELECT id FROM tree)
    ORDER BY created_at`)
    .all(rootId, rootId, rootId) as ApprovalRow[];
  const waits = new Map<string, Interval[]>();
  for (const row of approvals) {
    if (!row.runId) continue;
    const end = row.resolvedAt ?? now;
    if (end <= row.start) continue;
    const list = waits.get(row.runId) ?? [];
    list.push({ start: row.start, end });
    waits.set(row.runId, list);
  }

  const intervals: Interval[] = [];
  const runState = new Map<string, { status: RunStatus; end: number }>();
  const providers: Totals = new Map();
  const agents: Totals = new Map();
  let totalTokens = 0;
  let unreportedRuns = 0;
  function record(tokens: number, provider: string, agent: string) {
    if (!Number.isFinite(tokens) || tokens <= 0) {
      unreportedRuns++;
      return;
    }
    totalTokens += tokens;
    providers.set(provider, (providers.get(provider) ?? 0) + tokens);
    agents.set(agent, (agents.get(agent) ?? 0) + tokens);
  }

  // Each ledger entry represents a whole run, not an increment. Older entries can lack a run ID.
  const byRun = new Map<string | number, NormalizedLedgerRow>();
  for (const entry of ledger) {
    if (entry.runId && !entry.tokens && byRun.has(entry.runId)) continue;
    byRun.set(entry.runId ?? byRun.size, entry);
  }
  // Batch-load activity events for all runs that lack complete ledger token/provider attribution.
  const missingActivityRunIds: string[] = [];
  for (const run of runs) {
    const entry = byRun.get(run.id);
    if (!(entry?.tokens && entry.providerId)) missingActivityRunIds.push(run.id);
  }
  const activityByRun = missingActivityRunIds.length > 0
    ? readActivities(missingActivityRunIds)
    : new Map<string, { runtimeProviderId?: string; usage?: RunUsage }>();
  const activityProviderIds = [...new Set(
    [...activityByRun.values()].map((a) => a.runtimeProviderId).filter((id): id is string => Boolean(id)),
  )];
  const providerPresets = new Map<string, string>();
  if (activityProviderIds.length > 0) {
    const presetRows = db.prepare(
      `SELECT id, preset FROM runtime_providers WHERE id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(activityProviderIds)) as { id: string; preset: string | null }[];
    for (const row of presetRows) {
      if (row.preset) providerPresets.set(row.id, row.preset);
    }
  }

  for (const run of runs) {
    const entry = byRun.get(run.id);
    byRun.delete(run.id);
    // Crash recovery stamps updated_at at next launch. A normal interruption has a final ledger entry.
    const end = run.status === "interrupted" && !entry ? run.lastActivity ?? run.start : run.end;
    runState.set(run.id, { status: run.status, end });
    // Remove only this run's pauses before merging parallel work. A sibling can keep working.
    let start = run.start;
    for (const wait of waits.get(run.id) ?? []) {
      if (wait.start >= end) break;
      if (wait.start > start) intervals.push({ start, end: wait.start });
      start = Math.max(start, wait.end);
    }
    if (end > start) intervals.push({ start, end });

    // Live runs have no ledger yet. Reuse the turn's cumulative snapshots, never add them together.
    const activity = entry?.tokens && entry.providerId ? undefined : activityByRun.get(run.id);
    const activityProviderId = activity?.runtimeProviderId;
    const activityTokens = activity?.usage
      ? resolveUsageBreakdown(
        activity.usage,
        (activityProviderId ? providerPresets.get(activityProviderId) : undefined) ?? activityProviderId,
      ).effectiveTotalTokens
      : 0;
    const tokens = entry?.tokens || activityTokens;
    record(tokens, entry?.providerId || activityProviderId || "", entry?.agentId || run.agentId || "");
  }
  for (const entry of byRun.values()) {
    record(entry.tokens, entry.providerId ?? "", entry.agentId ?? "");
    if (entry.duration > 0) intervals.push({ start: entry.end - entry.duration, end: entry.end });
  }

  // Measure only explicit human-intervention waits (approvals, decisions, takeovers, secrets, capability grants),
  // never idle gaps between normally completed turns or crash-to-restart recovery gaps.
  const humanWaitIntervals: Interval[] = [];
  let waitingForHuman = false;
  for (const row of approvals) {
    const runMeta = row.runId ? runState.get(row.runId) : undefined;
    if (row.status === "approved" || row.status === "rejected") {
      if (row.resolvedAt !== null && row.resolvedAt > row.start) {
        humanWaitIntervals.push({ start: row.start, end: row.resolvedAt });
      }
      continue;
    }
    if (row.status === "pending") {
      const live = !runMeta
        || runMeta.status === "running"
        || CROSS_TURN_RESUMABLE_APPROVAL_KINDS.has(row.actionKind);
      const end = live ? now : Math.min(now, runMeta.end);
      if (live) waitingForHuman = true;
      if (end > row.start) humanWaitIntervals.push({ start: row.start, end });
      continue;
    }
    // `expired`: skip legacy migration-expired budget overrides, and clamp crash-interrupted or
    // run-bound expirations to the run's effective end while keeping cross-turn stop-while-waiting time.
    if (row.actionKind === "budget_override" || row.resolvedAt === null) continue;
    const clampToRunEnd = Boolean(
      runMeta && (runMeta.status === "interrupted" || !CROSS_TURN_RESUMABLE_APPROVAL_KINDS.has(row.actionKind)),
    );
    const end = clampToRunEnd ? Math.min(row.resolvedAt, runMeta!.end) : row.resolvedAt;
    if (end > row.start) humanWaitIntervals.push({ start: row.start, end });
  }

  return {
    durationMs: coveredTime(intervals),
    humanWaitMs: coveredTime(humanWaitIntervals),
    running: runs.some(run => run.status === "running"),
    waitingForHuman,
    totalTokens, unreportedRuns,
    byProvider: breakdown(db, providers, "runtime_providers"),
    byAgent: breakdown(db, agents, "agents"),
  };
}
