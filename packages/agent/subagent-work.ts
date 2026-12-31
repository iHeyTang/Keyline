import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { SubagentProgressPayload } from "./subagent-protocol.ts";
import type { RunUsage } from "./protocol.ts";
import { redactSensitiveSubagentText } from "./subagent-tiers.ts";

export function workScope(grant: { agentId: string; rootTaskId?: string; taskId?: string; channelId: string }) {
  return JSON.stringify([grant.agentId, grant.rootTaskId ?? grant.taskId ?? grant.channelId]);
}

export const WORK_SCHEMA_V49 = `
CREATE TABLE IF NOT EXISTS subagent_attempts (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, unit TEXT NOT NULL, job TEXT, prior TEXT,
 relation TEXT NOT NULL, started INTEGER NOT NULL, state TEXT NOT NULL, spec TEXT NOT NULL,
 baseline TEXT NOT NULL, checkpoint TEXT, usage TEXT, updated INTEGER NOT NULL,
 disposition TEXT, evidence TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS subagent_attempt_scope ON subagent_attempts(scope,unit,started);
CREATE UNIQUE INDEX IF NOT EXISTS subagent_attempt_job ON subagent_attempts(job) WHERE job IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS subagent_unit_live ON subagent_attempts(scope,unit) WHERE state='running';
`;

export interface WorkUnit {
  id: string;
  dependsOn: string[];
  deliverables: string[];
  checks: string[];
  budgetSec?: number;
  tokenBudget?: number;
  costBudgetUsd?: number;
  autoContinue?: boolean;
  previous?: string;
  relation?: "continue" | "retry" | "rework" | "review" | "extension";
}
export const workSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "deliverables", "checks"],
  description:
    "Optional bounded unit. Use paths for authorized targets. Declare independent units and acceptance checks for large tasks. Dependencies require explicit acceptance.",
  properties: {
    id: { type: "string" },
    dependsOn: { type: "array", items: { type: "string" } },
    deliverables: { type: "array", items: { type: "string" } },
    checks: { type: "array", items: { type: "string" } },
    budgetSec: { type: "integer", minimum: 15, maximum: 86400 },
    tokenBudget: { type: "integer", minimum: 1 },
    costBudgetUsd: { type: "number", minimum: 0 },
    autoContinue: {
      type: "boolean",
      description:
        "Permit one checkpoint-based read-only verification after timeout within declared budgets. Never grants extra write permissions.",
    },
    previous: { type: "string" },
    relation: { type: "string", enum: ["continue", "retry", "rework", "review", "extension"] },
  },
};
const validKey = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_.:-]{1,80}$/.test(x);
export function parseWork(value: unknown): WorkUnit | undefined {
  if (value === undefined) return;
  const v = value as WorkUnit;
  if (!v || !validKey(v.id)) throw Error("工作单元标识无效");
  const list = (xs: unknown, keys = false) => {
    if (
      !Array.isArray(xs) ||
      xs.length > 12 ||
      (!keys && !xs.length) ||
      xs.some((x) => typeof x !== "string" || !x.trim() || x.length > 160 || (keys && !validKey(x)))
    )
      throw Error("工作单元依赖、产物或验收项无效");
    return xs.map((x) => (keys ? x : redactSensitiveSubagentText(x.trim())));
  };
  const dependsOn = list(v.dependsOn ?? [], true);
  if (dependsOn.includes(v.id)) throw Error("工作单元不能依赖自身");
  if (v.budgetSec !== undefined && (!Number.isInteger(v.budgetSec) || v.budgetSec < 15 || v.budgetSec > 86400))
    throw Error("工作预算无效");
  if (
    (v.previous !== undefined || v.relation !== undefined) &&
    (!validKey(v.previous) || !["continue", "retry", "rework", "review", "extension"].includes(v.relation ?? ""))
  )
    throw Error("必须同时指定前次执行和关系");
  if (v.tokenBudget !== undefined && (!Number.isSafeInteger(v.tokenBudget) || v.tokenBudget < 1))
    throw Error("Token 预算无效");
  if (v.costBudgetUsd !== undefined && (!Number.isFinite(v.costBudgetUsd) || v.costBudgetUsd < 0))
    throw Error("费用预算无效");
  if (v.autoContinue !== undefined && typeof v.autoContinue !== "boolean") throw Error("自动续做参数无效");
  return {
    id: v.id,
    dependsOn,
    autoContinue: v.autoContinue,
    tokenBudget: v.tokenBudget,
    costBudgetUsd: v.costBudgetUsd,
    deliverables: list(v.deliverables),
    checks: list(v.checks),
    budgetSec: v.budgetSec,
    previous: v.previous,
    relation: v.relation,
  };
}

// Checkpoint metadata never contains file contents or raw command output.
export function fileMarks(files: readonly string[]) {
  return files.map((file) => {
    const key = createHash("sha256").update(file).digest("hex");
    try {
      const st = lstatSync(file, { bigint: true });
      return { key, stamp: st.isFile() ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":") : "unknown" };
    } catch (e) {
      return { key, stamp: (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown" };
    }
  });
}
export function proposeStages(work: WorkUnit | undefined, history: number[], timeSec: number) {
  const sorted = history.filter((n) => n > 0).sort((a, b) => a - b);
  const slow = sorted.length >= 3 && sorted[Math.floor(sorted.length * 0.75)] >= timeSec * 800;
  if (!work) return slow ? ["按可独立验收的产物拆分，保留集成验证"] : [];
  if (!slow && work.deliverables.length < 3) return [];
  return [...work.deliverables.map((x) => "交付并验证 " + x), "集成验证 · " + work.checks.join("、")];
}
type Attempt = {
  started: number;
  id: string;
  scope: string;
  unit: string;
  state: string;
  spec: string;
  baseline: string;
  checkpoint: string | null;
  usage: string | null;
  relation: string;
  prior: string | null;
  disposition: string | null;
  updated: number;
};
export class WorkJournal {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  get(scope: string, id: string) {
    return this.db
      .prepare("SELECT * FROM subagent_attempts WHERE scope=? AND (id=? OR job=?)")
      .get(scope, id, id) as Attempt | undefined;
  }
  notStarted(id: string, scope: string, provider: string, step?: string) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO subagent_attempts(id,scope,unit,relation,started,state,spec,baseline,updated)
      VALUES(?,?,?,'initial',?,'not_started',?,'[]',?)`,
      )
      .run(id, scope, id, now, JSON.stringify({ provider, step, stage: "path_preflight" }), now);
    this.db
      .prepare(
        "DELETE FROM subagent_attempts WHERE state='not_started' AND rowid IN (SELECT rowid FROM subagent_attempts WHERE state='not_started' ORDER BY rowid DESC LIMIT -1 OFFSET 1000)",
      )
      .run();
  }
  begin(
    id: string,
    scope: string,
    work: WorkUnit | undefined,
    files: string[],
    kind: string,
    tier: string,
    seconds: number,
    step?: string,
    parentRunId?: string,
    writable = false,
  ) {
    for (const dep of work?.dependsOn ?? []) {
      const row = this.db
        .prepare(
          "SELECT disposition FROM subagent_attempts WHERE scope=? AND unit=? ORDER BY started DESC,rowid DESC LIMIT 1",
        )
        .get(scope, dep);
      if (row?.disposition !== "accepted") throw Error("依赖尚未验收：" + dep);
    }
    const prior = work?.previous ? this.get(scope, work.previous) : undefined;
    if (work?.previous && (!prior || prior.unit !== work.id || prior.state === "running"))
      throw Error("前次执行不属于当前已结束的工作单元");
    if (work?.relation === "continue") {
      if (
        !prior ||
        prior.state !== "timed_out" ||
        prior.disposition ||
        !prior.checkpoint ||
        prior.relation === "continue"
      )
        throw Error("前次状态不允许自动续做");
      if (this.db.prepare("SELECT 1 FROM subagent_attempts WHERE prior=?").get(prior.id))
        throw Error("该检查点已被接续");
      const available = this.remaining(scope, prior.id, files);
      if (
        !available ||
        writable ||
        work.autoContinue ||
        (work.budgetSec ?? Infinity) > available.budgetSec ||
        (work.tokenBudget ?? Infinity) > available.tokenBudget ||
        (work.costBudgetUsd ?? Infinity) > available.costBudgetUsd
      )
        throw Error("续验权限或预算超出检查点范围");
      const previous = JSON.parse(prior.checkpoint);
      if (
        !files.length ||
        previous.marks.some((m: { stamp: string }) => m.stamp === "unknown") ||
        JSON.stringify(previous.marks) !== JSON.stringify(fileMarks(files))
      )
        throw Error("授权文件或文件版本变化，需重新核对");
    }
    if (work && work.relation === "continue") {
      const last = this.db
        .prepare(
          "SELECT id FROM subagent_attempts WHERE scope=? AND unit=? ORDER BY started DESC,rowid DESC LIMIT 1",
        )
        .get(scope, work.id);
      if (last?.id !== prior?.id) throw Error("已有更新的工作版本");
    }
    const history = this.db
      .prepare(
        "SELECT duration_ms FROM subagent_routing_runs WHERE task_kind=? AND tier=? AND status IN ('completed','timed_out') ORDER BY finished_at DESC LIMIT 20",
      )
      .all(kind, tier)
      .map((x) => Number(x.duration_ms));
    const stages = proposeStages(work, history, Math.min(seconds, work?.budgetSec ?? seconds));
    const marks = fileMarks(files);
    if (work && writable && marks.length) {
      const writers = this.db
        .prepare(
          "SELECT baseline FROM subagent_attempts WHERE state='running' AND json_extract(spec,'$.writable')=1",
        )
        .all();
      for (const writer of writers) {
        const targets = JSON.parse(String(writer.baseline)) as { key: string }[];
        if (targets.some((t) => marks.some((m) => t.key === m.key)))
          throw Error("已有写任务占用目标文件，请等待完成");
      }
    }
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO subagent_attempts(id,scope,unit,prior,relation,started,state,spec,baseline,updated) VALUES(?,?,?,?,?,?,'running',?,?,?)",
      )
      .run(
        id,
        scope,
        work?.id ?? id,
        prior?.id ?? null,
        work?.relation ?? "initial",
        now,
        JSON.stringify({ work, step, stages, seconds, parentRunId, writable }),
        JSON.stringify(marks),
        now,
      );
    let last = 0;
    const save = (p: SubagentProgressPayload) => {
      const at = Date.now();
      if (p.status === "running" && at - last < 2000) return;
      last = at;
      const tools = p.steps
        .filter((x) => x.kind === "tool")
        .slice(-8)
        .map((x) => ({ name: redactSensitiveSubagentText(x.name).slice(0, 80), status: x.status }));
      const checkpoint = { tools, nearLimit: p.durationMs >= seconds * 800, marks: fileMarks(files) };
      this.db
        .prepare(
          "UPDATE subagent_attempts SET job=coalesce(job,?),checkpoint=?,usage=coalesce(?,usage),updated=? WHERE id=? AND state='running'",
        )
        .run(p.jobId ?? null, JSON.stringify(checkpoint), p.usage ? JSON.stringify(p.usage) : null, at, id);
    };
    return { id, stages, save };
  }
  settle(id: string, state: string, usage: RunUsage | undefined, write: () => void) {
    this.db.exec("SAVEPOINT subagent_settlement");
    try {
      if (!this.db.prepare("SELECT 1 FROM subagent_routing_runs WHERE id=?").get(id)) {
        write();
        this.finish(id, state, usage);
      }
      this.db.exec("RELEASE subagent_settlement");
    } catch (error) {
      this.db.exec("ROLLBACK TO subagent_settlement; RELEASE subagent_settlement");
      throw error;
    }
  }
  finish(id: string, state: string, usage?: RunUsage) {
    this.db
      .prepare(
        "UPDATE subagent_attempts SET state=?,updated=?,usage=coalesce(?,usage) WHERE id=? AND state='running'",
      )
      .run(state, Date.now(), usage ? JSON.stringify(usage) : null, id);
  }
  recover(protectedRuns: ReadonlySet<string>) {
    const pending = this.db.prepare("SELECT id,spec FROM subagent_attempts WHERE state='running'").all();
    for (const row of pending) {
      const { parentRunId } = JSON.parse(String(row.spec));
      if (!protectedRuns.has(parentRunId)) this.finish(String(row.id), "interrupted");
    }
  }
  remaining(scope: string, id: string, files: string[], now = Date.now()) {
    const row = this.get(scope, id);
    if (!row || row.state !== "timed_out" || row.disposition || row.prior || !row.usage || !row.checkpoint) return;
    const spec = JSON.parse(row.spec).work as WorkUnit | undefined;
    const usage = JSON.parse(row.usage) as RunUsage;
    const cp = JSON.parse(row.checkpoint);
    if (
      !spec?.autoContinue ||
      !spec.budgetSec ||
      !spec.tokenBudget ||
      spec.costBudgetUsd === undefined ||
      !files.length ||
      !cp.tools.length ||
      cp.tools.some((t: { status: string }) => t.status !== "completed") ||
      cp.marks.some((m: { stamp: string }) => ["unknown", "missing"].includes(m.stamp)) ||
      JSON.stringify(fileMarks(files)) !== JSON.stringify(cp.marks) ||
      this.db.prepare("SELECT 1 FROM subagent_attempts WHERE prior=?").get(row.id)
    )
      return;
    if (
      [usage.inputTokens, usage.outputTokens, usage.costUsd].some(
        (n) => typeof n !== "number" || !Number.isFinite(n) || n < 0,
      )
    )
      return;
    const budgetSec = spec.budgetSec - Math.ceil((now - row.started) / 1000);
    const tokenBudget = spec.tokenBudget - usage.inputTokens! - usage.outputTokens!;
    const costBudgetUsd = spec.costBudgetUsd - usage.costUsd!;
    if (budgetSec < 15 || tokenBudget <= 0 || costBudgetUsd <= 0) return;
    return {
      ...spec,
      autoContinue: false,
      previous: row.id,
      relation: "continue" as const,
      budgetSec,
      tokenBudget,
      costBudgetUsd,
    };
  }
  review(scope: string, id: string, decision: string, evidence: string) {
    const row = this.get(scope, id);
    if (
      !row ||
      !["completed", "timed_out"].includes(row.state) ||
      !["accepted", "rework", "unused"].includes(decision) ||
      !evidence.trim() ||
      evidence.length > 500
    )
      throw Error("请提供当前任务中可核实的结果与验收依据");
    const updated = this.db
      .prepare("UPDATE subagent_attempts SET disposition=?, evidence=? WHERE id=? AND disposition IS NULL")
      .run(decision, redactSensitiveSubagentText(evidence), row.id);
    if (!updated.changes && row.disposition !== decision) throw Error("该执行已有不同验收结论");
    return { attemptId: row.id, decision, recorded: !!updated.changes };
  }
  summary(since: number, until: number) {
    const rows = this.db
      .prepare(
        `SELECT r.id,r.root_task_id,r.plan_step_id,r.provider_id,r.created_at,r.status,r.error_kind,
      r.input_tokens,r.output_tokens,r.cache_read_tokens,a.unit,a.scope,json_extract(a.spec,'$.work.id') AS declared,a.prior,a.relation,a.disposition
      FROM subagent_routing_runs r LEFT JOIN subagent_attempts a ON a.id=r.id
      WHERE r.created_at BETWEEN ? AND ? ORDER BY r.created_at DESC`,
      )
      .all(since, until);
    const stats = {
      complete: 0,
      reportedZero: 0,
      succeeded: 0,
      timedOut: 0,
      timeoutResumed: 0,
      partial: 0,
      unreported: 0,
      accepted: 0,
      rework: 0,
      unused: 0,
      unverified: 0,
      resumed: 0,
      retried: 0,
      repeatedInputOutput: 0,
      exceptionInputOutput: 0,
      timeoutReused: 0,
    };
    const units = new Set<string>(),
      accepted = new Set<string>(),
      resumed = new Set(rows.filter((r) => r.relation === "continue").map((r) => r.prior));
    const incomplete = this.db
      .prepare("SELECT usage FROM subagent_attempts WHERE state='interrupted' AND started BETWEEN ? AND ?")
      .all(since, until);
    const interruptedTokens = incomplete.reduce((sum, r) => {
      const usage = JSON.parse(String(r.usage ?? "{}"));
      return sum + (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    }, 0);
    const retries = new Set(rows.filter((r) => r.relation === "retry").map((r) => r.prior));
    const anomalies = [];
    for (const r of rows) {
      const total = Number(r.input_tokens) + Number(r.output_tokens);
      const coverage =
        r.input_tokens !== null && r.output_tokens !== null
          ? "complete"
          : r.input_tokens !== null || r.output_tokens !== null || r.cache_read_tokens !== null
            ? "partial"
            : "unreported";
      stats[coverage]++;
      const key = JSON.stringify([r.scope, r.unit ?? r.id]);
      if (r.declared) units.add(key);
      if (coverage === "complete" && total === 0 && !r.cache_read_tokens) stats.reportedZero++;
      if (r.status === "completed") stats.succeeded++;
      if (r.status === "timed_out") {
        stats.timedOut++;
        if (resumed.has(r.id)) stats.timeoutResumed++;
      }
      if (r.disposition === "accepted") {
        stats.accepted++;
        if (r.declared) accepted.add(key);
      } else if (r.disposition === "rework") stats.rework++;
      else if (r.disposition === "unused") stats.unused++;
      else stats.unverified++;
      if (r.relation === "continue") stats.resumed++;
      if (r.relation === "retry") stats.retried++;
      if (retries.has(r.id)) stats.repeatedInputOutput += total;
      if (r.status === "timed_out" && r.disposition === "accepted") stats.timeoutReused++;
      if (r.status !== "completed") {
        stats.exceptionInputOutput += total;
        if (anomalies.length < 50)
          anomalies.push({
            attemptId: r.id,
            rootTaskId: r.root_task_id,
            planStepId: r.plan_step_id,
            providerId: r.provider_id,
            startedAt: r.created_at,
            status: r.status,
            errorKind: r.error_kind,
            inputTokens: r.input_tokens,
            outputTokens: r.output_tokens,
            cachedInputTokens: r.cache_read_tokens,
            coverage,
            source: r.scope ? "attempt" : "legacy",
            successors: rows
              .filter((x) => x.prior === r.id)
              .map((x) => ({ attemptId: x.id, relation: x.relation })),
            prior: r.prior,
            relation: r.relation,
            disposition: r.disposition,
          });
      }
    }
    const preflight = this.db
      .prepare(
        "SELECT id,started,spec FROM subagent_attempts WHERE state='not_started' AND started BETWEEN ? AND ? ORDER BY started DESC",
      )
      .all(since, until);
    const reviewed = stats.accepted + stats.rework + stats.unused;
    const ratio = (n: number, d: number) => (d ? n / d : null);
    return {
      ...stats,
      confirmedNotStarted: preflight.length,
      preflight: preflight
        .slice(0, 50)
        .map((x) => ({ attemptId: x.id, startedAt: x.started, ...JSON.parse(String(x.spec)) })),
      attempts: rows.length,
      reviewed,
      attemptSuccessRate: ratio(stats.succeeded, rows.length),
      unitAcceptanceRate: ratio(accepted.size, units.size),
      timeoutResumeRate: ratio(stats.timeoutResumed, stats.timedOut),
      confirmedReworkRate: ratio(stats.rework, reviewed),
      attributionCoverage: ratio(reviewed, rows.length),
      usageCoverage: ratio(stats.complete, rows.length),
      interrupted: incomplete.length,
      interruptedTokens,
      units: units.size,
      acceptedUnits: accepted.size,
      anomalies,
      anomaliesTruncated: rows.filter((r) => r.status !== "completed").length > 50,
    };
  }
  describe(scope: string, id: string) {
    const row = this.get(scope, id);
    if (!row) return;
    const spec = JSON.parse(row.spec);
    const checkpoint = row.checkpoint ? JSON.parse(row.checkpoint) : undefined;
    const before = JSON.parse(row.baseline);
    const changed: number[] = [];
    checkpoint?.marks.forEach((m: { stamp: string }, i: number) => {
      if (m.stamp !== "unknown" && m.stamp !== before[i]?.stamp) changed.push(i + 1);
    });
    return {
      attemptId: row.id,
      unitId: row.unit,
      state: row.state,
      prior: row.prior,
      relation: row.relation,
      disposition: row.disposition,
      ...spec,
      changedPathIndexes: changed,
      recentTools: checkpoint?.tools,
      nearLimit: checkpoint?.nearLimit,
      usage: row.usage ? JSON.parse(row.usage) : undefined,
    };
  }
}
