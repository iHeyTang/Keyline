import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type AuditCategory =
  | "secret_access"
  | "capability_grant"
  | "approval"
  | "subprocess_exec"
  | "external_send"
  | "file_write"
  | "browser_takeover"
  | "sandbox_policy"
  | "backup_sync"
  | "runtime_settings"
  | "budget_guardrail"
  | "review"
  | "subagent"
  | "memory_governance";

export type AuditActorType = "agent" | "micro_tool" | "automation" | "user" | "system";
export type AuditRiskLevel = "low" | "medium" | "high" | "critical";
export type AuditOutcome = "allowed" | "denied" | "approved" | "rejected" | "error";

export interface SecurityAuditEventInput {
  category: AuditCategory;
  action: string;
  actorType: AuditActorType;
  actorId?: string;
  actorName?: string;
  projectId?: string;
  taskId?: string;
  runId?: string;
  target?: string;
  riskLevel?: AuditRiskLevel;
  outcome: AuditOutcome;
  detail?: Record<string, unknown>;
}

export interface SecurityAuditEvent {
  id: string;
  createdAt: number;
  category: AuditCategory;
  action: string;
  actorType: AuditActorType;
  actorId?: string;
  actorName?: string;
  projectId?: string;
  taskId?: string;
  runId?: string;
  target?: string;
  riskLevel: AuditRiskLevel;
  outcome: AuditOutcome;
  detail: Record<string, unknown>;
}

export interface SecurityAuditFilter {
  category?: AuditCategory;
  riskLevel?: AuditRiskLevel;
  outcome?: AuditOutcome;
  actorId?: string;
  query?: string;
  since?: number;
  limit?: number;
  offset?: number;
}

export interface SecurityAuditSummary {
  days: number;
  total: number;
  byCategory: Record<string, number>;
  byRiskLevel: Record<string, number>;
  byOutcome: Record<string, number>;
  highRiskCount: number;
  deniedOrRejectedCount: number;
}

interface AuditRow {
  id: string;
  created_at: number;
  category: AuditCategory;
  action: string;
  actor_type: AuditActorType;
  actor_id: string | null;
  actor_name: string | null;
  project_id: string | null;
  task_id: string | null;
  run_id: string | null;
  target: string | null;
  risk_level: AuditRiskLevel;
  outcome: AuditOutcome;
  detail_json: string;
}

const MAX_AUDIT_ROWS = 20_000;
const SECRET_FIELD_RE = /(?:token|secret|password|passwd|api_?key|access_?key|authorization|cookie|private_?key|bearer)/i;
const INLINE_SECRET_RE = /\b(?:sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,})\b/g;

function scrubAuditValue(val: unknown, depth = 0): unknown {
  if (depth > 8 || val === null || val === undefined) return val;
  if (typeof val === "string") {
    return val.replace(INLINE_SECRET_RE, "[REDACTED]").slice(0, 1200);
  }
  if (Array.isArray(val)) {
    return val.slice(0, 32).map((item) => scrubAuditValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>).slice(0, 40)) {
      if (SECRET_FIELD_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubAuditValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

function rowToAuditEvent(row: AuditRow): SecurityAuditEvent {
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      detail = parsed as Record<string, unknown>;
    }
  } catch { /* ignore */ }
  return {
    id: row.id,
    createdAt: row.created_at,
    category: row.category,
    action: row.action,
    actorType: row.actor_type,
    ...(row.actor_id ? { actorId: row.actor_id } : {}),
    ...(row.actor_name ? { actorName: row.actor_name } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.target ? { target: row.target } : {}),
    riskLevel: row.risk_level,
    outcome: row.outcome,
    detail,
  };
}

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export class SecurityAuditStore {
  private readonly db: DatabaseSync;
  private insertCounter = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS security_audit_events (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT,
        actor_name TEXT,
        project_id TEXT,
        task_id TEXT,
        run_id TEXT,
        target TEXT,
        risk_level TEXT NOT NULL DEFAULT 'low',
        outcome TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_security_audit_category ON security_audit_events(category, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_security_audit_risk ON security_audit_events(risk_level, created_at DESC);
    `);
  }

  record(input: SecurityAuditEventInput, now = Date.now()): SecurityAuditEvent {
    const id = `aud:${randomUUID().slice(0, 12)}`;
    const riskLevel: AuditRiskLevel = input.riskLevel ?? "low";
    const safeTarget = input.target ? String(input.target).replace(INLINE_SECRET_RE, "[REDACTED]").slice(0, 400) : null;
    const safeDetail = scrubAuditValue(input.detail ?? {}) as Record<string, unknown>;
    const detailJson = JSON.stringify(safeDetail);

    this.db.prepare(`
      INSERT INTO security_audit_events (
        id, created_at, category, action, actor_type, actor_id, actor_name,
        project_id, task_id, run_id, target, risk_level, outcome, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      now,
      input.category,
      input.action.slice(0, 160),
      input.actorType,
      input.actorId?.slice(0, 120) ?? null,
      input.actorName?.slice(0, 120) ?? null,
      input.projectId?.slice(0, 120) ?? null,
      input.taskId?.slice(0, 120) ?? null,
      input.runId?.slice(0, 120) ?? null,
      safeTarget,
      riskLevel,
      input.outcome,
      detailJson,
    );

    this.insertCounter += 1;
    if (this.insertCounter % 200 === 0) {
      this.pruneExcess();
    }

    return {
      id,
      createdAt: now,
      category: input.category,
      action: input.action.slice(0, 160),
      actorType: input.actorType,
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.actorName ? { actorName: input.actorName } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(safeTarget ? { target: safeTarget } : {}),
      riskLevel,
      outcome: input.outcome,
      detail: safeDetail,
    };
  }

  private pruneExcess(): void {
    this.db.prepare(`
      DELETE FROM security_audit_events
      WHERE id NOT IN (
        SELECT id FROM security_audit_events ORDER BY created_at DESC LIMIT ?
      )
    `).run(MAX_AUDIT_ROWS);
  }

  findById(id: string): SecurityAuditEvent | undefined {
    const clean = id.trim();
    if (!clean) return undefined;
    const row = this.db.prepare("SELECT * FROM security_audit_events WHERE id = ?").get(clean) as unknown as AuditRow | undefined;
    return row ? rowToAuditEvent(row) : undefined;
  }

  list(filter: SecurityAuditFilter = {}): SecurityAuditEvent[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.category) {
      clauses.push("category = ?");
      params.push(filter.category);
    }
    if (filter.riskLevel) {
      clauses.push("risk_level = ?");
      params.push(filter.riskLevel);
    }
    if (filter.outcome) {
      clauses.push("outcome = ?");
      params.push(filter.outcome);
    }
    if (filter.actorId) {
      clauses.push("actor_id = ?");
      params.push(filter.actorId);
    }
    if (typeof filter.since === "number" && Number.isFinite(filter.since)) {
      clauses.push("created_at >= ?");
      params.push(filter.since);
    }
    if (filter.query && filter.query.trim()) {
      const like = `%${filter.query.trim()}%`;
      clauses.push("(action LIKE ? OR target LIKE ? OR actor_name LIKE ? OR detail_json LIKE ?)");
      params.push(like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const rows = this.db.prepare(`
      SELECT * FROM security_audit_events ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as unknown as AuditRow[];
    return rows.map(rowToAuditEvent);
  }

  summary(days = 30, now = Date.now()): SecurityAuditSummary {
    const clampedDays = Math.max(1, Math.min(365, Math.floor(days)));
    const since = now - clampedDays * 24 * 60 * 60 * 1000;
    const rows = this.db.prepare(`
      SELECT category, risk_level, outcome, COUNT(*) AS cnt
      FROM security_audit_events
      WHERE created_at >= ?
      GROUP BY category, risk_level, outcome
    `).all(since) as Array<{ category: string; risk_level: string; outcome: string; cnt: number }>;

    const byCategory: Record<string, number> = {};
    const byRiskLevel: Record<string, number> = {};
    const byOutcome: Record<string, number> = {};
    let total = 0;
    let highRiskCount = 0;
    let deniedOrRejectedCount = 0;

    for (const r of rows) {
      const count = Number(r.cnt ?? 0);
      total += count;
      byCategory[r.category] = (byCategory[r.category] ?? 0) + count;
      byRiskLevel[r.risk_level] = (byRiskLevel[r.risk_level] ?? 0) + count;
      byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + count;
      if (r.risk_level === "high" || r.risk_level === "critical") highRiskCount += count;
      if (r.outcome === "denied" || r.outcome === "rejected") deniedOrRejectedCount += count;
    }

    return {
      days: clampedDays,
      total,
      byCategory,
      byRiskLevel,
      byOutcome,
      highRiskCount,
      deniedOrRejectedCount,
    };
  }

  exportJson(filter: SecurityAuditFilter = {}): string {
    return JSON.stringify(this.list({ ...filter, limit: filter.limit ?? 500 }), null, 2);
  }

  exportCsv(filter: SecurityAuditFilter = {}): string {
    const events = this.list({ ...filter, limit: filter.limit ?? 500 });
    const header = [
      "id",
      "timestamp",
      "category",
      "action",
      "actorType",
      "actorName",
      "target",
      "riskLevel",
      "outcome",
      "detail",
    ].join(",");
    const rows = events.map((e) => [
      e.id,
      new Date(e.createdAt).toISOString(),
      e.category,
      e.action,
      e.actorType,
      e.actorName ?? e.actorId ?? "",
      e.target ?? "",
      e.riskLevel,
      e.outcome,
      JSON.stringify(e.detail),
    ].map((cell) => csvEscape(String(cell))).join(","));
    return [header, ...rows].join("\n") + "\n";
  }

  clear(olderThanMs?: number): number {
    if (typeof olderThanMs === "number" && olderThanMs > 0) {
      const res = this.db.prepare("DELETE FROM security_audit_events WHERE created_at < ?").run(olderThanMs);
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare("DELETE FROM security_audit_events").run();
    return Number(res.changes ?? 0);
  }
}
