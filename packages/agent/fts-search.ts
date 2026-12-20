import type { DatabaseSync } from "node:sqlite";
import { stripProactiveHints } from "./text-sanitize.ts";

export type FtsEntityKind = "message" | "memory" | "document" | "task" | "wiki";

export interface FtsSearchHit {
  kind: FtsEntityKind;
  entityId: string;
  title: string;
  body: string;
  orgId: string;
  updatedAt: number;
  rank: number;
}

/**
 * Generates overlapping CJK 2-grams alongside space-delimited Latin tokens so
 * SQLite FTS5 `unicode61` tokenizer matches Chinese phrases with BM25 accuracy.
 */
export function buildCjkBigrams(text: string): string {
  const grams: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!seen.has(bi)) {
        seen.add(bi);
        grams.push(bi);
        if (grams.length >= 400) return grams.join(" ");
      }
    }
  }
  return grams.join(" ");
}

export function buildFtsMatchQuery(rawQuery: string): string {
  const clean = rawQuery.trim();
  if (!clean) return "";
  const clauses: string[] = [];

  // English / alphanumeric terms (prefix search when >= 3 chars)
  for (const m of clean.toLowerCase().matchAll(/[a-z0-9_+#.-]{2,32}/g)) {
    const safe = m[0].replace(/[^a-z0-9_]/g, "");
    if (safe.length >= 2) {
      clauses.push(safe.length >= 3 ? `"${safe}"*` : `"${safe}"`);
    }
  }

  // CJK 2-grams (or single CJK char fallback)
  const cjkRuns = [...clean.matchAll(/[\u4e00-\u9fff]+/g)].map((m) => m[0]);
  for (const run of cjkRuns) {
    if (run.length === 1) {
      clauses.push(`"${run}"`);
    } else {
      for (let i = 0; i <= Math.min(run.length - 2, 7); i += 1) {
        clauses.push(`"${run.slice(i, i + 2)}"`);
      }
    }
  }

  const dedup = [...new Set(clauses)].slice(0, 10);
  if (dedup.length === 0) return "";
  // Use OR across tokens so multi-term natural queries recall partial matches, ranked higher by BM25 when more terms match
  return dedup.join(" OR ");
}

export class WorkspaceFtsIndex {
  private readonly db: DatabaseSync;
  private enabled = false;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  isAvailable(): boolean {
    return this.enabled;
  }

  initialize(): void {
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS workspace_fts USING fts5(
          kind UNINDEXED,
          entity_id UNINDEXED,
          org_id UNINDEXED,
          updated_at UNINDEXED,
          title,
          body,
          cjk_grams,
          tokenize = 'unicode61 remove_diacritics 2'
        );
      `);
      this.enabled = true;
    } catch {
      this.enabled = false;
    }
  }

  upsert(entry: {
    kind: FtsEntityKind;
    entityId: string;
    orgId?: string | null;
    title: string;
    body: string;
    updatedAt: number;
  }): void {
    if (!this.enabled) return;
    const title = entry.title.slice(0, 500);
    const body = entry.body.slice(0, 12_000);
    const grams = buildCjkBigrams(`${title}\n${body}`);
    try {
      this.db.prepare("DELETE FROM workspace_fts WHERE kind = ? AND entity_id = ?")
        .run(entry.kind, entry.entityId);
      this.db.prepare(`INSERT INTO workspace_fts
        (kind, entity_id, org_id, updated_at, title, body, cjk_grams)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(entry.kind, entry.entityId, entry.orgId ?? "", String(entry.updatedAt), title, body, grams);
    } catch {
      // Non-fatal index maintenance error
    }
  }

  remove(kind: FtsEntityKind, entityId: string): void {
    if (!this.enabled) return;
    try {
      this.db.prepare("DELETE FROM workspace_fts WHERE kind = ? AND entity_id = ?")
        .run(kind, entityId);
    } catch {
      // Non-fatal
    }
  }

  removeByPrefix(kind: FtsEntityKind, prefix: string): void {
    if (!this.enabled || !prefix) return;
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    try {
      this.db.prepare("DELETE FROM workspace_fts WHERE kind = ? AND entity_id LIKE ? ESCAPE '\\'")
        .run(kind, `${escaped}%`);
    } catch {
      // Non-fatal
    }
  }

  search(params: {
    query: string;
    kind?: FtsEntityKind;
    orgId?: string;
    limit?: number;
  }): FtsSearchHit[] {
    if (!this.enabled) return [];
    const matchExpr = buildFtsMatchQuery(params.query);
    if (!matchExpr) return [];
    const cap = Math.max(1, Math.min(40, params.limit ?? 10));
    const where: string[] = ["workspace_fts MATCH ?"];
    const bind: (string | number)[] = [matchExpr];
    if (params.kind) {
      where.push("kind = ?");
      bind.push(params.kind);
    }
    if (params.orgId) {
      where.push("(org_id = ? OR org_id = '')");
      bind.push(params.orgId);
    }
    bind.push(cap);

    try {
      const rows = this.db.prepare(`
        SELECT kind, entity_id AS entityId, org_id AS orgId, updated_at AS updatedAt,
               title, body, bm25(workspace_fts, 3.0, 1.0, 2.0) AS rank
        FROM workspace_fts
        WHERE ${where.join(" AND ")}
        ORDER BY rank ASC, CAST(updated_at AS INTEGER) DESC
        LIMIT ?
      `).all(...bind) as Array<{
        kind: FtsEntityKind;
        entityId: string;
        orgId: string;
        updatedAt: string;
        title: string;
        body: string;
        rank: number;
      }>;
      return rows.map((row) => ({
        kind: row.kind,
        entityId: row.entityId,
        orgId: row.orgId,
        title: row.title,
        body: row.body,
        updatedAt: Number(row.updatedAt) || 0,
        rank: Number(row.rank) || 0,
      }));
    } catch {
      return [];
    }
  }

  backfillIfEmpty(): void {
    if (!this.enabled) return;
    try {
      const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM workspace_fts").get() as { n?: number } | undefined;
      if (Number(countRow?.n ?? 0) > 0) return;

      // Backfill recent tasks
      const tasks = this.db.prepare(`
        SELECT id, org_id AS orgId, title, text, boss_summary AS bossSummary, updated_at AS updatedAt
        FROM background_tasks
        WHERE task_kind = 'matter'
        ORDER BY updated_at DESC LIMIT 300
      `).all() as Array<{ id: string; orgId: string | null; title: string; text: string; bossSummary: string | null; updatedAt: number }>;
      for (const t of tasks) {
        this.upsert({
          kind: "task",
          entityId: t.id,
          orgId: t.orgId,
          title: t.title,
          body: [t.text, t.bossSummary ?? ""].filter(Boolean).join("\n"),
          updatedAt: t.updatedAt,
        });
      }

      // Backfill documents
      const docs = this.db.prepare(`
        SELECT id, org_id AS orgId, title, doc_key AS docKey, content, updated_at AS updatedAt
        FROM matter_documents
        WHERE status != 'archived'
        ORDER BY updated_at DESC LIMIT 300
      `).all() as Array<{ id: string; orgId: string | null; title: string; docKey: string; content: string; updatedAt: number }>;
      for (const d of docs) {
        this.upsert({
          kind: "document",
          entityId: d.id,
          orgId: d.orgId,
          title: `${d.title} ${d.docKey}`,
          body: d.content,
          updatedAt: d.updatedAt,
        });
      }

      // Backfill recent foreground messages
      const msgs = this.db.prepare(`
        SELECT m.id, c.org_id AS orgId, COALESCE(c.title, '') AS title, m.role, m.text, m.created_at AS createdAt
        FROM messages m
        JOIN runs r ON r.id = m.run_id
        LEFT JOIN channels c ON c.id = m.channel_id
        WHERE r.background_task_id IS NULL AND trim(m.text) != ''
        ORDER BY m.created_at DESC LIMIT 500
      `).all() as Array<{ id: string; orgId: string | null; title: string; role: string; text: string; createdAt: number }>;
      for (const m of msgs) {
        this.upsert({
          kind: "message",
          entityId: m.id,
          orgId: m.orgId,
          title: m.title,
          body: m.role === "assistant" ? stripProactiveHints(m.text) : m.text,
          updatedAt: m.createdAt,
        });
      }
    } catch {
      // Best-effort backfill
    }
  }
}
