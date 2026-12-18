import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  StagedActionInput,
  StagedActionRecord,
  StagedActionStatus,
  StagedActionType,
} from "./protocol.ts";

const DEFAULT_ORDER_BY_TYPE: Record<StagedActionType, number> = {
  workspace_apply: 10,
  git_create_pr: 20,
  project_wiki_write: 30,
  feishu_bitable_update: 40,
  feishu_bitable_create: 45,
  feishu_doc_comment: 50,
  github_issue_comment: 55,
  connector_reply: 60,
  micro_tool_run: 70,
};

export const VALID_STAGED_ACTION_TYPES = new Set<StagedActionType>([
  "workspace_apply",
  "git_create_pr",
  "feishu_bitable_update",
  "feishu_bitable_create",
  "feishu_doc_comment",
  "connector_reply",
  "github_issue_comment",
  "project_wiki_write",
  "micro_tool_run",
]);

export function isStagedActionType(raw: unknown): raw is StagedActionType {
  return typeof raw === "string" && VALID_STAGED_ACTION_TYPES.has(raw as StagedActionType);
}

export function formatStagedActionTypeLabel(type: StagedActionType): string {
  switch (type) {
    case "workspace_apply": return "应用改动到目录";
    case "git_create_pr": return "推送分支并提 PR";
    case "feishu_bitable_update": return "更新飞书表格";
    case "feishu_bitable_create": return "新增飞书记录";
    case "feishu_doc_comment": return "飞书文档评论";
    case "connector_reply": return "发送外部消息";
    case "github_issue_comment": return "GitHub 评论";
    case "project_wiki_write": return "写入项目 Wiki";
    case "micro_tool_run": return "运行小工具动作";
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

type StagedActionRow = {
  id: string;
  org_id: string | null;
  matter_id: string | null;
  flow_id: string | null;
  signal_source_id: string | null;
  signal_entity_key: string | null;
  agent_id: string | null;
  action_type: string;
  title: string;
  summary: string | null;
  params_json: string;
  origin_url: string | null;
  status: string;
  selected: number;
  order_index: number;
  result_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  executed_at: number | null;
};

export class StagedActionStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS staged_actions (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        matter_id TEXT,
        flow_id TEXT,
        signal_source_id TEXT,
        signal_entity_key TEXT,
        agent_id TEXT,
        action_type TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT,
        params_json TEXT NOT NULL DEFAULT '{}',
        origin_url TEXT,
        status TEXT NOT NULL DEFAULT 'staged',
        selected INTEGER NOT NULL DEFAULT 1,
        order_index INTEGER NOT NULL DEFAULT 50,
        result_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        executed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_staged_actions_matter
        ON staged_actions(matter_id, status, order_index ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_staged_actions_status
        ON staged_actions(org_id, status, created_at DESC);
    `);
  }

  private mapRow(row: StagedActionRow): StagedActionRecord {
    const actionType = isStagedActionType(row.action_type) ? row.action_type : "micro_tool_run";
    const status = (["staged", "executing", "executed", "failed", "cancelled"] as const).includes(row.status as StagedActionStatus)
      ? (row.status as StagedActionStatus)
      : "staged";
    return {
      id: row.id,
      ...(row.org_id ? { orgId: row.org_id } : {}),
      ...(row.matter_id ? { matterId: row.matter_id } : {}),
      ...(row.flow_id ? { flowId: row.flow_id } : {}),
      ...(row.signal_source_id ? { signalSourceId: row.signal_source_id } : {}),
      ...(row.signal_entity_key ? { signalEntityKey: row.signal_entity_key } : {}),
      ...(row.agent_id ? { agentId: row.agent_id } : {}),
      actionType,
      title: row.title,
      ...(row.summary ? { summary: row.summary } : {}),
      params: parseJsonObject(row.params_json),
      ...(row.origin_url ? { originUrl: row.origin_url } : {}),
      status,
      selected: Boolean(row.selected),
      orderIndex: Number(row.order_index) || 50,
      ...(row.result_json ? { result: parseJsonObject(row.result_json) } : {}),
      ...(row.error ? { error: row.error } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(row.executed_at != null ? { executedAt: Number(row.executed_at) } : {}),
    };
  }

  create(input: StagedActionInput, now = Date.now()): StagedActionRecord {
    if (!isStagedActionType(input.actionType)) {
      throw new Error(`不支持的暂存动作类型：${String(input.actionType)}`);
    }
    const id = `stg:${randomUUID()}`;
    const orderIndex = typeof input.orderIndex === "number" && Number.isFinite(input.orderIndex)
      ? Math.floor(input.orderIndex)
      : DEFAULT_ORDER_BY_TYPE[input.actionType];
    const selected = input.selected !== false ? 1 : 0;
    const title = input.title.trim() || formatStagedActionTypeLabel(input.actionType);
    const summary = input.summary?.trim() || null;

    this.db.prepare(`
      INSERT INTO staged_actions (
        id, org_id, matter_id, flow_id, signal_source_id, signal_entity_key, agent_id,
        action_type, title, summary, params_json, origin_url,
        status, selected, order_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?)
    `).run(
      id,
      input.orgId?.trim() || null,
      input.matterId?.trim() || null,
      input.flowId?.trim() || null,
      input.signalSourceId?.trim() || null,
      input.signalEntityKey?.trim() || null,
      input.agentId?.trim() || null,
      input.actionType,
      title,
      summary,
      JSON.stringify(input.params ?? {}),
      input.originUrl?.trim() || null,
      selected,
      orderIndex,
      now,
      now,
    );
    return this.get(id)!;
  }

  get(id: string): StagedActionRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM staged_actions WHERE id = ?`).get(id) as StagedActionRow | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  list(filter: {
    orgId?: string;
    matterId?: string;
    flowId?: string;
    status?: StagedActionStatus | StagedActionStatus[];
    standaloneOnly?: boolean;
    limit?: number;
  } = {}): StagedActionRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.orgId) {
      clauses.push("(org_id = ? OR org_id IS NULL)");
      params.push(filter.orgId);
    }
    if (filter.matterId) {
      clauses.push("matter_id = ?");
      params.push(filter.matterId);
    }
    if (filter.standaloneOnly) {
      clauses.push("(matter_id IS NULL OR matter_id = '')");
    }
    if (filter.flowId) {
      clauses.push("flow_id = ?");
      params.push(filter.flowId);
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length > 0) {
        clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(300, Math.floor(filter.limit ?? 100)));
    const orderBy = filter.matterId
      ? "ORDER BY order_index ASC, created_at ASC"
      : "ORDER BY CASE WHEN status IN ('staged', 'failed') THEN 0 ELSE 1 END, created_at DESC";
    const rows = this.db.prepare(
      `SELECT * FROM staged_actions ${where} ${orderBy} LIMIT ?`,
    ).all(...(params as []), limit) as StagedActionRow[];
    return rows.map((r) => this.mapRow(r));
  }

  update(
    id: string,
    patch: {
      title?: string;
      summary?: string;
      params?: Record<string, unknown>;
      selected?: boolean;
    },
    now = Date.now(),
  ): StagedActionRecord {
    const existing = this.get(id);
    if (!existing) throw new Error(`未找到暂存动作：${id}`);
    if (existing.status === "executed") {
      throw new Error("该动作已执行完成，不可修改。");
    }
    const nextTitle = patch.title !== undefined ? (patch.title.trim() || existing.title) : existing.title;
    const nextSummary = patch.summary !== undefined ? (patch.summary.trim() || null) : (existing.summary ?? null);
    const nextParams = patch.params !== undefined ? patch.params : existing.params;
    const nextSelected = patch.selected !== undefined ? (patch.selected ? 1 : 0) : (existing.selected ? 1 : 0);
    this.db.prepare(`
      UPDATE staged_actions
      SET title = ?, summary = ?, params_json = ?, selected = ?, updated_at = ?
      WHERE id = ?
    `).run(nextTitle, nextSummary, JSON.stringify(nextParams), nextSelected, now, id);
    return this.get(id)!;
  }

  setStatus(
    id: string,
    status: StagedActionStatus,
    extra: { result?: Record<string, unknown>; error?: string | null; executedAt?: number } = {},
    now = Date.now(),
  ): StagedActionRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    this.db.prepare(`
      UPDATE staged_actions
      SET status = ?,
          result_json = COALESCE(?, result_json),
          error = ?,
          executed_at = COALESCE(?, executed_at),
          updated_at = ?
      WHERE id = ?
    `).run(
      status,
      extra.result ? JSON.stringify(extra.result) : null,
      extra.error === undefined ? (existing.error ?? null) : extra.error,
      extra.executedAt ?? null,
      now,
      id,
    );
    return this.get(id);
  }

  cancel(id: string, now = Date.now()): StagedActionRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    if (existing.status === "executed") return existing;
    return this.setStatus(id, "cancelled", { error: null }, now);
  }

  cancelMany(ids: string[], now = Date.now()): number {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => "?").join(", ");
    const res = this.db.prepare(`
      UPDATE staged_actions
      SET status = 'cancelled', error = NULL, updated_at = ?
      WHERE id IN (${placeholders}) AND status IN ('staged', 'failed')
    `).run(now, ...unique);
    return Number(res.changes) || 0;
  }

  cancelAllForMatter(matterId: string, now = Date.now()): number {
    const res = this.db.prepare(`
      UPDATE staged_actions
      SET status = 'cancelled', updated_at = ?
      WHERE matter_id = ? AND status IN ('staged', 'failed')
    `).run(now, matterId);
    return Number(res.changes) || 0;
  }

  countPendingByMatter(orgId?: string): Map<string, number> {
    const sql = orgId
      ? `SELECT matter_id, COUNT(*) AS cnt FROM staged_actions WHERE (org_id = ? OR org_id IS NULL) AND matter_id IS NOT NULL AND status IN ('staged', 'failed') GROUP BY matter_id`
      : `SELECT matter_id, COUNT(*) AS cnt FROM staged_actions WHERE matter_id IS NOT NULL AND status IN ('staged', 'failed') GROUP BY matter_id`;
    const rows = (orgId ? this.db.prepare(sql).all(orgId) : this.db.prepare(sql).all()) as Array<{
      matter_id: string;
      cnt: number;
    }>;
    const out = new Map<string, number>();
    for (const r of rows) {
      if (r.matter_id) out.set(r.matter_id, Number(r.cnt) || 0);
    }
    return out;
  }
}
