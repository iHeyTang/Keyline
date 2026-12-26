import { randomUUID } from "node:crypto";
import { matchingMemories } from "./memory-recall.ts";
import type { DatabaseSync } from "node:sqlite";
import { describeMemoryScope, memoryScopeMentions, normalizeMemoryName } from "./memory-scope.ts";
import { boundText, type Memory, type MemoryGraph, type MemoryGraphLink, type MemoryGraphVersion,
  type MemoryKind, type MemoryTemporality } from "./protocol.ts";
import { BUILTIN_NAMES, canonicalToolName } from "./tool-names.ts";

export const CREDENTIAL_IN_MEMORY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:Bearer\s+|sk-(?:proj-)?|ghp_|github_pat_|xox[baprs]-)[a-z0-9_.-]{16,}/i;

export { MEMORY_KINDS, MEMORY_TEMPORALITIES } from "./protocol.ts";
export const MEMORY_OPERATIONS = ["save", "update", "end", "correct", "forget"] as const;
export const MEMORY_VIEWS = ["current", "timeline", "why"] as const;
export type MemoryOperation = typeof MEMORY_OPERATIONS[number];
export type MemoryView = typeof MEMORY_VIEWS[number];

interface Item {
  id: string;
  scope: string;
  key: string;
  kind: MemoryKind;
  forgotten: number;
}

export interface MemoryVersion extends MemoryGraphVersion {
  id: string;
  revisedAt: number | null;
  revisedBy: string | null;
}

type MemoryRelation = "caused_by" | "depends_on";

export interface MemoryChange {
  operation: MemoryOperation;
  scope: string;
  key: string;
  source: string;
  value?: string;
  kind?: MemoryKind;
  temporality?: MemoryTemporality;
  timeExpression?: string;
  effectiveAt?: number;
  validUntil?: number | null;
  expectedVersion?: number;
  evidence?: { messageId: string; quote: string };
  relation?: { kind: MemoryRelation; targetId: string };
}

interface Task {
  id: string;
  scope: string;
}

export interface Episode {
  runId: string;
  taskId: string;
  scope: string;
  title: string;
  status: string;
  at: number;
  tools: { id: string; name: string; status: string }[];
  refs: string[];
}

const temporalFields = `v.temporality, v.time_expression AS timeExpression, v.valid_until AS validUntil,
  v.message_id AS messageId, COALESCE((SELECT m.created_at FROM messages m WHERE m.id = v.message_id), v.recorded_at) AS reportedAt`;
const versionFields = `i.id, i.scope, i.key, i.kind, v.version, v.value, v.source, ${temporalFields},
  v.valid_from AS validFrom, v.recorded_at AS updatedAt,
  v.revised_at AS revisedAt, v.revised_by AS revisedBy, v.corrected, v.quote`;

function asMemory({ scope, key, value, source, updatedAt, kind, validUntil, quote }: Memory): Memory {
  return {
    scope,
    key,
    value,
    source,
    updatedAt,
    ...(kind ? { kind } : {}),
    ...(validUntil !== undefined ? { validUntil } : {}),
    ...(quote ? { quote } : {}),
  };
}

function textTerms(text: string): string[] {
  const terms = normalizeMemoryName(text).match(/[a-z\d][a-z\d_.-]{2,}|[\p{Script=Han}]{2,}/gu) ?? [];
  return [...new Set(terms.flatMap((term) => {
    if (term.length <= 3 || !/^\p{Script=Han}/u.test(term)) return [term];
    return Array.from({ length: term.length - 2 }, (_, index) => term.slice(index, index + 3));
  }))].slice(0, 24);
}

const CONTINUATION = /^(?:继续|接着|接上|continue\b|resume\b|keep going\b)/i;
const TASK_IN_SEGMENT = `EXISTS (SELECT 1 FROM memory_task_runs tr JOIN runs r ON r.id = tr.run_id
  WHERE tr.task_id = t.id AND r.topic_id IS NULL AND r.rowid > ?)`;

export class MemoryStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL, key TEXT NOT NULL,
        key_id TEXT NOT NULL, kind TEXT NOT NULL, forgotten INTEGER NOT NULL DEFAULT 0, UNIQUE (scope_id, key_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_versions (
        version INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL REFERENCES memory_items(id),
        value TEXT NOT NULL, source TEXT NOT NULL, valid_from INTEGER, valid_until INTEGER,
        recorded_at INTEGER NOT NULL, message_id TEXT REFERENCES messages(id), quote TEXT,
        revised_at INTEGER, revised_by TEXT REFERENCES messages(id), corrected INTEGER NOT NULL DEFAULT 0,
        temporality TEXT NOT NULL DEFAULT 'unspecified' CHECK (temporality IN ('unspecified','recent','ongoing')),
        time_expression TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_versions_item ON memory_versions(item_id, version DESC);
      CREATE TABLE IF NOT EXISTS memory_relations (
        version INTEGER NOT NULL REFERENCES memory_versions(version) ON DELETE CASCADE,
        target_version INTEGER NOT NULL REFERENCES memory_versions(version) ON DELETE CASCADE,
        kind TEXT NOT NULL, PRIMARY KEY(version, target_version, kind)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_aliases (
        scope_id TEXT NOT NULL, alias TEXT PRIMARY KEY
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_tasks (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_tasks_scope ON memory_tasks(scope, updated_at DESC);
      CREATE TABLE IF NOT EXISTS memory_task_runs (
        run_id TEXT PRIMARY KEY REFERENCES runs(id), task_id TEXT NOT NULL REFERENCES memory_tasks(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_task_runs_task ON memory_task_runs(task_id);
      CREATE TABLE IF NOT EXISTS memory_jobs (run_id TEXT PRIMARY KEY REFERENCES runs(id)) STRICT;
      CREATE TABLE IF NOT EXISTS memory_episodes (
        run_id TEXT PRIMARY KEY REFERENCES runs(id), task_id TEXT NOT NULL REFERENCES memory_tasks(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_episodes_task ON memory_episodes(task_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_episode_index USING fts5(run_id UNINDEXED, body, tokenize=trigram);
    `);
  }

  /** Called exclusively by `packages/agent/migrations/` during legacy DB upgrades. */
  migrateLegacyFlatTable() {
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory'").get()) {
      const oldRows = this.db.prepare("SELECT scope, key, value, source, updated_at AS updatedAt FROM memory ORDER BY updated_at")
        .all() as unknown as Memory[];
      for (const row of oldRows) this.write({ ...row, operation: "save", effectiveAt: row.updatedAt }, row.updatedAt);
      this.db.exec("DROP TABLE memory");
    }
  }

  item(scope: string, key: string) {
    return this.db.prepare("SELECT id, scope, key, kind, forgotten FROM memory_items WHERE scope_id = ? AND key_id = ?")
      .get(describeMemoryScope(scope).id, normalizeMemoryName(key)) as unknown as Item | undefined;
  }

  byId(id: string) {
    return this.db.prepare("SELECT id, scope, key, kind, forgotten FROM memory_items WHERE id = ? AND forgotten = 0")
      .get(id) as unknown as Item | undefined;
  }

  current(at = Date.now(), itemId?: string) {
    return this.db.prepare(`SELECT ${versionFields} FROM memory_items i JOIN memory_versions v ON v.item_id = i.id
      WHERE i.forgotten = 0 AND v.corrected = 0 AND (? IS NULL OR i.id = ?)
        AND (v.valid_from IS NULL OR v.valid_from <= ?) AND (v.valid_until IS NULL OR v.valid_until > ?)
      ORDER BY v.recorded_at DESC, v.version DESC`)
      .all(itemId ?? null, itemId ?? null, at, at) as unknown as MemoryVersion[];
  }

  list() {
    return this.current().map(asMemory);
  }

  graph(at = Date.now()): MemoryGraph {
    const graphNodes = `
      SELECT i.id, i.scope, i.key, i.kind, v.version, ${temporalFields}, substr(trim(v.value), 1, 120) AS value,
        (v.valid_from IS NULL OR v.valid_from <= ?1) AND (v.valid_until IS NULL OR v.valid_until > ?1) AS active
      FROM memory_items i JOIN memory_versions v ON v.version = COALESCE(
        (SELECT version FROM memory_versions
          WHERE item_id = i.id AND corrected = 0 AND (valid_from IS NULL OR valid_from <= ?1)
            AND (valid_until IS NULL OR valid_until > ?1) ORDER BY version DESC LIMIT 1),
        (SELECT version FROM memory_versions WHERE item_id = i.id AND corrected = 0 ORDER BY version DESC LIMIT 1))
      WHERE i.forgotten = 0`;
    const rows = this.db.prepare(graphNodes).all({ 1: at }) as unknown as
      (Omit<MemoryGraph["nodes"][number], "active" | "title"> & { active: number; value: string })[];
    const links = this.db.prepare(`
      WITH nodes AS (${graphNodes})
      SELECT source.id AS source, target.id AS target, relation.kind,
        relation.version AS sourceVersion, relation.target_version AS targetVersion
      FROM nodes source JOIN memory_relations relation ON relation.version = source.version
      JOIN memory_versions version ON version.version = relation.target_version AND version.corrected = 0
      JOIN memory_items target ON target.id = version.item_id AND target.forgotten = 0
      WHERE relation.kind IN ('caused_by', 'depends_on')
    `).all({ 1: at }) as unknown as MemoryGraphLink[];
    return {
      nodes: rows.map(({ active, value, ...row }) => ({
        ...row, title: boundText(value.trim().replace(/\s+/g, " ") || row.key, 150), active: active === 1,
      })),
      links,
    };
  }

  graphVersions(id: string, version?: number): MemoryGraphVersion[] {
    const timeline = this.timeline(id);
    if (version === undefined || timeline.some((entry) => entry.version === version)) return timeline;
    const referenced = this.db.prepare(`SELECT ${versionFields} FROM memory_items i JOIN memory_versions v ON v.item_id = i.id
      WHERE i.id = ? AND i.forgotten = 0 AND v.version = ?`).get(id, version) as unknown as MemoryVersion | undefined;
    return referenced ? [...timeline, referenced].sort((a, b) => b.version - a.version) : timeline;
  }

  timeline(id: string) {
    return this.db.prepare(`SELECT ${versionFields} FROM memory_items i JOIN memory_versions v ON v.item_id = i.id
      WHERE i.id = ? AND i.forgotten = 0 ORDER BY v.version DESC LIMIT 12`).all(id) as unknown as MemoryVersion[];
  }

  searchable(view: MemoryView, at?: number) {
    if (view !== "timeline" || at !== undefined) return this.current(at);
    return this.db.prepare(`SELECT ${versionFields} FROM memory_items i JOIN memory_versions v ON v.item_id = i.id
      WHERE i.forgotten = 0 AND v.version = (SELECT max(version) FROM memory_versions WHERE item_id = i.id)
      ORDER BY v.version DESC`).all() as unknown as MemoryVersion[];
  }

  why(version: MemoryVersion | undefined) {
    if (!version) return [];
    return this.db.prepare(`SELECT ${versionFields}, r.kind AS relation FROM memory_relations r
      JOIN memory_versions v ON v.version = r.target_version JOIN memory_items i ON i.id = v.item_id
      WHERE r.version = ? AND i.forgotten = 0 AND v.corrected = 0 ORDER BY r.kind, i.key LIMIT 6`)
      .all(version.version) as unknown as (MemoryVersion & { relation: MemoryRelation })[];
  }

  write(change: MemoryChange, now = Date.now()) {
    let item = this.item(change.scope, change.key);
    const previous = item && !item.forgotten ? this.timeline(item.id)[0] : undefined;
    if (change.expectedVersion !== undefined && change.expectedVersion !== previous?.version) {
      throw new Error("该记忆已变更，请先读取最新版本。");
    }
    if (change.operation === "forget") {
      if (!item || item.forgotten) return { status: "missing", previous };
      this.db.prepare("UPDATE memory_items SET forgotten = 1 WHERE id = ?").run(item.id);
      // A source quote attached to a relation may repeat the forgotten value.
      this.db.prepare(`UPDATE memory_versions SET message_id = NULL, quote = NULL, time_expression = NULL WHERE version IN (
        SELECT r.version FROM memory_relations r JOIN memory_versions v ON v.version = r.target_version WHERE v.item_id = ?
      )`).run(item.id);
      this.db.prepare("DELETE FROM memory_versions WHERE item_id = ?").run(item.id);
      return { status: "forgotten", previous };
    }
    if (!previous && change.operation !== "save") return { status: "missing", previous };
    const effectiveAt = change.effectiveAt ?? now;
    if (change.operation === "end") {
      if (!previous || (previous.validUntil !== null && previous.validUntil <= effectiveAt)) {
        return { status: "unchanged", previous, record: previous };
      }
      if (previous.validFrom !== null && effectiveAt < previous.validFrom) throw new Error("结束时间早于生效时间。");
      this.db.prepare("UPDATE memory_versions SET valid_until = ?, revised_at = ?, revised_by = ? WHERE version = ?")
        .run(effectiveAt, now, change.evidence?.messageId ?? null, previous.version);
      return { status: "ended", previous };
    }
    if (change.value === undefined) throw new Error("记忆内容不能为空。");
    const validFrom = change.operation === "correct" && change.effectiveAt === undefined ? previous?.validFrom ?? null
      : effectiveAt;
    // A new report after expiry can start a new interval. Editing a live record keeps its deadline.
    const startsAfterExpiry = change.operation === "save" && previous?.validUntil != null && previous.validUntil <= effectiveAt;
    const validUntil = change.validUntil === undefined ? (startsAfterExpiry ? null : previous?.validUntil ?? null) : change.validUntil;
    const temporality = change.temporality ?? previous?.temporality ?? "unspecified";
    const timeExpression = change.timeExpression ?? null;
    if (timeExpression !== null && (!timeExpression.trim() || !change.evidence?.quote.includes(timeExpression))) {
      throw new Error("记忆中的时间表述须来自用户原话。");
    }
    if (validUntil !== null && validUntil <= (validFrom ?? now)) throw new Error("结束时间须晚于生效时间。");
    const freshTemporalReport = change.evidence && change.evidence.messageId !== previous?.messageId &&
      (temporality === "recent" || timeExpression !== null);
    if (previous && previous.value === change.value && previous.kind === (change.kind ?? previous.kind) &&
        change.operation === "save" && previous.validUntil === validUntil && change.effectiveAt === undefined && !change.relation &&
        previous.temporality === temporality && (!change.evidence || previous.timeExpression === timeExpression) && !freshTemporalReport) {
      return { status: "unchanged", previous, record: previous };
    }
    if (!item || item.forgotten) {
      const liveAll = this.current(now);
      if (liveAll.length >= 1024) throw new Error("长期记忆已达上限（1024 条），请先清理旧记忆再添加。");
      const scopeId = describeMemoryScope(change.scope).id;
      const liveInScope = liveAll.filter((m) => describeMemoryScope(m.scope).id === scopeId);
      if (liveInScope.length >= 256) throw new Error("当前作用域的长期记忆已达 256 条上限，请先移除一条再添加。");
      const id = item?.id ?? randomUUID();
      this.db.prepare(`INSERT INTO memory_items (id, scope, scope_id, key, key_id, kind)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope_id, key_id) DO UPDATE SET forgotten = 0, kind = excluded.kind`)
        .run(id, change.scope, scopeId, change.key, normalizeMemoryName(change.key), change.kind ?? "preference");
      item = this.item(change.scope, change.key)!;
    } else if (change.kind && change.kind !== item.kind) {
      throw new Error("请为不同类型的记忆使用独立名称。");
    }
    if (change.relation && (!this.byId(change.relation.targetId) || change.relation.targetId === item.id)) {
      throw new Error("关联的记忆无效。");
    }
    if (previous) {
      if (change.operation === "correct") {
        this.db.prepare("UPDATE memory_versions SET corrected = 1, revised_at = ?, revised_by = ? WHERE version = ?")
          .run(now, change.evidence?.messageId ?? null, previous.version);
      } else {
        if (previous.validFrom !== null && effectiveAt < previous.validFrom) throw new Error("变更时间早于上一版本生效时间。");
        this.db.prepare(`UPDATE memory_versions SET valid_until = ?, revised_at = ?, revised_by = ?
          WHERE version = ? AND (valid_until IS NULL OR valid_until > ?)`)
          .run(effectiveAt, now, change.evidence?.messageId ?? null, previous.version, effectiveAt);
      }
    }
    const result = this.db.prepare(`INSERT INTO memory_versions
      (item_id, value, source, valid_from, valid_until, recorded_at, message_id, quote, temporality, time_expression)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(item.id, change.value, change.source, previous && change.operation !== "correct" ? effectiveAt : validFrom,
        validUntil, now, change.evidence?.messageId ?? null, change.evidence?.quote ?? null, temporality, timeExpression);
    if (previous) {
      this.db.prepare(`INSERT INTO memory_relations
        SELECT ?, target_version, kind FROM memory_relations WHERE version = ? AND (? IS NULL OR kind != ?)`)
        .run(result.lastInsertRowid, previous.version, change.relation?.kind ?? null, change.relation?.kind ?? null);
    }
    if (change.relation) {
      const target = this.timeline(change.relation.targetId)[0];
      if (!target || target.corrected) throw new Error("关联记忆没有可用版本。");
      this.db.prepare("INSERT INTO memory_relations VALUES (?, ?, ?)")
        .run(result.lastInsertRowid, target.version, change.relation.kind);
    }
    const record = this.timeline(item.id)[0]!;
    return { status: previous ? "updated" : "saved", previous, record };
  }

  /**
   * Cleanly undoes an overwritten memory version: marks the undone latest version `corrected = 1`
   * and restores the previous value while preserving its original `source`, `temporality`,
   * `timeExpression`, `validFrom`, and `validUntil` metadata instead of stamping `source = "user"`.
   */
  rollbackLatestVersion(scope: string, key: string, previousValue: string, now = Date.now()) {
    const item = this.item(scope, key);
    if (!item || item.forgotten) {
      return this.write({ operation: "save", scope, key, value: previousValue, source: "rollback" }, now);
    }
    const versions = this.timeline(item.id);
    const latest = versions[0];
    if (!latest) {
      return this.write({ operation: "save", scope, key, value: previousValue, source: "rollback" }, now);
    }
    if (!latest.corrected && latest.value === previousValue) {
      return { status: "unchanged" as const, previous: latest, record: latest };
    }
    const prior = versions.slice(1).find((v) => !v.corrected && v.value === previousValue)
      ?? versions.slice(1).find((v) => !v.corrected);
    if (!latest.corrected) {
      this.db.prepare("UPDATE memory_versions SET corrected = 1, revised_at = ?, revised_by = NULL WHERE version = ?")
        .run(now, latest.version);
    }
    const restoredValidFrom = prior?.validFrom ?? latest.validFrom ?? now;
    const restoredValidUntil = latest.validUntil !== null && latest.validUntil > now ? latest.validUntil : null;
    const restoredSource = prior?.source ?? "rollback";
    const restoredTemporality = prior?.temporality ?? latest.temporality ?? "unspecified";
    const restoredTimeExpr = prior?.timeExpression ?? null;
    const result = this.db.prepare(`INSERT INTO memory_versions
      (item_id, value, source, valid_from, valid_until, recorded_at, message_id, quote, temporality, time_expression)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        item.id,
        previousValue,
        restoredSource,
        restoredValidFrom,
        restoredValidUntil,
        now,
        prior?.messageId ?? null,
        prior?.quote ?? null,
        restoredTemporality,
        restoredTimeExpr,
      );
    if (prior) {
      this.db.prepare(`INSERT OR IGNORE INTO memory_relations
        SELECT ?, target_version, kind FROM memory_relations WHERE version = ?`)
        .run(result.lastInsertRowid, prior.version);
    }
    const record = this.timeline(item.id)[0]!;
    return { status: "updated" as const, previous: latest, record };
  }

  scopes(afterRowId = 0) {
    return this.db.prepare(`SELECT scope FROM memory_items WHERE forgotten = 0 AND scope_id NOT LIKE 'task:%'
      UNION SELECT t.scope FROM memory_tasks t WHERE t.scope != 'global' AND ${TASK_IN_SEGMENT}`)
      .all(afterRowId).map(({ scope }) => String(scope));
  }

  aliases() {
    return this.db.prepare("SELECT scope_id AS scope, alias FROM memory_aliases ORDER BY scope_id, alias")
      .all() as unknown as { scope: string; alias: string }[];
  }

  addAlias(scope: string, alias: string) {
    const scopeId = describeMemoryScope(scope).id;
    const normalized = normalizeMemoryName(alias);
    const existing = this.db.prepare("SELECT scope_id FROM memory_aliases WHERE alias = ?").get(normalized);
    if (existing && existing.scope_id !== scopeId) throw new Error("该别名已经用于另一个记忆范围。");
    this.db.prepare("INSERT OR IGNORE INTO memory_aliases VALUES (?, ?)").run(scopeId, normalized);
  }

  taskForRun(runId: string) {
    return this.db.prepare(`SELECT t.id, t.scope FROM memory_task_runs tr
      JOIN memory_tasks t ON t.id = tr.task_id WHERE tr.run_id = ?`).get(runId) as unknown as Task | undefined;
  }

  resolveTask(
    request: string, scopes: string[], aliases: ReturnType<MemoryStore["aliases"]>, scope: string, afterRowId = 0,
  ): Task & { ambiguous?: boolean } {
    const explicitScope = scopes.filter((candidate) => memoryScopeMentions(request, candidate, aliases));
    const isContinuation = CONTINUATION.test(request.trim());
    const { id: scopeId, name } = describeMemoryScope(scope);
    const names = [name, ...aliases.filter(({ scope: owner }) => owner === scopeId).map(({ alias }) => alias)];
    let query = normalizeMemoryName(request);
    for (const label of names) if (label) query = query.replaceAll(label, " ");
    if (isContinuation || explicitScope.length === 1) {
      const matches = this.searchEpisodes(query, (candidate) => candidate === scope, afterRowId);
      const taskIds = [...new Set(matches.map(({ taskId }) => taskId))];
      if (taskIds.length === 1) return { id: taskIds[0]!, scope };
    }
    let ambiguous = false;
    if (isContinuation) {
      const recent = this.db.prepare(`SELECT t.id, t.scope FROM memory_tasks t
        WHERE t.scope = ? AND ${TASK_IN_SEGMENT} ORDER BY t.updated_at DESC LIMIT 2`)
        .all(scope, afterRowId) as unknown as Task[];
      const hasOtherScopes = scope === "global" &&
        this.db.prepare(`SELECT 1 FROM memory_tasks t WHERE t.scope != 'global' AND ${TASK_IN_SEGMENT} LIMIT 1`)
          .get(afterRowId) !== undefined;
      if (!hasOtherScopes && recent.length === 1) return recent[0]!;
      ambiguous = recent.length > 1 || hasOtherScopes;
    }
    const task = { id: randomUUID(), scope };
    this.db.prepare("INSERT INTO memory_tasks VALUES (?, ?, ?)").run(task.id, task.scope, Date.now());
    return { ...task, ambiguous };
  }

  assignScope(runId: string, scope: string) {
    const task = this.taskForRun(runId);
    if (!task || describeMemoryScope(task.scope).priority >= describeMemoryScope(scope).priority) return;
    const count = this.db.prepare("SELECT count(*) AS n FROM memory_task_runs WHERE task_id = ?").get(task.id)?.n;
    if (count === 1) {
      this.db.prepare("UPDATE memory_tasks SET scope = ? WHERE id = ?").run(scope, task.id);
      return;
    }
    const id = randomUUID();
    this.db.prepare("INSERT INTO memory_tasks VALUES (?, ?, ?)").run(id, scope, Date.now());
    this.bindTask(runId, id);
  }

  bindTask(runId: string, taskId: string) {
    this.db.prepare(`INSERT INTO memory_task_runs VALUES (?, ?)
      ON CONFLICT(run_id) DO UPDATE SET task_id = excluded.task_id`).run(runId, taskId);
    this.db.prepare("UPDATE memory_tasks SET updated_at = ? WHERE id = ?").run(Date.now(), taskId);
  }

  enqueue(runId: string) {
    this.db.prepare("INSERT OR IGNORE INTO memory_jobs VALUES (?)").run(runId);
  }

  drainOne() {
    const pending = this.db.prepare(`SELECT job.run_id AS runId, r.topic_id AS topicId
      FROM memory_jobs job JOIN runs r ON r.id = job.run_id ORDER BY job.rowid LIMIT 1`)
      .get() as { runId: string; topicId: string | null } | undefined;
    if (!pending) return false;
    if (pending.topicId) {
      this.db.prepare("DELETE FROM memory_jobs WHERE run_id = ?").run(pending.runId);
      return true;
    }
    let task = this.taskForRun(pending.runId);
    if (!task) {
      const scopes = this.db.prepare("SELECT scope FROM run_memory WHERE run_id = ? AND scope != 'global'").all(pending.runId)
        .map(({ scope }) => String(scope));
      const projects = [...new Set(scopes.map((scope) => describeMemoryScope(scope).id))];
      const scope = projects.length === 1 ? projects[0]! : "global";
      task = { id: randomUUID(), scope };
      this.db.prepare("INSERT INTO memory_tasks VALUES (?, ?, ?)").run(task.id, scope, Date.now());
      this.bindTask(pending.runId, task.id);
    }
    const request = this.db.prepare(`SELECT m.text, r.reinject FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE m.run_id = ? AND m.role = 'user'`).get(pending.runId);
    const first = this.db.prepare("INSERT OR IGNORE INTO memory_episodes VALUES (?, ?)").run(pending.runId, task.id);
    if (first.changes && request?.reinject && typeof request.text === "string" && !CREDENTIAL_IN_MEMORY.test(request.text)) {
      this.db.prepare("INSERT INTO memory_episode_index VALUES (?, ?)")
        .run(pending.runId, normalizeMemoryName(boundText(request.text, 3_000)));
    }
    this.db.prepare("DELETE FROM memory_jobs WHERE run_id = ?").run(pending.runId);
    return true;
  }

  private episode(runId: string): Episode | undefined {
    const row = this.db.prepare(`SELECT e.run_id AS runId, e.task_id AS taskId, t.scope, m.text AS title, r.status,
      r.updated_at AS at, r.reinject AND NOT EXISTS (
        SELECT 1 FROM run_memory_versions rv LEFT JOIN memory_versions mv ON mv.version = rv.version
        WHERE rv.run_id = r.id AND (mv.version IS NULL OR mv.corrected = 1 OR mv.valid_until <= ?)
      ) AS reinject FROM memory_episodes e JOIN memory_tasks t ON t.id = e.task_id
      JOIN runs r ON r.id = e.run_id JOIN messages m ON m.id = r.user_id
      WHERE e.run_id = ? AND r.topic_id IS NULL`).get(Date.now(), runId) as unknown as (Omit<Episode, "tools" | "refs"> & { reinject: number }) | undefined;
    if (!row) return undefined;
    const tools = (this.db.prepare(`SELECT id, name, status FROM tool_executions WHERE run_id = ? AND status != 'running'
      ORDER BY rowid LIMIT 12`).all(runId) as unknown as Episode["tools"])
      .filter(({ name }) => !BUILTIN_NAMES.has(canonicalToolName(name)));
    const refs = this.db.prepare("SELECT id FROM artifacts WHERE run_id = ? ORDER BY rowid LIMIT 8").all(runId)
      .map(({ id }) => String(id));
    const { reinject, ...result } = row;
    return { ...result, title: reinject && !CREDENTIAL_IN_MEMORY.test(result.title) ? boundText(result.title.split(/\n/)[0]!, 180) : "此前的任务", tools, refs };
  }

  taskEpisodes(id: string, afterRowId = 0) {
    return this.db.prepare(`SELECT e.run_id AS runId FROM memory_episodes e JOIN runs r ON r.id = e.run_id
      WHERE e.task_id = ? AND r.topic_id IS NULL AND r.rowid > ? ORDER BY e.rowid DESC LIMIT 3`)
      .all(id, afterRowId).flatMap(({ runId }) => this.episode(String(runId)) ?? []);
  }

  searchEpisodes(query: string, matchesScope: (scope: string) => boolean, afterRowId = 0) {
    const text = query.trim().replace(CONTINUATION, "").trim();
    const terms = textTerms(text).filter((term) => term.length >= 3 &&
      !/^(?:the|and|for|please|previous|last|yesterday|that|task|project|what|happened)$/.test(term));
    if (!terms.length) return [];
    const expression = terms.map((term) => '"' + term.replaceAll('"', '""') + '"').join(" OR ");
    const rows = this.db.prepare(`SELECT f.run_id AS runId, t.scope FROM memory_episode_index f
      JOIN memory_episodes e ON e.run_id = f.run_id JOIN memory_tasks t ON t.id = e.task_id
      JOIN runs r ON r.id = e.run_id WHERE memory_episode_index MATCH ? AND r.topic_id IS NULL AND r.rowid > ? ORDER BY rank LIMIT 80`)
      .all(expression, afterRowId);
    return rows.filter(({ scope }) => matchesScope(String(scope))).slice(0, 8)
      .flatMap(({ runId }) => this.episode(String(runId)) ?? []);
  }

  removeIndex(runIds: string[]) {
    const remove = this.db.prepare("DELETE FROM memory_episode_index WHERE run_id = ?");
    for (const id of runIds) remove.run(id);
  }
}

export function searchMemory(versions: MemoryVersion[], query: string, matchesScope: (scope: string) => boolean) {
  return matchingMemories(versions.filter(({ scope }) => matchesScope(scope)), query)
    .slice(0, 8).map(({ id, version, scope, key, kind, value, temporality, timeExpression, reportedAt, validFrom, validUntil }) => ({
      id, version, scope, key, kind, value: boundText(value, 300), temporality, timeExpression, reportedAt, validFrom, validUntil,
    }));
}
