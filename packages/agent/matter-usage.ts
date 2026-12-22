import type { DatabaseSync } from "node:sqlite";
import type { MatterTokenBreakdown, MatterUsage, RunStatus, RunUsage } from "./protocol.ts";

type Interval = { start: number; end: number };
type RunRow = Interval & { id: string; agentId: string | null; status: RunStatus; lastActivity: number | null };
type LedgerRow = {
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
  readActivity: (runId: string) => { runtimeProviderId?: string; usage?: RunUsage },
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
  const ledger = db.prepare(`SELECT run_id AS runId, agent_id AS agentId, provider_id AS providerId,
      input_tokens + output_tokens AS tokens, duration_ms AS duration, created_at AS end
    FROM usage_ledger WHERE root_task_id = ? ORDER BY created_at, rowid`).all(rootId) as LedgerRow[];
  const approvals = db.prepare(`SELECT run_id AS runId, created_at AS start, COALESCE(resolved_at, ?) AS end
    FROM approval_requests WHERE root_task_id = ? AND run_id IS NOT NULL ORDER BY created_at`)
    .all(now, rootId) as (Interval & { runId: string })[];
  const waits = new Map<string, Interval[]>();
  for (const row of approvals) {
    const list = waits.get(row.runId) ?? [];
    list.push(row);
    waits.set(row.runId, list);
  }

  const intervals: Interval[] = [];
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
  const byRun = new Map<string | number, LedgerRow>();
  for (const entry of ledger) {
    if (entry.runId && !entry.tokens && byRun.has(entry.runId)) continue;
    byRun.set(entry.runId ?? byRun.size, entry);
  }
  for (const run of runs) {
    const entry = byRun.get(run.id);
    byRun.delete(run.id);
    // Crash recovery stamps updated_at at next launch. A normal interruption has a final ledger entry.
    const end = run.status === "interrupted" && !entry ? run.lastActivity ?? run.start : run.end;
    // Remove only this run's pauses before merging parallel work. A sibling can keep working.
    let start = run.start;
    for (const wait of waits.get(run.id) ?? []) {
      if (wait.start >= end) break;
      if (wait.start > start) intervals.push({ start, end: wait.start });
      start = Math.max(start, wait.end);
    }
    if (end > start) intervals.push({ start, end });

    // Live runs have no ledger yet. Reuse the turn's cumulative snapshots, never add them together.
    const activity = entry?.tokens && entry.providerId ? undefined : readActivity(run.id);
    const tokens = entry?.tokens || ((activity?.usage?.inputTokens ?? 0) + (activity?.usage?.outputTokens ?? 0));
    record(tokens, entry?.providerId || activity?.runtimeProviderId || "", entry?.agentId || run.agentId || "");
  }
  for (const entry of byRun.values()) {
    record(entry.tokens, entry.providerId ?? "", entry.agentId ?? "");
    if (entry.duration > 0) intervals.push({ start: entry.end - entry.duration, end: entry.end });
  }
  return {
    durationMs: coveredTime(intervals),
    running: runs.some(run => run.status === "running"),
    totalTokens, unreportedRuns,
    byProvider: breakdown(db, providers, "runtime_providers"),
    byAgent: breakdown(db, agents, "agents"),
  };
}
