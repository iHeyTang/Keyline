import { randomUUID } from "node:crypto";
import { mkdirSync, openSync, closeSync, readSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeCheckpoint } from "./context.ts";
import { CREDENTIAL_IN_MEMORY, MemoryStore, type MemoryChange } from "./memory.ts";
import { WEB_SEARCH_HISTORY_NAMES, canonicalToolName } from "./tool-names.ts";
import {
  MAX_ARTIFACT_READ_BYTES, MAX_UPLOAD_BYTES, boundText,
  type Artifact, type Checkpoint, type ConversationMessage, type ExtensionHandoff, type Memory, type Run,
  type RunStatus, type Send, type Snapshot, type ThinkingStep, type ToolExecution,
} from "./protocol.ts";

interface ArtifactRecord extends Artifact {
  runId: string | null;
}

interface ArchivedTurn {
  runId: string;
  createdAt: number;
  status: RunStatus;
  request: string;
  reply?: string;
  refs: Artifact[];
}

export interface HistoricalRun extends Omit<Run, "tools" | "artifacts" | "thinking" | "phase" | "draftText"> {
  userId: string;
  assistantId: string;
  userText: string;
  assistantText: string | null;
  checkpoint: Checkpoint | null;
  inputRefs: Artifact[];
  refs: Artifact[];
  memoryScopes: string[];
}

function unpack<T>(value: string): T {
  return JSON.parse(value) as T;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INLINE_SEARCH_OUTPUT_BYTES = 6_144;
const MODEL_USABLE_RUN = `r.reinject = 1 AND r.status != 'running' AND NOT EXISTS (
  SELECT 1 FROM run_memory_versions rv LEFT JOIN memory_versions mv ON mv.version = rv.version
  WHERE rv.run_id = r.id AND (mv.version IS NULL OR mv.corrected = 1 OR mv.valid_until <= ?)
)`;
const LEGACY_MODEL_STATUS = new Set([
  "整理了本轮的回答。",
  "本轮未生成答复正文。",
  "本轮分析已停止。",
  "本轮分析未完成。",
]);

interface ActivityEvent {
  seq: number;
  kind: "model_request" | "model_finished" | "thinking_finished" | "tool_started" | "tool_finished";
  createdAt: number;
  payload: string;
}

function timeline(events: ActivityEvent[]) {
  const thinking = new Map<number, ThinkingStep>();
  const toolTiming = new Map<string, Pick<ToolExecution, "order" | "startedAt" | "finishedAt">>();
  for (const { seq, kind, createdAt, payload } of events) {
    let data: { ordinal?: unknown; detail?: unknown; id?: unknown } | null;
    try {
      data = unpack(payload);
    } catch {
      continue;
    }
    if (!data || typeof data !== "object") continue;
    if (kind === "model_request" || kind === "model_finished" || kind === "thinking_finished") {
      const { ordinal, detail } = data;
      if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 1) continue;
      const step = thinking.get(ordinal);
      if (kind === "model_request") {
        if (!step) thinking.set(ordinal, { id: ordinal, startedAt: createdAt, order: seq });
      } else if (kind === "model_finished" || (typeof detail === "string" && LEGACY_MODEL_STATUS.has(detail))) {
        // Model requests still contribute to diagnostics. Replies and outcomes have their own UI.
        thinking.delete(ordinal);
      } else if (step && step.finishedAt === undefined) {
        step.finishedAt = createdAt;
        if (typeof detail === "string" && detail) step.detail = detail;
      }
    } else if (typeof data.id === "string") {
      const timing = toolTiming.get(data.id) ?? { order: seq };
      if (kind === "tool_started") timing.startedAt ??= createdAt;
      else timing.finishedAt = createdAt;
      toolTiming.set(data.id, timing);
    }
  }
  return { thinking: [...thinking.values()], toolTiming };
}

export class AgentStore {
  private readonly db: DatabaseSync;
  private readonly blobs: string;
  readonly memory: MemoryStore;

  constructor(directory: string) {
    this.blobs = join(directory, "artifacts");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(this.blobs, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "agent.sqlite"));
    this.memory = new MemoryStore(this.db);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        reinject INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL,
        text TEXT NOT NULL, attachments TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conversation_restarts (
        after_run_id TEXT PRIMARY KEY REFERENCES runs(id), created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL,
        mime_type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tool_executions (
        run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, name TEXT NOT NULL, label TEXT,
        status TEXT NOT NULL, error TEXT, input TEXT, output TEXT, PRIMARY KEY (run_id, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL,
        created_at INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS checkpoints (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL,
        created_at INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_memory (
        run_id TEXT NOT NULL REFERENCES runs(id), scope TEXT NOT NULL, key TEXT NOT NULL,
        PRIMARY KEY (run_id, scope, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_memory_versions (
        run_id TEXT NOT NULL REFERENCES runs(id), version INTEGER NOT NULL,
        PRIMARY KEY (run_id, version)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS run_memory_versions_lookup ON run_memory_versions(version);
      CREATE INDEX IF NOT EXISTS runs_created_idx ON runs(created_at);
      CREATE INDEX IF NOT EXISTS messages_run_idx ON messages(run_id);
      CREATE INDEX IF NOT EXISTS artifacts_run_idx ON artifacts(run_id);
      CREATE INDEX IF NOT EXISTS events_run_idx ON events(run_id, seq);
      CREATE INDEX IF NOT EXISTS checkpoints_run_idx ON checkpoints(run_id, kind, seq);
      CREATE INDEX IF NOT EXISTS run_memory_lookup_idx ON run_memory(scope, key);
    `);
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(tool_executions)").all();
      this.memory.initialize();
      if (!columns.some(({ name }) => name === "input")) this.db.exec("ALTER TABLE tool_executions ADD COLUMN input TEXT");
      if (!columns.some(({ name }) => name === "output")) this.db.exec("ALTER TABLE tool_executions ADD COLUMN output TEXT");
    });
    this.recover();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private recover() {
    const running = this.db.prepare(`
      SELECT r.id, u.id AS userId, r.assistant_id AS assistantId, u.text, u.attachments, a.text AS assistantText
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE r.status = 'running'
    `).all() as unknown as {
      id: string; userId: string; assistantId: string; text: string; attachments: string; assistantText: string | null;
    }[];
    for (const interrupted of running) {
      this.transaction(() => {
        const { id, text, attachments, assistantText } = interrupted;
        const message = "上次运行因进程退出而中断。已有内容已保留。";
        this.db.prepare("UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND status = 'running'")
          .run("执行结果未知。", id);
        this.db.prepare("UPDATE runs SET status = 'interrupted', error = ?, updated_at = ? WHERE id = ?")
          .run(message, Date.now(), id);
        const tools = this.db.prepare("SELECT name, status, error FROM tool_executions WHERE run_id = ? ORDER BY rowid")
          .all(id) as unknown as { name: string; status: string; error: string | null }[];
        const unresolved = [message, ...tools.flatMap(({ name, error }) => error ? [`${name}: ${error}`] : [])];
        const artifacts = [...unpack<Artifact[]>(attachments), ...this.runArtifacts(id)];
        this.checkpoint(id, "run", makeCheckpoint(interrupted, text, assistantText ?? "", unresolved, artifacts,
          tools.map(({ name, status }) => `${name}: ${status}`)));
        this.event(id, "interrupted", { error: message });
        this.memory.enqueue(id);
      });
    }
    const exists = this.db.prepare("SELECT 1 FROM artifacts WHERE id = ?");
    for (const file of readdirSync(this.blobs)) {
      if (UUID.test(file) && !exists.get(file)) rmSync(join(this.blobs, file), { force: true });
    }
  }

  event(runId: string, kind: string, payload: unknown = {}) {
    this.db.prepare("INSERT INTO events (run_id, kind, created_at, payload) VALUES (?, ?, ?, ?)")
      .run(runId, kind, Date.now(), JSON.stringify(payload));
  }

  thinkingEnd(runId: string, ordinal: number, detail?: string) {
    this.event(runId, "thinking_finished", { ordinal, ...(detail ? { detail: boundText(detail, 2_000) } : {}) });
  }

  findRequest(requestId: string): string | undefined {
    return (this.db.prepare("SELECT id FROM runs WHERE request_id = ?").get(requestId) as { id: string } | undefined)?.id;
  }

  restart() {
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM runs WHERE status = 'running' LIMIT 1").get()) {
        throw new Error("请等当前回复结束后再重新开始。");
      }
      this.db.prepare(`INSERT OR IGNORE INTO conversation_restarts (after_run_id, created_at)
        SELECT id, ? FROM runs ORDER BY rowid DESC LIMIT 1`).run(Date.now());
    });
  }

  contextStart(runId: string): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(anchor.rowid), 0) AS boundary
      FROM conversation_restarts marker JOIN runs anchor ON anchor.id = marker.after_run_id
      WHERE anchor.rowid < (SELECT rowid FROM runs WHERE id = ?)`).get(runId);
    return Number(row?.boundary ?? 0);
  }

  begin(request: Send, text: string) {
    const id = randomUUID();
    const userId = randomUUID();
    const assistantId = randomUUID();
    const at = Date.now();
    const written: string[] = [];
    try {
      const artifacts = this.transaction(() => {
        this.db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, 'running', NULL, ?, ?, 1)")
          .run(id, request.requestId, userId, assistantId, at, at);
        let bytes = 0;
        const attachments = (request.attachments ?? []).map((attachment) => {
          let artifact: Artifact;
          if (typeof attachment === "string") {
            artifact = this.artifact(attachment);
          } else {
            const binary = decodeUpload(attachment.base64, MAX_UPLOAD_BYTES - bytes);
            artifact = this.putArtifact(id, attachment.name, attachment.mimeType, binary, written);
          }
          bytes += artifact.size;
          if (bytes > MAX_UPLOAD_BYTES) throw new Error("附件总大小不能超过 16 MB。");
          return artifact;
        });
        this.db.prepare("INSERT INTO messages VALUES (?, ?, 'user', ?, ?, ?)")
          .run(userId, id, text, JSON.stringify(attachments), at);
        this.event(id, "submitted", { userId, attachments: attachments.map(({ id }) => id) });
        return attachments;
      });
      return { id, userId, assistantId, artifacts, at };
    } catch (error) {
      for (const filename of written) rmSync(filename, { force: true });
      throw error;
    }
  }

  putArtifact(runId: string | null, name: string, mimeType: string, binary: Buffer, pending?: string[]): Artifact {
    if (binary.length > MAX_UPLOAD_BYTES) throw new Error("文件大小不能超过 16 MB。");
    const artifact: Artifact = {
      id: randomUUID(),
      name: name.replace(/[\\/:\u0000-\u001F\u007F]/g, "_").trim().slice(0, 160) || "attachment",
      mimeType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) && mimeType.length < 128
        ? mimeType.toLowerCase() : "application/octet-stream",
      size: binary.length,
      createdAt: Date.now(),
    };
    const filename = join(this.blobs, artifact.id);
    try {
      writeFileSync(filename, binary, { flag: "wx", mode: 0o600, flush: !process.permission });
      this.db.prepare("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)")
        .run(artifact.id, runId, artifact.name, artifact.mimeType, artifact.size, artifact.createdAt);
      pending?.push(filename);
    } catch (error) {
      rmSync(filename, { force: true });
      throw error;
    }
    return artifact;
  }

  artifact(id: string): Artifact {
    const row = this.db.prepare("SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt FROM artifacts WHERE id = ?")
      .get(id) as Artifact | undefined;
    if (!row) throw new Error("未找到附件。");
    return row;
  }

  runArtifacts(runId: string): Artifact[] {
    return this.db.prepare("SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt FROM artifacts WHERE run_id = ? ORDER BY rowid")
      .all(runId) as unknown as ArtifactRecord[];
  }

  readArtifact(id: string, offset: number, length: number, maximum = MAX_ARTIFACT_READ_BYTES) {
    const artifact = this.artifact(id);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > artifact.size ||
        !Number.isSafeInteger(length) || length < 1 || length > maximum) {
      throw new Error("读取范围无效。");
    }
    const buffer = Buffer.alloc(Math.min(artifact.size - offset, length));
    const descriptor = openSync(join(this.blobs, artifact.id), "r");
    try {
      const count = readSync(descriptor, buffer, 0, buffer.length, offset);
      if (count !== buffer.length) throw new Error("文件内容不完整。");
      return { artifact, offset, nextOffset: offset + count < artifact.size ? offset + count : null, buffer };
    } finally {
      closeSync(descriptor);
    }
  }

  saveAssistant(runId: string, assistantId: string, text: string) {
    if (!text) {
      this.db.prepare("DELETE FROM messages WHERE id = ? AND run_id = ? AND role = 'assistant'").run(assistantId, runId);
      return;
    }
    this.db.prepare(`INSERT INTO messages VALUES (?, ?, 'assistant', ?, '[]', ?)
      ON CONFLICT(id) DO UPDATE SET text = excluded.text`)
      .run(assistantId, runId, text, Date.now());
  }

  toolStart(runId: string, id: string, name: string, label?: string, input?: string) {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO tool_executions (run_id, id, name, label, status, input)
        VALUES (?, ?, ?, ?, 'running', ?)`).run(runId, id, name, label ?? null, input ?? null);
      this.event(runId, "tool_started", { id, name, label });
    });
  }

  toolEnd(runId: string, id: string, name: string, error?: string, output?: string) {
    this.transaction(() => {
      const status = error ? "failed" : "completed";
      this.db.prepare(`INSERT INTO tool_executions (run_id, id, name, status, error, output)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, id) DO UPDATE SET status = excluded.status, error = excluded.error, output = excluded.output`)
        .run(runId, id, name, status, error ?? null, output ?? null);
      this.event(runId, "tool_finished", { id, name, status, error });
    });
  }

  webSearchOutput(runId: string, toolCallId: string) {
    const row = this.db.prepare(`SELECT output FROM tool_executions
      WHERE run_id = ? AND id = ? AND name IN (?, ?) AND output IS NOT NULL`).get(runId, toolCallId, ...WEB_SEARCH_HISTORY_NAMES);
    if (typeof row?.output !== "string") throw new Error("找不到这次搜索的结果。");
    return { output: row.output };
  }

  finish(runId: string, status: Exclude<RunStatus, "running">, error?: string) {
    this.transaction(() => {
      this.db.prepare("UPDATE runs SET status = ?, error = ?, updated_at = ? WHERE id = ?")
        .run(status, error ?? null, Date.now(), runId);
      this.db.prepare("UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND status = 'running'")
        .run("执行结果未知。", runId);
      this.event(runId, status, { error });
      this.memory.enqueue(runId);
    });
  }

  checkpoint(runId: string, kind: "turn" | "run" | "budget", checkpoint: Checkpoint) {
    this.db.prepare(`INSERT INTO checkpoints (run_id, kind, created_at, payload)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ? AND reinject = 1)`)
      .run(runId, kind, Date.now(), JSON.stringify(checkpoint), runId);
  }

  drainMemoryJob() {
    return this.transaction(() => this.memory.drainOne());
  }

  precedingRuns(runId: string, limit: number) {
    return this.db.prepare(`SELECT id FROM runs
      WHERE rowid > ? AND rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY rowid DESC LIMIT ?`)
      .all(this.contextStart(runId), runId, limit).map(({ id }) => String(id));
  }

  history(runId: string, limit: number, taskId?: string, includeRecent = true): HistoricalRun[] {
    const rows = this.db.prepare(`
      SELECT r.id, r.status, r.error, r.rowid AS chronology, r.created_at AS createdAt, r.updated_at AS updatedAt,
             r.user_id AS userId, r.assistant_id AS assistantId, u.text AS userText,
             a.text AS assistantText, u.attachments,
             (SELECT payload FROM checkpoints WHERE run_id = r.id AND kind = 'run' ORDER BY seq DESC LIMIT 1) AS checkpoint
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      LEFT JOIN memory_task_runs tr ON tr.run_id = r.id
      WHERE r.rowid > ? AND r.rowid < (SELECT rowid FROM runs WHERE id = ?) AND ${MODEL_USABLE_RUN}
        AND (tr.task_id = ? OR (? AND r.rowid IN (SELECT rowid FROM runs ORDER BY rowid DESC LIMIT ?)))
      ORDER BY (tr.task_id = ?) DESC, r.rowid DESC LIMIT ?
    `).all(this.contextStart(runId), runId, Date.now(), taskId ?? null, Number(includeRecent), limit + 1, taskId ?? "", limit) as unknown as (Omit<HistoricalRun, "checkpoint" | "inputRefs" | "refs"> & {
      checkpoint: string | null;
      attachments: string; chronology: number;
    })[];
    const scopes = this.db.prepare("SELECT DISTINCT scope FROM run_memory WHERE run_id = ?");
    return rows.sort((left, right) => left.chronology - right.chronology).map(({ checkpoint, attachments, chronology: _chronology, ...row }) => {
      const inputRefs = unpack<Artifact[]>(attachments);
      const artifacts = [...inputRefs, ...this.runArtifacts(row.id)];
      return {
        ...row,
        checkpoint: checkpoint ? unpack<Checkpoint>(checkpoint) : null,
        inputRefs,
        refs: [...new Map(artifacts.map((artifact) => [artifact.id, artifact])).values()],
        memoryScopes: [...new Set([
          ...(scopes.all(row.id) as { scope: string }[]).map(({ scope }) => scope),
          this.memory.taskForRun(row.id)?.scope ?? "global",
        ])],
      };
    });
  }

  searchArchivedHistory(runId: string, query: string): ArchivedTurn[] {
    const boundary = this.contextStart(runId);
    if (!boundary) return [];
    const term = query.trim().toLowerCase();
    const rows = this.db.prepare(`
      SELECT r.id AS runId, r.created_at AS createdAt, r.status, u.text AS request,
        a.text AS reply, u.attachments
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE r.rowid <= ? AND ${MODEL_USABLE_RUN}
        AND (instr(lower(u.text), ?) > 0 OR instr(lower(a.text), ?) > 0
          OR EXISTS (SELECT 1 FROM json_each(u.attachments) f WHERE instr(lower(json_extract(f.value, '$.name')), ?) > 0)
          OR EXISTS (SELECT 1 FROM artifacts f WHERE f.run_id = r.id AND instr(lower(f.name), ?) > 0))
      ORDER BY r.rowid DESC LIMIT 12
    `).all(boundary, Date.now(), term, term, term, term) as unknown as
      (Omit<ArchivedTurn, "refs" | "reply"> & { reply: string | null; attachments: string })[];
    const excerpt = (text: string, bytes: number) => {
      const match = text.toLowerCase().indexOf(term);
      const start = Math.max(0, match - 96);
      return boundText((start ? "…" : "") + text.slice(start), bytes);
    };
    return rows.filter(({ request, reply }) => !CREDENTIAL_IN_MEMORY.test(request) && !CREDENTIAL_IN_MEMORY.test(reply ?? ""))
      .slice(0, 3).map(({ attachments, request, reply, ...run }) => {
        const refs = [...unpack<Artifact[]>(attachments), ...this.runArtifacts(run.runId)];
        // Include a matching file even when the turn produced many artifacts.
        const matchingRefs = refs.filter(({ name }) => name.toLowerCase().includes(term));
        return {
          ...run,
          request: excerpt(request, 360),
          ...(reply ? { reply: excerpt(reply, 900) } : {}),
          refs: [...new Map([...matchingRefs, ...refs].map((ref) => [ref.id, ref])).values()].slice(0, 4),
        };
      });
  }

  listMemory(): Memory[] {
    return this.memory.list();
  }

  useMemory(runId: string, records: (Pick<Memory, "scope" | "key"> & { version?: number })[]) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO run_memory VALUES (?, ?, ?)");
    const insertVersion = this.db.prepare("INSERT OR IGNORE INTO run_memory_versions VALUES (?, ?)");
    for (const { scope, key, version } of records) {
      insert.run(runId, scope, key);
      if (version !== undefined) insertVersion.run(runId, version);
    }
  }

  inheritMemory(runId: string, ancestors: string[]) {
    const inherit = this.db.prepare(`INSERT OR IGNORE INTO run_memory
      SELECT ?, scope, key FROM run_memory WHERE run_id = ?`);
    const inheritVersions = this.db.prepare(`INSERT OR IGNORE INTO run_memory_versions
      SELECT ?, version FROM run_memory_versions WHERE run_id = ?`);
    for (const ancestor of ancestors) {
      inherit.run(runId, ancestor);
      inheritVersions.run(runId, ancestor);
    }
  }

  tracksMemory(runId: string, scope: string, key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM run_memory WHERE run_id = ? AND scope = ? AND key = ?")
      .get(runId, scope, key));
  }

  memoryUpdate(scope: string, key: string, value: string, source: string) {
    const { record, invalidated } = this.changeMemory({ operation: "save", scope, key, value, source });
    if (!record) throw new Error("未能保存该记忆。");
    const { scope: savedScope, key: savedKey, value: savedValue, source: savedSource, updatedAt } = record;
    return { record: { scope: savedScope, key: savedKey, value: savedValue, source: savedSource, updatedAt }, invalidated };
  }

  memoryDelete(scope: string, key: string) {
    return this.changeMemory({ operation: "forget", scope, key, source: "user" }).status === "forgotten";
  }

  changeMemory(change: MemoryChange, runId?: string, aliases: string[] = []) {
    return this.transaction(() => {
      const result = this.memory.write(change);
      const invalidated = result.previous !== undefined && ["updated", "ended", "forgotten"].includes(result.status);
      const affected = result.previous ?? result.record;
      if (invalidated && affected) this.invalidateMemory(affected.scope, affected.key, result.status === "forgotten");
      if (runId && affected) {
        this.useMemory(runId, [result.record ?? affected]);
        if (invalidated && result.status !== "updated") this.excludeFromHistory(runId);
      }
      if (result.record) for (const alias of aliases) this.memory.addAlias(change.scope, alias);
      return { ...result, invalidated };
    });
  }

  excludeFromHistory(runId: string, removeIndex = true) {
    this.db.prepare("UPDATE runs SET reinject = 0 WHERE id = ?").run(runId);
    this.db.prepare("DELETE FROM checkpoints WHERE run_id = ?").run(runId);
    if (removeIndex) this.memory.removeIndex([runId]);
  }

  private invalidateMemory(scope: string, key: string, removeIndex: boolean) {
    const affected = this.db.prepare("SELECT run_id AS runId FROM run_memory WHERE scope = ? AND key = ?")
      .all(scope, key);
    for (const { runId } of affected) this.excludeFromHistory(String(runId), removeIndex);
  }

  snapshot(beforeRunId?: string): Snapshot {
    const pageSize = 24;
    const list = this.db.prepare(`SELECT r.id, r.status, r.error, r.created_at AS createdAt, r.updated_at AS updatedAt,
      marker.created_at AS restartAfter
      FROM runs r LEFT JOIN conversation_restarts marker ON marker.after_run_id = r.id
      WHERE ? IS NULL OR r.rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY r.rowid DESC LIMIT ?`);
    const rows = list.all(beforeRunId ?? null, beforeRunId ?? null, pageSize + 1) as unknown as
      (Omit<Run, "tools" | "artifacts" | "error" | "restartAfter"> & { error: string | null; restartAfter: number | null })[];
    const hasEarlier = rows.length > pageSize;
    const byRun = this.db.prepare(`WITH calls AS (
      SELECT id, name, label, status, error, input, output, rowid,
        name IN (?, ?) AND length(CAST(output AS BLOB)) > ? AS deferred
      FROM tool_executions WHERE run_id = ?
    )
    SELECT id, name, label, status, error, input, deferred, CASE WHEN deferred THEN NULL ELSE output END AS output
    FROM calls ORDER BY rowid`);
    const activityByRun = this.db.prepare(`SELECT seq, CASE WHEN kind = 'answer_finished' THEN 'model_finished' ELSE kind END AS kind,
      created_at AS createdAt, payload FROM events
      WHERE run_id = ? AND kind IN ('model_request', 'model_finished', 'thinking_finished', 'answer_finished', 'tool_started', 'tool_finished')
      ORDER BY seq`);
    const getMessages = this.db.prepare(`SELECT id, run_id AS runId, role, text, attachments, created_at AS createdAt
      FROM messages WHERE run_id = ? ORDER BY rowid`);
    const getExtensions = this.db.prepare(`SELECT DISTINCT payload FROM events
      WHERE run_id = ? AND kind = 'extension_handoff' ORDER BY seq LIMIT 8`);
    const messages: ConversationMessage[] = [];
    const runs = rows.slice(0, pageSize).reverse().map(({ error, restartAfter, ...run }) => {
      const inputs = new Set<string>();
      for (const { attachments, ...message } of getMessages.all(run.id) as unknown as
          (Omit<ConversationMessage, "attachments"> & { attachments: string })[]) {
        const assets = unpack<Artifact[]>(attachments);
        for (const artifact of assets) inputs.add(artifact.id);
        messages.push({ ...message, attachments: assets });
      }
      const { thinking: activity, toolTiming } = timeline(activityByRun.all(run.id) as unknown as ActivityEvent[]);
      const tools = (byRun.all(...WEB_SEARCH_HISTORY_NAMES, INLINE_SEARCH_OUTPUT_BYTES, run.id) as unknown as
          (ToolExecution & { deferred: number | null })[])
        .map(({ error, label, input, output, deferred, ...tool }) => ({
          ...tool, name: canonicalToolName(tool.name), ...toolTiming.get(tool.id), ...(label ? { label } : {}), ...(error ? { error } : {}),
          ...(input ? { input } : {}), ...(output ? { output } : {}), ...(deferred ? { outputDeferred: true as const } : {}),
        }));
      const thinking = run.status === "running" ? activity
        : activity.filter(({ detail }) => detail?.trim() && detail !== error);
      const artifacts = this.runArtifacts(run.id).filter(({ id }) => !inputs.has(id));
      const extensions = getExtensions.all(run.id).map(({ payload }) => unpack<ExtensionHandoff>(String(payload)));
      return { ...run, ...(error ? { error } : {}), ...(restartAfter !== null ? { restartAfter } : {}),
        ...(thinking.length ? { thinking } : {}), tools, artifacts,
        ...(extensions.length ? { extensions } : {}) };
    });
    return { messages, runs, memory: this.listMemory(), hasEarlier };
  }

  close() {
    this.db.close();
  }
}

export function decodeUpload(value: string, limit = MAX_UPLOAD_BYTES): Buffer {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(limit / 3) || value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error("附件的数据无效或过大。");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > limit) throw new Error("附件总大小不能超过 16 MB。");
  return bytes;
}
