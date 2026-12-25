import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  classifyProjectWikiFileKind,
  collectWikiFilesFlat,
  deleteProjectWikiEntry,
  ensureProjectWikiScaffold,
  extractMarkdownTitle,
  normalizeWikiRelativePath,
  PROJECT_AGENTS_FILENAME,
  PROJECT_FILES_SUBDIR,
  renameProjectWikiEntry,
  resolveProjectWikiRoot,
  resolveSafeWikiTarget,
  saveProjectWikiFileFromSource,
  stripYamlFrontmatter,
  writeProjectWikiFile,
} from "./project-wiki.ts";
import {
  boundText,
  type ProjectWikiDocument,
  type ProjectWikiFileKind,
  type ProjectWikiSavedFile,
  type TaskProject,
  type WikiActorType,
  type WikiFileChangeOp,
  type WikiFileChangeRecord,
  type WikiFileHeadRecord,
  type WikiHealthAuditReport,
  type WikiMutationProvenance,
  type WikiRevisionRecord,
  type WikiTraceHit,
  type WikiTrustConflict,
  type WikiTrustLevel,
} from "./protocol.ts";
import { computeTextDiff, type DiffSideRow, type DiffStats } from "./text-diff.ts";

const MAX_STORED_TEXT_BLOB_BYTES = 512 * 1024;
const MAX_REASON_CHARS = 320;

export type WikiPlannedMutation =
  | {
      op: "write_text";
      relativePath: string;
      content: string;
      baseRevision?: number;
    }
  | {
      op: "save_asset";
      sourceAbsolutePath: string;
      relativePath?: string;
      fallbackFileName?: string;
      overwrite?: boolean;
    }
  | {
      op: "rename";
      fromPath: string;
      toPath: string;
    }
  | {
      op: "delete";
      relativePath: string;
      baseRevision?: number;
    };

export interface WikiVersionConflict {
  relativePath: string;
  baseRevision: number;
  currentSeq: number;
  diffSinceBase: string;
  latestRevision?: WikiRevisionRecord;
}

export interface WikiCommitResult {
  ok: boolean;
  changed: boolean;
  conflict: boolean;
  conflicts?: WikiVersionConflict[];
  revision?: WikiRevisionRecord;
  externalBaselineRevision?: WikiRevisionRecord;
  writtenDocs: ProjectWikiDocument[];
  savedFiles: ProjectWikiSavedFile[];
}

export interface WikiDiffSummary {
  projectId: string;
  relativePath: string;
  fromSeq: number;
  toSeq: number;
  isMetaOnly: boolean;
  unified: string;
  stats: DiffStats;
  rows: DiffSideRow[];
  fromRevision?: WikiRevisionRecord;
  toRevision?: WikiRevisionRecord;
}

export interface WikiHistoricalReadResult {
  projectId: string;
  relativePath: string;
  requestedSeq: number;
  resolvedSeq: number;
  title: string;
  content?: string;
  deleted: boolean;
  isMetaOnly: boolean;
  fileKind: ProjectWikiFileKind;
  byteSize: number;
  revision?: WikiRevisionRecord;
}

export interface WikiMatterRollbackConflict {
  relativePath: string;
  matterLastSeq: number;
  currentSeq: number;
  laterActorType?: WikiActorType;
  laterMatterId?: string;
}

export interface WikiMatterRollbackResult {
  ok: boolean;
  conflicts: WikiMatterRollbackConflict[];
  revision?: WikiRevisionRecord;
  rolledBackPaths: string[];
  skippedAssetPaths: string[];
}

export function defaultTrustLevelForActor(actorType: WikiActorType): WikiTrustLevel {
  if (actorType === "user" || actorType === "external") return 3;
  if (actorType === "curator" || actorType === "signal_flow" || actorType === "gardening") return 1;
  return 2;
}

function sha256Buffer(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function normalizeHeadingKey(heading: string): string {
  return heading
    .replace(/^#+\s*/, "")
    .replace(/[`*_~「」『』【】[\]()（）:：\-—·.,，。!?！？\s]+/g, "")
    .toLowerCase();
}

interface ParsedH2Section {
  heading: string;
  key: string;
  body: string;
}

const SIMILAR_HEADING_GENERIC_RE =
  /(?:方案|约定|规范|排查|验收|记录|问题|流程|配置|边界|策略|模式|处理|分析|要点|指南|踩坑|兼容|状态|查询|核验|核查|说明|汇总|原则|标准|设计|机制|规则|管理|维护|更新|发布|上线|测试|验证|交互|展示|系统|能力|支持|接入|集成|改造|升级|优化|修复|与|和|及|的|中|在)/g;

function extractCoreHeadingTokens(heading: string): Set<string> {
  const stripped = heading
    .replace(/^#+\s*/, "")
    .replace(SIMILAR_HEADING_GENERIC_RE, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const tokens = new Set<string>();
  for (const part of stripped.split(/\s+/)) {
    if (!part) continue;
    if (/^\p{Script=Han}+$/u.test(part)) {
      if (part.length >= 2) {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

function areHeadingsNearDuplicate(
  a: { norm: string; tokens: Set<string> },
  b: { norm: string; tokens: Set<string> },
): boolean {
  if (!a.norm || !b.norm) return false;
  if (a.norm === b.norm) return true;
  const minNormLen = Math.min(a.norm.length, b.norm.length);
  if (minNormLen >= 4 && (a.norm.includes(b.norm) || b.norm.includes(a.norm))) {
    return true;
  }
  if (a.tokens.size < 2 || b.tokens.size < 2) return false;
  let inter = 0;
  for (const t of a.tokens) {
    if (b.tokens.has(t)) inter += 1;
  }
  if (inter < 2) return false;
  const union = a.tokens.size + b.tokens.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / Math.min(a.tokens.size, b.tokens.size);
  return (
    jaccard >= 0.38
    || (inter >= 2 && containment >= 0.85)
    || (inter >= 3 && containment >= 0.60)
  );
}

/**
 * Pure deterministic 0-token intra-file detector for near-duplicate / overlapping H2 headings.
 * Uses seed-guarded clustering so chains of loosely related headings never collapse into mega-clusters.
 */
export function findSimilarHeadingGroups(headings: readonly string[]): string[][] {
  const prepared = headings.map((raw) => ({
    raw: raw.trim(),
    norm: normalizeHeadingKey(raw),
    tokens: extractCoreHeadingTokens(raw),
  }));
  const assigned = new Array<boolean>(prepared.length).fill(false);
  const groups: string[][] = [];

  for (let i = 0; i < prepared.length; i += 1) {
    if (assigned[i]) continue;
    const seed = prepared[i]!;
    if (!seed.norm || seed.norm.length < 2) continue;
    const clusterIndices = [i];
    for (let j = i + 1; j < prepared.length; j += 1) {
      if (assigned[j]) continue;
      const cand = prepared[j]!;
      if (!areHeadingsNearDuplicate(seed, cand)) continue;
      // Verify candidate matches at least half of existing members to avoid transitive drift
      let matches = 0;
      for (const idx of clusterIndices) {
        if (areHeadingsNearDuplicate(prepared[idx]!, cand)) matches += 1;
      }
      if (matches * 2 >= clusterIndices.length) {
        clusterIndices.push(j);
      }
    }
    if (clusterIndices.length >= 2) {
      for (const idx of clusterIndices) assigned[idx] = true;
      groups.push(clusterIndices.map((idx) => prepared[idx]!.raw));
    }
  }
  return groups;
}

export const WIKI_AUDIT_BLOAT_MIN_BYTES = 16_000;
export const WIKI_AUDIT_BLOAT_MIN_SECTIONS = 12;
export const WIKI_AUDIT_BLOAT_MIN_SECTION_BULLETS = 20;

export function extractMarkdownH2Sections(raw: string): ParsedH2Section[] {
  const body = stripYamlFrontmatter(raw).replace(/\r\n/g, "\n");
  const lines = body.split("\n");
  const starts: Array<{ heading: string; key: string; lineIdx: number }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = trimmed.match(/^##\s+(.+?)\s*#*\s*$/);
    if (match?.[1]) {
      const heading = match[1].trim().slice(0, 120);
      starts.push({ heading, key: normalizeHeadingKey(heading), lineIdx: i });
    }
  }
  const sections: ParsedH2Section[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const cur = starts[i]!;
    const endIdx = i + 1 < starts.length ? starts[i + 1]!.lineIdx : lines.length;
    sections.push({
      heading: cur.heading,
      key: cur.key,
      body: lines.slice(cur.lineIdx + 1, endIdx).join("\n").trim(),
    });
  }
  return sections;
}

export function computeAffectedHeadings(beforeText: string | null, afterText: string | null): string[] {
  const beforeSections = beforeText ? extractMarkdownH2Sections(beforeText) : [];
  const afterSections = afterText ? extractMarkdownH2Sections(afterText) : [];
  const beforeByKey = new Map(beforeSections.map((s) => [s.key, s]));
  const afterByKey = new Map(afterSections.map((s) => [s.key, s]));
  const affected: string[] = [];
  const seen = new Set<string>();
  const add = (heading: string) => {
    const key = normalizeHeadingKey(heading);
    if (!key || seen.has(key)) return;
    seen.add(key);
    affected.push(heading);
  };
  for (const s of afterSections) {
    const prev = beforeByKey.get(s.key);
    if (!prev || prev.body !== s.body) {
      add(s.heading);
    }
  }
  for (const s of beforeSections) {
    if (!afterByKey.has(s.key)) {
      add(s.heading);
    }
  }
  return affected.slice(0, 32);
}

export function isPurelyAdditiveSectionUpdate(prevBody: string, nextBody: string): boolean {
  const prevLines = prevBody
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (prevLines.length === 0) return true;
  const nextLines = nextBody
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (nextLines.length < prevLines.length) return false;
  for (let i = 0; i < prevLines.length; i += 1) {
    if (nextLines[i] !== prevLines[i]) return false;
  }
  return true;
}

export function computeUpdatedLockedHeadings(params: {
  prevLocked: readonly string[];
  beforeText: string | null;
  afterText: string | null;
  trustLevel: WikiTrustLevel;
  op: WikiFileChangeOp;
}): string[] {
  if (params.op === "delete" || !params.afterText) return [];
  const afterSections = extractMarkdownH2Sections(params.afterText);
  const afterByKey = new Map(afterSections.map((s) => [s.key, s.heading]));
  const lockedKeys = new Set<string>();
  const ordered: string[] = [];
  const pushHeading = (heading: string) => {
    const key = normalizeHeadingKey(heading);
    if (!key || !afterByKey.has(key) || lockedKeys.has(key)) return;
    lockedKeys.add(key);
    ordered.push(afterByKey.get(key)!);
  };
  for (const prev of params.prevLocked) {
    pushHeading(prev);
  }
  if (params.trustLevel === 3) {
    if (params.op === "create" || !params.beforeText) {
      for (const s of afterSections) pushHeading(s.heading);
    } else {
      const affected = computeAffectedHeadings(params.beforeText, params.afterText);
      for (const h of affected) pushHeading(h);
    }
  }
  return ordered.slice(0, 48);
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

type RevisionRow = {
  id: string;
  project_id: string;
  seq: number;
  actor_type: string;
  actor_id: string | null;
  trust_level: number;
  matter_id: string | null;
  task_id: string | null;
  run_id: string | null;
  approval_id: string | null;
  rollback_of_seq: number | null;
  reason: string;
  created_at: number;
};

type FileChangeRow = {
  id: string;
  revision_id: string;
  project_id: string;
  seq: number;
  relative_path: string;
  old_path: string | null;
  op: string;
  file_kind: string;
  prev_blob_hash: string | null;
  next_blob_hash: string | null;
  affected_headings_json: string | null;
  lines_added: number;
  lines_removed: number;
  byte_size: number;
  created_at: number;
};

type FileHeadRow = {
  project_id: string;
  relative_path: string;
  latest_seq: number;
  latest_blob_hash: string | null;
  deleted: number;
  trust_level: number;
  locked_headings_json: string;
  updated_at: number;
};

type BlobRow = {
  sha256: string;
  encoding: string;
  content_blob: Uint8Array | null;
  byte_size: number;
  created_at: number;
};

interface PreparedChangeEntry {
  relativePath: string;
  oldPath?: string;
  op: WikiFileChangeOp;
  fileKind: ProjectWikiFileKind;
  prevBlobHash?: string;
  nextBlobHash?: string;
  prevText: string | null;
  nextText: string | null;
  affectedHeadings: string[];
  linesAdded: number;
  linesRemoved: number;
  byteSize: number;
  isTextBlob: boolean;
  nextLockedHeadings: string[];
  preservedTrustLevel?: WikiTrustLevel;
}

export class ProjectWikiVersionStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wiki_revisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        actor_type TEXT NOT NULL CHECK (
          actor_type IN ('user', 'agent', 'curator', 'signal_flow', 'external', 'sync', 'rollback', 'gardening')
        ),
        actor_id TEXT,
        trust_level INTEGER NOT NULL DEFAULT 2 CHECK (trust_level IN (1, 2, 3)),
        matter_id TEXT,
        task_id TEXT,
        run_id TEXT,
        approval_id TEXT,
        rollback_of_seq INTEGER,
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE (project_id, seq)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_wiki_revisions_project_seq
        ON wiki_revisions(project_id, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_wiki_revisions_matter
        ON wiki_revisions(matter_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS wiki_file_changes (
        id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES wiki_revisions(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        old_path TEXT,
        op TEXT NOT NULL CHECK (op IN ('create', 'update', 'rename', 'delete')),
        file_kind TEXT NOT NULL CHECK (file_kind IN ('markdown', 'text', 'asset')),
        prev_blob_hash TEXT,
        next_blob_hash TEXT,
        affected_headings_json TEXT,
        lines_added INTEGER NOT NULL DEFAULT 0,
        lines_removed INTEGER NOT NULL DEFAULT 0,
        byte_size INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_wiki_changes_file
        ON wiki_file_changes(project_id, relative_path, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_wiki_changes_revision
        ON wiki_file_changes(revision_id);

      CREATE TABLE IF NOT EXISTS wiki_blobs (
        sha256 TEXT PRIMARY KEY,
        encoding TEXT NOT NULL CHECK (encoding IN ('gzip', 'meta_only')),
        content_blob BLOB,
        byte_size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS wiki_file_heads (
        project_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        latest_seq INTEGER NOT NULL,
        latest_blob_hash TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        trust_level INTEGER NOT NULL DEFAULT 2,
        locked_headings_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, relative_path)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_wiki_watermarks (
        root_task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        read_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (root_task_id, project_id, relative_path)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_task_wiki_watermarks_task
        ON task_wiki_watermarks(root_task_id, project_id);
    `);
  }

  /**
   * Idempotent repair for historical databases created before initial baselines were stored at L1
   * and before staged `wiki_trust_guard` proposal approvals were stored at L2.
   * Only downgrades false-L3 initial external baselines and trust-guard proposal merges, then
   * recomputes affected file heads so genuine manual user edits remain L3-protected.
   * Called exclusively by `packages/agent/migrations/` inside the MigrationRunner-owned transaction
   * (no nested BEGIN/COMMIT).
   */
  migrateLegacyWikiTrustLevelsInCurrentTx(): void {
    const legacyInitialRevs = this.db
      .prepare(
        `SELECT r.id
         FROM wiki_revisions r
         WHERE r.actor_type = 'external'
           AND r.trust_level = 3
           AND r.reason = '检测到外部编辑器或本地直接变更（自动补记基线）'
           AND EXISTS (SELECT 1 FROM wiki_file_changes c WHERE c.revision_id = r.id AND c.op = 'create')
           AND NOT EXISTS (SELECT 1 FROM wiki_file_changes c WHERE c.revision_id = r.id AND c.op != 'create')
           AND NOT EXISTS (
             SELECT 1 FROM wiki_file_changes c
             JOIN wiki_file_changes prev
               ON prev.project_id = c.project_id
              AND prev.relative_path = c.relative_path
              AND prev.seq < c.seq
             WHERE c.revision_id = r.id
           )`,
      )
      .all() as Array<{ id: string }>;

    const legacyApprovalRevIds = new Set<string>();
    const hasStagedTable = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'staged_actions'")
        .get(),
    );
    if (hasStagedTable) {
      const guardActions = this.db
        .prepare(
          `SELECT title, summary, params_json
           FROM staged_actions
           WHERE action_type = 'project_wiki_write'
             AND status = 'executed'
             AND params_json LIKE '%wiki_trust_guard%'`,
        )
        .all() as Array<{ title: string; summary: string | null; params_json: string }>;

      for (const act of guardActions) {
        let parsed: Record<string, unknown> | null = null;
        try {
          const obj = JSON.parse(act.params_json);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }
        if (!parsed || parsed.source !== "wiki_trust_guard") continue;
        const projectId = typeof parsed.projectId === "string" ? parsed.projectId.trim() : "";
        const rawPath = typeof parsed.relativePath === "string" ? parsed.relativePath.trim() : "";
        if (!projectId || !rawPath) continue;
        let normalizedPath: string;
        try {
          normalizedPath = normalizeWikiRelativePath(rawPath);
        } catch {
          continue;
        }
        const candidateReasons = new Set<string>();
        const addCandidate = (value: unknown) => {
          if (typeof value !== "string") return;
          const clean = boundText(value.trim(), MAX_REASON_CHARS);
          if (clean && clean !== `手动编辑 ${normalizedPath}`) {
            candidateReasons.add(clean);
          }
        };
        addCandidate(parsed.reason);
        addCandidate(act.summary);
        addCandidate(act.title);
        addCandidate(`批准执行待审资料库写入：${normalizedPath}`);
        if (candidateReasons.size === 0) continue;

        const matchingRevs = this.db
          .prepare(
            `SELECT DISTINCT r.id, r.reason
             FROM wiki_revisions r
             JOIN wiki_file_changes c ON c.revision_id = r.id
             WHERE r.project_id = ?
               AND c.relative_path = ?
               AND r.actor_type = 'user'
               AND r.trust_level = 3`,
          )
          .all(projectId, normalizedPath) as Array<{ id: string; reason: string }>;
        for (const rev of matchingRevs) {
          if (candidateReasons.has(rev.reason)) {
            legacyApprovalRevIds.add(rev.id);
          }
        }
      }
    }

    if (legacyInitialRevs.length === 0 && legacyApprovalRevIds.size === 0) {
      return;
    }

    const affectedFiles = new Map<string, { projectId: string; relativePath: string }>();
    const collectTouched = this.db.prepare(
      "SELECT project_id, relative_path FROM wiki_file_changes WHERE revision_id = ?",
    );

    const updateInitialRev = this.db.prepare(
      "UPDATE wiki_revisions SET trust_level = 1, reason = '首次补记已有资料库文件基线' WHERE id = ?",
    );
    for (const row of legacyInitialRevs) {
      updateInitialRev.run(row.id);
      const touched = collectTouched.all(row.id) as Array<{ project_id: string; relative_path: string }>;
      for (const t of touched) {
        affectedFiles.set(`${t.project_id}::${t.relative_path}`, {
          projectId: t.project_id,
          relativePath: t.relative_path,
        });
      }
    }

    const updateApprovalRev = this.db.prepare(
      "UPDATE wiki_revisions SET trust_level = 2 WHERE id = ?",
    );
    for (const revId of legacyApprovalRevIds) {
      updateApprovalRev.run(revId);
      const touched = collectTouched.all(revId) as Array<{ project_id: string; relative_path: string }>;
      for (const t of touched) {
        affectedFiles.set(`${t.project_id}::${t.relative_path}`, {
          projectId: t.project_id,
          relativePath: t.relative_path,
        });
      }
    }

    const loadFileChanges = this.db.prepare(
      `SELECT c.op, c.file_kind, c.prev_blob_hash, c.next_blob_hash, r.trust_level
       FROM wiki_file_changes c
       JOIN wiki_revisions r ON r.id = c.revision_id
       WHERE c.project_id = ? AND c.relative_path = ?
       ORDER BY c.seq ASC, c.rowid ASC`,
    );
    const updateHead = this.db.prepare(
      `UPDATE wiki_file_heads
       SET trust_level = ?, locked_headings_json = ?
       WHERE project_id = ? AND relative_path = ? AND deleted = 0`,
    );

    for (const { projectId, relativePath } of affectedFiles.values()) {
      const head = this.getFileHead(projectId, relativePath);
      if (!head || head.deleted) continue;
      const changes = loadFileChanges.all(projectId, relativePath) as Array<{
        op: string;
        file_kind: string;
        prev_blob_hash: string | null;
        next_blob_hash: string | null;
        trust_level: number;
      }>;
      if (changes.length === 0) continue;

      let rebuiltTrust: WikiTrustLevel = 1;
      let rebuiltLocked: string[] = [];
      for (const ch of changes) {
        const revTrust = (Number(ch.trust_level) === 1 ? 1 : Number(ch.trust_level) === 3 ? 3 : 2) as WikiTrustLevel;
        if (ch.op === "delete") {
          rebuiltTrust = revTrust;
          rebuiltLocked = [];
          continue;
        }
        if (ch.op === "create" || ch.op === "update") {
          rebuiltTrust = Math.max(rebuiltTrust, revTrust) as WikiTrustLevel;
          if (ch.file_kind === "markdown") {
            const prevText = ch.prev_blob_hash ? (this.getBlobText(ch.prev_blob_hash).text ?? null) : null;
            const nextText = ch.next_blob_hash ? (this.getBlobText(ch.next_blob_hash).text ?? null) : null;
            rebuiltLocked = computeUpdatedLockedHeadings({
              prevLocked: rebuiltLocked,
              beforeText: prevText,
              afterText: nextText,
              trustLevel: revTrust,
              op: ch.op as WikiFileChangeOp,
            });
          } else {
            rebuiltLocked = [];
          }
        }
      }
      updateHead.run(rebuiltTrust, JSON.stringify(rebuiltLocked), projectId, relativePath);
    }
  }

  private mapChangeRow(row: FileChangeRow): WikiFileChangeRecord {
    return {
      id: row.id,
      revisionId: row.revision_id,
      projectId: row.project_id,
      seq: Number(row.seq),
      relativePath: row.relative_path,
      ...(row.old_path ? { oldPath: row.old_path } : {}),
      op: row.op as WikiFileChangeOp,
      fileKind: row.file_kind as ProjectWikiFileKind,
      ...(row.prev_blob_hash ? { prevBlobHash: row.prev_blob_hash } : {}),
      ...(row.next_blob_hash ? { nextBlobHash: row.next_blob_hash } : {}),
      affectedHeadings: parseJsonStringArray(row.affected_headings_json),
      linesAdded: Number(row.lines_added),
      linesRemoved: Number(row.lines_removed),
      byteSize: Number(row.byte_size),
      createdAt: Number(row.created_at),
    };
  }

  private mapRevisionRow(row: RevisionRow, changes: WikiFileChangeRecord[]): WikiRevisionRecord {
    return {
      id: row.id,
      projectId: row.project_id,
      seq: Number(row.seq),
      actorType: row.actor_type as WikiActorType,
      ...(row.actor_id ? { actorId: row.actor_id } : {}),
      trustLevel: (Number(row.trust_level) === 1 ? 1 : Number(row.trust_level) === 3 ? 3 : 2) as WikiTrustLevel,
      ...(row.matter_id ? { matterId: row.matter_id } : {}),
      ...(row.task_id ? { taskId: row.task_id } : {}),
      ...(row.run_id ? { runId: row.run_id } : {}),
      ...(row.approval_id ? { approvalId: row.approval_id } : {}),
      ...(row.rollback_of_seq != null ? { rollbackOfSeq: Number(row.rollback_of_seq) } : {}),
      reason: row.reason,
      createdAt: Number(row.created_at),
      changes,
    };
  }

  private mapHeadRow(row: FileHeadRow): WikiFileHeadRecord {
    return {
      projectId: row.project_id,
      relativePath: row.relative_path,
      latestSeq: Number(row.latest_seq),
      ...(row.latest_blob_hash ? { latestBlobHash: row.latest_blob_hash } : {}),
      deleted: Boolean(row.deleted),
      trustLevel: (Number(row.trust_level) === 1 ? 1 : Number(row.trust_level) === 3 ? 3 : 2) as WikiTrustLevel,
      lockedHeadings: parseJsonStringArray(row.locked_headings_json),
      updatedAt: Number(row.updated_at),
    };
  }

  getLatestProjectSeq(projectId: string): number {
    const row = this.db
      .prepare("SELECT MAX(seq) AS max_seq FROM wiki_revisions WHERE project_id = ?")
      .get(projectId) as { max_seq: number | null } | undefined;
    return row?.max_seq != null ? Number(row.max_seq) : 0;
  }

  recordTaskWikiRead(
    rootTaskId: string,
    projectId: string,
    relativePath: string,
    readSeq: number,
    now = Date.now(),
  ): void {
    const cleanTaskId = rootTaskId.trim();
    const cleanProjectId = projectId.trim();
    if (!cleanTaskId || !cleanProjectId || !Number.isFinite(readSeq) || readSeq < 0) return;
    const normalized = normalizeWikiRelativePath(relativePath);
    this.db
      .prepare(
        `INSERT INTO task_wiki_watermarks (root_task_id, project_id, relative_path, read_seq, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(root_task_id, project_id, relative_path) DO UPDATE SET
           read_seq = CASE WHEN excluded.read_seq > read_seq THEN excluded.read_seq ELSE read_seq END,
           updated_at = excluded.updated_at`,
      )
      .run(cleanTaskId, cleanProjectId, normalized, Math.floor(readSeq), now);
  }

  listTaskWikiWatermarks(
    rootTaskId: string,
    projectId: string,
  ): Array<{ relativePath: string; readSeq: number; updatedAt: number }> {
    const rows = this.db
      .prepare(
        `SELECT relative_path, read_seq, updated_at
         FROM task_wiki_watermarks
         WHERE root_task_id = ? AND project_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(rootTaskId.trim(), projectId.trim()) as Array<{
        relative_path: string;
        read_seq: number;
        updated_at: number;
      }>;
    return rows.map((r) => ({
      relativePath: r.relative_path,
      readSeq: Number(r.read_seq),
      updatedAt: Number(r.updated_at),
    }));
  }

  getFileHead(projectId: string, relativePath: string): WikiFileHeadRecord | undefined {
    const normalized = normalizeWikiRelativePath(relativePath);
    const row = this.db
      .prepare(
        `SELECT project_id, relative_path, latest_seq, latest_blob_hash, deleted, trust_level, locked_headings_json, updated_at
         FROM wiki_file_heads WHERE project_id = ? AND relative_path = ?`,
      )
      .get(projectId, normalized) as FileHeadRow | undefined;
    return row ? this.mapHeadRow(row) : undefined;
  }

  listFileHeads(projectId: string, options?: { includeDeleted?: boolean }): WikiFileHeadRecord[] {
    const sql = options?.includeDeleted
      ? `SELECT project_id, relative_path, latest_seq, latest_blob_hash, deleted, trust_level, locked_headings_json, updated_at
         FROM wiki_file_heads WHERE project_id = ? ORDER BY relative_path ASC`
      : `SELECT project_id, relative_path, latest_seq, latest_blob_hash, deleted, trust_level, locked_headings_json, updated_at
         FROM wiki_file_heads WHERE project_id = ? AND deleted = 0 ORDER BY relative_path ASC`;
    const rows = this.db.prepare(sql).all(projectId) as FileHeadRow[];
    return rows.map((r) => this.mapHeadRow(r));
  }

  getBlobText(sha256: string | undefined): { found: boolean; isMetaOnly: boolean; text?: string; byteSize: number } {
    if (!sha256) return { found: false, isMetaOnly: false, byteSize: 0 };
    const row = this.db
      .prepare("SELECT sha256, encoding, content_blob, byte_size, created_at FROM wiki_blobs WHERE sha256 = ?")
      .get(sha256) as BlobRow | undefined;
    if (!row) return { found: false, isMetaOnly: false, byteSize: 0 };
    if (row.encoding === "meta_only" || !row.content_blob) {
      return { found: true, isMetaOnly: true, byteSize: Number(row.byte_size) };
    }
    const text = gunzipSync(Buffer.from(row.content_blob)).toString("utf8");
    return { found: true, isMetaOnly: false, text, byteSize: Number(row.byte_size) };
  }

  private storeBlob(sha256: string, textOrNull: string | null, byteSize: number, now: number): void {
    const existing = this.db.prepare("SELECT 1 FROM wiki_blobs WHERE sha256 = ?").get(sha256);
    if (existing) return;
    if (textOrNull !== null && byteSize <= MAX_STORED_TEXT_BLOB_BYTES) {
      const compressed = gzipSync(Buffer.from(textOrNull, "utf8"));
      this.db
        .prepare(
          "INSERT OR IGNORE INTO wiki_blobs (sha256, encoding, content_blob, byte_size, created_at) VALUES (?, 'gzip', ?, ?, ?)",
        )
        .run(sha256, compressed, byteSize, now);
    } else {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO wiki_blobs (sha256, encoding, content_blob, byte_size, created_at) VALUES (?, 'meta_only', NULL, ?, ?)",
        )
        .run(sha256, byteSize, now);
    }
  }

  private loadChangesForRevisionIds(revisionIds: readonly string[]): Map<string, WikiFileChangeRecord[]> {
    const map = new Map<string, WikiFileChangeRecord[]>();
    if (revisionIds.length === 0) return map;
    const placeholders = revisionIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, revision_id, project_id, seq, relative_path, old_path, op, file_kind,
                prev_blob_hash, next_blob_hash, affected_headings_json, lines_added, lines_removed, byte_size, created_at
         FROM wiki_file_changes WHERE revision_id IN (${placeholders}) ORDER BY rowid ASC`,
      )
      .all(...revisionIds) as FileChangeRow[];
    for (const row of rows) {
      const list = map.get(row.revision_id) ?? [];
      list.push(this.mapChangeRow(row));
      map.set(row.revision_id, list);
    }
    return map;
  }

  getRevision(projectId: string, seq: number): WikiRevisionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, project_id, seq, actor_type, actor_id, trust_level, matter_id, task_id, run_id,
                approval_id, rollback_of_seq, reason, created_at
         FROM wiki_revisions WHERE project_id = ? AND seq = ?`,
      )
      .get(projectId, seq) as RevisionRow | undefined;
    if (!row) return undefined;
    const changesMap = this.loadChangesForRevisionIds([row.id]);
    return this.mapRevisionRow(row, changesMap.get(row.id) ?? []);
  }

  listRevisions(params: {
    projectId: string;
    relativePath?: string;
    matterId?: string;
    actorType?: WikiActorType;
    limit?: number;
  }): WikiRevisionRecord[] {
    const cap = Math.max(1, Math.min(100, Math.floor(params.limit ?? 20)));
    const conditions: string[] = ["r.project_id = ?"];
    const values: (string | number)[] = [params.projectId];
    if (params.matterId?.trim()) {
      conditions.push("r.matter_id = ?");
      values.push(params.matterId.trim());
    }
    if (params.actorType) {
      conditions.push("r.actor_type = ?");
      values.push(params.actorType);
    }
    let sql: string;
    if (params.relativePath?.trim()) {
      const normalized = normalizeWikiRelativePath(params.relativePath);
      conditions.push("EXISTS (SELECT 1 FROM wiki_file_changes c WHERE c.revision_id = r.id AND (c.relative_path = ? OR c.old_path = ?))");
      values.push(normalized, normalized);
    }
    sql = `
      SELECT r.id, r.project_id, r.seq, r.actor_type, r.actor_id, r.trust_level,
             r.matter_id, r.task_id, r.run_id, r.approval_id, r.rollback_of_seq, r.reason, r.created_at
      FROM wiki_revisions r
      WHERE ${conditions.join(" AND ")}
      ORDER BY r.seq DESC
      LIMIT ?
    `;
    values.push(cap);
    const rows = this.db.prepare(sql).all(...values) as RevisionRow[];
    const changesMap = this.loadChangesForRevisionIds(rows.map((r) => r.id));
    return rows.map((row) => this.mapRevisionRow(row, changesMap.get(row.id) ?? []));
  }

  private commitPreparedEntries(
    projectId: string,
    entries: readonly PreparedChangeEntry[],
    provenance: WikiMutationProvenance,
    now = Date.now(),
  ): WikiRevisionRecord {
    const trustLevel = provenance.trustLevel ?? defaultTrustLevelForActor(provenance.actorType);
    const reason = boundText((provenance.reason ?? "").trim(), MAX_REASON_CHARS);
    const revisionId = `wrev:${randomUUID()}`;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const nextSeq = this.getLatestProjectSeq(projectId) + 1;
      this.db
        .prepare(
          `INSERT INTO wiki_revisions (
             id, project_id, seq, actor_type, actor_id, trust_level,
             matter_id, task_id, run_id, approval_id, rollback_of_seq, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          revisionId,
          projectId,
          nextSeq,
          provenance.actorType,
          provenance.actorId?.trim() || null,
          trustLevel,
          provenance.matterId?.trim() || null,
          provenance.taskId?.trim() || null,
          provenance.runId?.trim() || null,
          provenance.approvalId?.trim() || null,
          provenance.rollbackOfSeq ?? null,
          reason,
          now,
        );

      const recordedChanges: WikiFileChangeRecord[] = [];
      for (const entry of entries) {
        if (entry.nextBlobHash) {
          this.storeBlob(entry.nextBlobHash, entry.isTextBlob ? entry.nextText : null, entry.byteSize, now);
        }
        const changeId = `wchg:${randomUUID()}`;
        const affectedJson = JSON.stringify(entry.affectedHeadings);
        this.db
          .prepare(
            `INSERT INTO wiki_file_changes (
               id, revision_id, project_id, seq, relative_path, old_path, op, file_kind,
               prev_blob_hash, next_blob_hash, affected_headings_json, lines_added, lines_removed, byte_size, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            changeId,
            revisionId,
            projectId,
            nextSeq,
            entry.relativePath,
            entry.oldPath ?? null,
            entry.op,
            entry.fileKind,
            entry.prevBlobHash ?? null,
            entry.nextBlobHash ?? null,
            affectedJson,
            entry.linesAdded,
            entry.linesRemoved,
            entry.byteSize,
            now,
          );

        if (entry.op === "rename" && entry.oldPath && entry.oldPath !== entry.relativePath) {
          this.db
            .prepare(
              `INSERT INTO wiki_file_heads (project_id, relative_path, latest_seq, latest_blob_hash, deleted, trust_level, locked_headings_json, updated_at)
               VALUES (?, ?, ?, NULL, 1, ?, '[]', ?)
               ON CONFLICT(project_id, relative_path) DO UPDATE SET
                 latest_seq = excluded.latest_seq,
                 latest_blob_hash = NULL,
                 deleted = 1,
                 trust_level = excluded.trust_level,
                 locked_headings_json = '[]',
                 updated_at = excluded.updated_at`,
            )
            .run(projectId, entry.oldPath, nextSeq, trustLevel, now);
        }

        const existingHead = this.getFileHead(projectId, entry.relativePath);
        const entryTrust = entry.preservedTrustLevel ?? trustLevel;
        const mergedTrust =
          entry.op === "delete" || entry.op === "rename"
            ? entryTrust
            : existingHead && !existingHead.deleted
              ? (Math.max(existingHead.trustLevel, entryTrust) as WikiTrustLevel)
              : entryTrust;

        this.db
          .prepare(
            `INSERT INTO wiki_file_heads (project_id, relative_path, latest_seq, latest_blob_hash, deleted, trust_level, locked_headings_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id, relative_path) DO UPDATE SET
               latest_seq = excluded.latest_seq,
               latest_blob_hash = excluded.latest_blob_hash,
               deleted = excluded.deleted,
               trust_level = excluded.trust_level,
               locked_headings_json = excluded.locked_headings_json,
               updated_at = excluded.updated_at`,
          )
          .run(
            projectId,
            entry.relativePath,
            nextSeq,
            entry.op === "delete" ? null : (entry.nextBlobHash ?? null),
            entry.op === "delete" ? 1 : 0,
            mergedTrust,
            JSON.stringify(entry.nextLockedHeadings),
            now,
          );

        recordedChanges.push({
          id: changeId,
          revisionId,
          projectId,
          seq: nextSeq,
          relativePath: entry.relativePath,
          ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
          op: entry.op,
          fileKind: entry.fileKind,
          ...(entry.prevBlobHash ? { prevBlobHash: entry.prevBlobHash } : {}),
          ...(entry.nextBlobHash ? { nextBlobHash: entry.nextBlobHash } : {}),
          affectedHeadings: entry.affectedHeadings,
          linesAdded: entry.linesAdded,
          linesRemoved: entry.linesRemoved,
          byteSize: entry.byteSize,
          createdAt: now,
        });
      }

      this.db.exec("COMMIT");
      return {
        id: revisionId,
        projectId,
        seq: nextSeq,
        actorType: provenance.actorType,
        ...(provenance.actorId?.trim() ? { actorId: provenance.actorId.trim() } : {}),
        trustLevel,
        ...(provenance.matterId?.trim() ? { matterId: provenance.matterId.trim() } : {}),
        ...(provenance.taskId?.trim() ? { taskId: provenance.taskId.trim() } : {}),
        ...(provenance.runId?.trim() ? { runId: provenance.runId.trim() } : {}),
        ...(provenance.approvalId?.trim() ? { approvalId: provenance.approvalId.trim() } : {}),
        ...(provenance.rollbackOfSeq != null ? { rollbackOfSeq: provenance.rollbackOfSeq } : {}),
        reason,
        createdAt: now,
        changes: recordedChanges,
      };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw error;
    }
  }

  private inspectDiskFile(
    wikiRootPath: string,
    relativePath: string,
  ): {
    normalized: string;
    exists: boolean;
    fileKind: ProjectWikiFileKind;
    sha256?: string;
    text: string | null;
    byteSize: number;
    isTextBlob: boolean;
  } {
    const target = resolveSafeWikiTarget(wikiRootPath, relativePath, { allowMissing: true });
    const fileKind = classifyProjectWikiFileKind(basename(target.normalized));
    if (!existsSync(target.absolutePath)) {
      return {
        normalized: target.normalized,
        exists: false,
        fileKind,
        text: null,
        byteSize: 0,
        isTextBlob: fileKind !== "asset",
      };
    }
    const stat = statSync(target.absolutePath);
    if (!stat.isFile()) {
      return {
        normalized: target.normalized,
        exists: false,
        fileKind,
        text: null,
        byteSize: 0,
        isTextBlob: false,
      };
    }
    const rawBytes = readFileSync(target.absolutePath);
    const hash = sha256Buffer(rawBytes);
    const isTextBlob = fileKind !== "asset" && stat.size <= MAX_STORED_TEXT_BLOB_BYTES;
    return {
      normalized: target.normalized,
      exists: true,
      fileKind,
      sha256: hash,
      text: isTextBlob ? rawBytes.toString("utf8") : null,
      byteSize: stat.size,
      isTextBlob,
    };
  }

  /**
   * Captures a clean `actor_type = 'external'` baseline revision whenever tracked or untracked
   * files on disk drifted outside Keyline (e.g., edited in Obsidian/VS Code or copied manually).
   */
  ensureExternalBaseline(
    orgWorkspaceDir: string,
    project: TaskProject,
    relativePaths: readonly string[],
    now = Date.now(),
  ): WikiRevisionRecord | undefined {
    const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
    if (!existsSync(wikiRootPath)) return undefined;
    const uniquePaths = [...new Set(relativePaths.map((p) => {
      try {
        return normalizeWikiRelativePath(p);
      } catch {
        return "";
      }
    }).filter(Boolean))];
    if (uniquePaths.length === 0) return undefined;

    const initialBaseline: PreparedChangeEntry[] = [];
    const externalDrifted: PreparedChangeEntry[] = [];
    for (const rel of uniquePaths) {
      const disk = this.inspectDiskFile(wikiRootPath, rel);
      const head = this.getFileHead(project.id, rel);

      if (disk.exists) {
        if (head && !head.deleted && head.latestBlobHash === disk.sha256) {
          continue;
        }
        const isFirstTimeDiscovery = !head;
        const prevBlob = head && !head.deleted ? this.getBlobText(head.latestBlobHash) : { found: false, isMetaOnly: false, byteSize: 0 };
        const prevText = prevBlob.found && !prevBlob.isMetaOnly ? (prevBlob.text ?? null) : null;
        const op: WikiFileChangeOp = !head || head.deleted ? "create" : "update";
        const diff = disk.isTextBlob
          ? computeTextDiff(prevText ?? "", disk.text ?? "")
          : null;
        const affectedHeadings = disk.fileKind === "markdown"
          ? computeAffectedHeadings(prevText, disk.text)
          : [];
        const entryTrustLevel: WikiTrustLevel = isFirstTimeDiscovery ? 1 : 3;
        const nextLockedHeadings = disk.fileKind === "markdown"
          ? computeUpdatedLockedHeadings({
              prevLocked: head?.lockedHeadings ?? [],
              beforeText: prevText,
              afterText: disk.text,
              trustLevel: entryTrustLevel,
              op,
            })
          : [];
        const entry: PreparedChangeEntry = {
          relativePath: disk.normalized,
          op,
          fileKind: disk.fileKind,
          ...(head && !head.deleted && head.latestBlobHash ? { prevBlobHash: head.latestBlobHash } : {}),
          ...(disk.sha256 ? { nextBlobHash: disk.sha256 } : {}),
          prevText,
          nextText: disk.text,
          affectedHeadings,
          linesAdded: diff ? diff.stats.added + diff.stats.modified : 0,
          linesRemoved: diff ? diff.stats.removed + diff.stats.modified : 0,
          byteSize: disk.byteSize,
          isTextBlob: disk.isTextBlob,
          nextLockedHeadings,
        };
        if (isFirstTimeDiscovery) {
          initialBaseline.push(entry);
        } else {
          externalDrifted.push(entry);
        }
      } else if (head && !head.deleted) {
        const prevBlob = this.getBlobText(head.latestBlobHash);
        const prevText = prevBlob.found && !prevBlob.isMetaOnly ? (prevBlob.text ?? null) : null;
        const diff = prevText !== null ? computeTextDiff(prevText, "") : null;
        externalDrifted.push({
          relativePath: disk.normalized,
          op: "delete",
          fileKind: disk.fileKind,
          ...(head.latestBlobHash ? { prevBlobHash: head.latestBlobHash } : {}),
          prevText,
          nextText: null,
          affectedHeadings: disk.fileKind === "markdown" ? computeAffectedHeadings(prevText, null) : [],
          linesAdded: 0,
          linesRemoved: diff ? diff.stats.removed : 0,
          byteSize: 0,
          isTextBlob: false,
          nextLockedHeadings: [],
        });
      }
    }

    let initialRev: WikiRevisionRecord | undefined;
    if (initialBaseline.length > 0) {
      initialRev = this.commitPreparedEntries(
        project.id,
        initialBaseline,
        {
          actorType: "external",
          trustLevel: 1,
          reason: "首次补记已有资料库文件基线",
        },
        now,
      );
    }

    let driftedRev: WikiRevisionRecord | undefined;
    if (externalDrifted.length > 0) {
      driftedRev = this.commitPreparedEntries(
        project.id,
        externalDrifted,
        {
          actorType: "external",
          trustLevel: 3,
          reason: "检测到外部编辑器或本地直接变更（自动补记基线）",
        },
        now,
      );
    }

    return driftedRev ?? initialRev;
  }

  /**
   * Records a freshly scaffolded file (e.g. initial `AGENTS.md`) cleanly as v1 instead of "external".
   */
  recordInitialScaffold(
    orgWorkspaceDir: string,
    project: TaskProject,
    relativePath = PROJECT_AGENTS_FILENAME,
    reason = "初始化项目 AGENTS.md 模板",
    now = Date.now(),
  ): WikiRevisionRecord | undefined {
    const normalized = normalizeWikiRelativePath(relativePath);
    if (this.getFileHead(project.id, normalized)) return undefined;
    const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
    const disk = this.inspectDiskFile(wikiRootPath, normalized);
    if (!disk.exists || !disk.sha256) return undefined;
    const diff = disk.isTextBlob ? computeTextDiff("", disk.text ?? "") : null;
    const affectedHeadings = disk.fileKind === "markdown" ? computeAffectedHeadings(null, disk.text) : [];
    return this.commitPreparedEntries(
      project.id,
      [
        {
          relativePath: disk.normalized,
          op: "create",
          fileKind: disk.fileKind,
          nextBlobHash: disk.sha256,
          prevText: null,
          nextText: disk.text,
          affectedHeadings,
          linesAdded: diff ? diff.stats.added : 0,
          linesRemoved: 0,
          byteSize: disk.byteSize,
          isTextBlob: disk.isTextBlob,
          nextLockedHeadings: [],
        },
      ],
      {
        actorType: "user",
        trustLevel: 2,
        reason,
      },
      now,
    );
  }

  /**
   * Applies one or more wiki mutations atomically: captures external baselines first,
   * validates optimistic locks (`baseRevision`), writes files to disk via `project-wiki.ts`,
   * and commits a single `wiki_revisions` changeset.
   */
  applyChangeset(params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    mutations: readonly WikiPlannedMutation[];
    provenance: WikiMutationProvenance;
    now?: number;
  }): WikiCommitResult {
    const { orgWorkspaceDir, project, mutations, provenance } = params;
    const now = params.now ?? Date.now();
    if (mutations.length === 0) {
      return { ok: true, changed: false, conflict: false, writtenDocs: [], savedFiles: [] };
    }

    const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);

    // 1. Collect all touched relativePaths and capture any external drift first
    const baselinePaths: string[] = [];
    for (const m of mutations) {
      if (m.op === "write_text" || m.op === "delete") {
        baselinePaths.push(m.relativePath);
      } else if (m.op === "rename") {
        baselinePaths.push(m.fromPath, m.toPath);
      } else if (m.op === "save_asset") {
        const fallbackName = basename((m.fallbackFileName?.trim() || basename(m.sourceAbsolutePath)).replace(/\\/g, "/"))
          .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_")
          .trim();
        const rawRel = (m.relativePath ?? "").trim().replace(/\\/g, "/");
        if (!rawRel && fallbackName) {
          baselinePaths.push(`${PROJECT_FILES_SUBDIR}/${fallbackName}`);
        } else if (rawRel.endsWith("/") && fallbackName) {
          baselinePaths.push(`${rawRel}${fallbackName}`);
        } else if (rawRel) {
          baselinePaths.push(rawRel);
        }
      }
    }
    const externalBaselineRevision = this.ensureExternalBaseline(orgWorkspaceDir, project, baselinePaths, now);

    // 2. Check optimistic lock (`baseRevision`) before mutating disk
    const conflicts: WikiVersionConflict[] = [];
    for (const m of mutations) {
      if ((m.op === "write_text" || m.op === "delete") && typeof m.baseRevision === "number" && Number.isFinite(m.baseRevision)) {
        const normalized = normalizeWikiRelativePath(m.relativePath);
        const head = this.getFileHead(project.id, normalized);
        if (head && head.latestSeq > m.baseRevision) {
          const diffSummary = this.diffRevisions({
            orgWorkspaceDir,
            project,
            relativePath: normalized,
            fromRevision: m.baseRevision,
            toRevision: head.latestSeq,
          });
          conflicts.push({
            relativePath: normalized,
            baseRevision: m.baseRevision,
            currentSeq: head.latestSeq,
            diffSinceBase: diffSummary.unified,
            latestRevision: this.getRevision(project.id, head.latestSeq),
          });
        }
      }
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        changed: false,
        conflict: true,
        conflicts,
        ...(externalBaselineRevision ? { externalBaselineRevision } : {}),
        writtenDocs: [],
        savedFiles: [],
      };
    }

    const trustLevel = provenance.trustLevel ?? defaultTrustLevelForActor(provenance.actorType);
    const prepared: PreparedChangeEntry[] = [];
    const writtenDocs: ProjectWikiDocument[] = [];
    const savedFiles: ProjectWikiSavedFile[] = [];

    for (const m of mutations) {
      if (m.op === "write_text") {
        const normalized = normalizeWikiRelativePath(m.relativePath);
        const beforeDisk = this.inspectDiskFile(wikiRootPath, normalized);
        const head = this.getFileHead(project.id, normalized);
        const nextHash = sha256Text(m.content);
        if (beforeDisk.exists && beforeDisk.sha256 === nextHash && head && !head.deleted && head.latestBlobHash === nextHash) {
          // Pure no-op write: return current doc without creating empty revision
          const doc = writeProjectWikiFile(orgWorkspaceDir, project, normalized, m.content);
          writtenDocs.push({
            ...doc,
            currentRevision: head.latestSeq,
            trustLevel: head.trustLevel,
            lockedHeadings: head.lockedHeadings,
          });
          continue;
        }
        const savedDoc = writeProjectWikiFile(orgWorkspaceDir, project, normalized, m.content);
        const op: WikiFileChangeOp = !beforeDisk.exists ? "create" : "update";
        const fileKind = classifyProjectWikiFileKind(basename(savedDoc.relativePath));
        const prevText = beforeDisk.exists && beforeDisk.isTextBlob ? beforeDisk.text : null;
        const diff = computeTextDiff(prevText ?? "", m.content);
        const affectedHeadings = fileKind === "markdown" ? computeAffectedHeadings(prevText, m.content) : [];
        const nextLockedHeadings = fileKind === "markdown"
          ? computeUpdatedLockedHeadings({
              prevLocked: head?.lockedHeadings ?? [],
              beforeText: prevText,
              afterText: m.content,
              trustLevel,
              op,
            })
          : [];
        prepared.push({
          relativePath: savedDoc.relativePath,
          op,
          fileKind,
          ...(beforeDisk.exists && beforeDisk.sha256 ? { prevBlobHash: beforeDisk.sha256 } : {}),
          nextBlobHash: nextHash,
          prevText,
          nextText: m.content,
          affectedHeadings,
          linesAdded: diff.stats.added + diff.stats.modified,
          linesRemoved: diff.stats.removed + diff.stats.modified,
          byteSize: savedDoc.size,
          isTextBlob: true,
          nextLockedHeadings,
        });
        writtenDocs.push(savedDoc);
      } else if (m.op === "save_asset") {
        const preTargetRel = m.relativePath && !m.relativePath.endsWith("/")
          ? normalizeWikiRelativePath(m.relativePath)
          : undefined;
        const preDisk = preTargetRel ? this.inspectDiskFile(wikiRootPath, preTargetRel) : undefined;
        const saved = saveProjectWikiFileFromSource(orgWorkspaceDir, project, {
          sourceAbsolutePath: m.sourceAbsolutePath,
          ...(m.relativePath ? { relativePath: m.relativePath } : {}),
          ...(m.fallbackFileName ? { fallbackFileName: m.fallbackFileName } : {}),
          ...(m.overwrite !== undefined ? { overwrite: m.overwrite } : {}),
        });
        const afterDisk = this.inspectDiskFile(wikiRootPath, saved.relativePath);
        const head = this.getFileHead(project.id, saved.relativePath);
        const existedBefore = Boolean(preDisk?.exists || (head && !head.deleted));
        const prevHash = preDisk?.sha256 ?? (head && !head.deleted ? head.latestBlobHash : undefined);
        if (afterDisk.sha256 && prevHash === afterDisk.sha256 && head && !head.deleted) {
          savedFiles.push({ ...saved, currentRevision: head.latestSeq });
          continue;
        }
        const op: WikiFileChangeOp = existedBefore ? "update" : "create";
        const prevText = preDisk?.exists && preDisk.isTextBlob ? preDisk.text : null;
        const diff = afterDisk.isTextBlob ? computeTextDiff(prevText ?? "", afterDisk.text ?? "") : null;
        prepared.push({
          relativePath: saved.relativePath,
          op,
          fileKind: saved.fileKind,
          ...(prevHash ? { prevBlobHash: prevHash } : {}),
          ...(afterDisk.sha256 ? { nextBlobHash: afterDisk.sha256 } : {}),
          prevText,
          nextText: afterDisk.text,
          affectedHeadings: saved.fileKind === "markdown" ? computeAffectedHeadings(prevText, afterDisk.text) : [],
          linesAdded: diff ? diff.stats.added + diff.stats.modified : 0,
          linesRemoved: diff ? diff.stats.removed + diff.stats.modified : 0,
          byteSize: saved.size,
          isTextBlob: afterDisk.isTextBlob,
          nextLockedHeadings: saved.fileKind === "markdown"
            ? computeUpdatedLockedHeadings({
                prevLocked: head?.lockedHeadings ?? [],
                beforeText: prevText,
                afterText: afterDisk.text,
                trustLevel,
                op,
              })
            : [],
        });
        savedFiles.push(saved);
      } else if (m.op === "rename") {
        const srcNorm = normalizeWikiRelativePath(m.fromPath);
        const srcDisk = this.inspectDiskFile(wikiRootPath, srcNorm);
        const srcHead = this.getFileHead(project.id, srcNorm);
        const renamed = renameProjectWikiEntry(orgWorkspaceDir, project, m.fromPath, m.toPath);
        if (renamed.fromPath === renamed.toPath) continue;
        const dstDisk = this.inspectDiskFile(wikiRootPath, renamed.toPath);
        if (!dstDisk.exists) {
          // Directory rename: skip single-file blob tracking for now
          continue;
        }
        prepared.push({
          relativePath: renamed.toPath,
          oldPath: renamed.fromPath,
          op: "rename",
          fileKind: dstDisk.fileKind,
          ...(srcDisk.sha256 ? { prevBlobHash: srcDisk.sha256 } : {}),
          ...(dstDisk.sha256 ? { nextBlobHash: dstDisk.sha256 } : {}),
          prevText: srcDisk.text,
          nextText: dstDisk.text,
          affectedHeadings: [],
          linesAdded: 0,
          linesRemoved: 0,
          byteSize: dstDisk.byteSize,
          isTextBlob: dstDisk.isTextBlob,
          nextLockedHeadings: srcHead?.lockedHeadings ?? [],
          preservedTrustLevel: srcHead?.trustLevel ?? trustLevel,
        });
      } else if (m.op === "delete") {
        const norm = normalizeWikiRelativePath(m.relativePath);
        const beforeDisk = this.inspectDiskFile(wikiRootPath, norm);
        const head = this.getFileHead(project.id, norm);
        if (!beforeDisk.exists) {
          if (!head || head.deleted) continue;
        } else {
          deleteProjectWikiEntry(orgWorkspaceDir, project, norm);
        }
        const prevText = beforeDisk.exists && beforeDisk.isTextBlob ? beforeDisk.text : null;
        const diff = prevText !== null ? computeTextDiff(prevText, "") : null;
        prepared.push({
          relativePath: norm,
          op: "delete",
          fileKind: beforeDisk.fileKind,
          ...(beforeDisk.sha256 ? { prevBlobHash: beforeDisk.sha256 } : (head?.latestBlobHash ? { prevBlobHash: head.latestBlobHash } : {})),
          prevText,
          nextText: null,
          affectedHeadings: beforeDisk.fileKind === "markdown" ? computeAffectedHeadings(prevText, null) : [],
          linesAdded: 0,
          linesRemoved: diff ? diff.stats.removed : 0,
          byteSize: 0,
          isTextBlob: false,
          nextLockedHeadings: [],
        });
      }
    }

    if (prepared.length === 0) {
      return {
        ok: true,
        changed: false,
        conflict: false,
        ...(externalBaselineRevision ? { externalBaselineRevision } : {}),
        writtenDocs,
        savedFiles,
      };
    }

    const revision = this.commitPreparedEntries(project.id, prepared, provenance, now);
    const hydratedDocs = writtenDocs.map((doc) => {
      const head = this.getFileHead(project.id, doc.relativePath);
      return {
        ...doc,
        currentRevision: head?.latestSeq ?? revision.seq,
        trustLevel: head?.trustLevel ?? revision.trustLevel,
        lockedHeadings: head?.lockedHeadings ?? [],
        revisionMeta: revision,
      };
    });
    const hydratedFiles = savedFiles.map((file) => {
      const head = this.getFileHead(project.id, file.relativePath);
      return {
        ...file,
        currentRevision: head?.latestSeq ?? revision.seq,
      };
    });

    return {
      ok: true,
      changed: true,
      conflict: false,
      revision,
      ...(externalBaselineRevision ? { externalBaselineRevision } : {}),
      writtenDocs: hydratedDocs,
      savedFiles: hydratedFiles,
    };
  }

  /**
   * Records a synced file written by workspace backup/sync restore so synced devices retain a clean audit trail.
   */
  recordSyncedFileBytes(params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    relativePath: string;
    data: Buffer;
    sourceDeviceId?: string;
    sourceDeviceName?: string;
    now?: number;
  }): WikiRevisionRecord | undefined {
    const { orgWorkspaceDir, project, relativePath, data } = params;
    const now = params.now ?? Date.now();
    const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
    const target = resolveSafeWikiTarget(wikiRootPath, relativePath, { allowMissing: true });
    this.ensureExternalBaseline(orgWorkspaceDir, project, [target.normalized], now);

    const beforeDisk = this.inspectDiskFile(wikiRootPath, target.normalized);
    const head = this.getFileHead(project.id, target.normalized);
    const nextHash = sha256Buffer(data);

    mkdirSync(dirname(target.absolutePath), { recursive: true, mode: 0o700 });
    writeFileSync(target.absolutePath, data, { mode: 0o600 });

    if (beforeDisk.exists && beforeDisk.sha256 === nextHash && head && !head.deleted && head.latestBlobHash === nextHash) {
      return undefined;
    }

    const fileKind = classifyProjectWikiFileKind(basename(target.normalized));
    const isTextBlob = fileKind !== "asset" && data.byteLength <= MAX_STORED_TEXT_BLOB_BYTES;
    const nextText = isTextBlob ? data.toString("utf8") : null;
    const prevText = beforeDisk.exists && beforeDisk.isTextBlob ? beforeDisk.text : null;
    const op: WikiFileChangeOp = !beforeDisk.exists ? "create" : "update";
    const diff = isTextBlob ? computeTextDiff(prevText ?? "", nextText ?? "") : null;
    const affectedHeadings = fileKind === "markdown" ? computeAffectedHeadings(prevText, nextText) : [];
    const deviceLabel = params.sourceDeviceName?.trim() || params.sourceDeviceId?.trim() || "其他设备";

    return this.commitPreparedEntries(
      project.id,
      [
        {
          relativePath: target.normalized,
          op,
          fileKind,
          ...(beforeDisk.exists && beforeDisk.sha256 ? { prevBlobHash: beforeDisk.sha256 } : {}),
          nextBlobHash: nextHash,
          prevText,
          nextText,
          affectedHeadings,
          linesAdded: diff ? diff.stats.added + diff.stats.modified : 0,
          linesRemoved: diff ? diff.stats.removed + diff.stats.modified : 0,
          byteSize: data.byteLength,
          isTextBlob,
          nextLockedHeadings: fileKind === "markdown"
            ? computeUpdatedLockedHeadings({
                prevLocked: head?.lockedHeadings ?? [],
                beforeText: prevText,
                afterText: nextText,
                trustLevel: 2,
                op,
              })
            : [],
        },
      ],
      {
        actorType: "sync",
        actorId: params.sourceDeviceId?.trim() || undefined,
        trustLevel: 2,
        reason: `从同步设备「${deviceLabel}」拉取更新`,
      },
      now,
    );
  }

  private resolvePathAtSeq(projectId: string, relativePath: string, targetSeq: number): string {
    let cursor = normalizeWikiRelativePath(relativePath);
    // Trace backwards through renames that occurred strictly AFTER targetSeq
    const laterRenames = this.db
      .prepare(
        `SELECT relative_path, old_path, seq FROM wiki_file_changes
         WHERE project_id = ? AND op = 'rename' AND seq > ? ORDER BY seq DESC`,
      )
      .all(projectId, targetSeq) as Array<{ relative_path: string; old_path: string | null; seq: number }>;
    for (const r of laterRenames) {
      if (r.relative_path === cursor && r.old_path) {
        cursor = r.old_path;
      }
    }
    return cursor;
  }

  readFileAtRevision(projectId: string, relativePath: string, targetSeq: number): WikiHistoricalReadResult {
    const normalized = normalizeWikiRelativePath(relativePath);
    const effectivePath = this.resolvePathAtSeq(projectId, normalized, targetSeq);
    const row = this.db
      .prepare(
        `SELECT id, revision_id, project_id, seq, relative_path, old_path, op, file_kind,
                prev_blob_hash, next_blob_hash, affected_headings_json, lines_added, lines_removed, byte_size, created_at
         FROM wiki_file_changes
         WHERE project_id = ? AND relative_path = ? AND seq <= ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(projectId, effectivePath, targetSeq) as FileChangeRow | undefined;

    if (!row) {
      return {
        projectId,
        relativePath: normalized,
        requestedSeq: targetSeq,
        resolvedSeq: 0,
        title: basename(normalized),
        deleted: true,
        isMetaOnly: false,
        fileKind: classifyProjectWikiFileKind(basename(normalized)),
        byteSize: 0,
      };
    }

    const rev = this.getRevision(projectId, Number(row.seq));
    if (row.op === "delete" || !row.next_blob_hash) {
      return {
        projectId,
        relativePath: row.relative_path,
        requestedSeq: targetSeq,
        resolvedSeq: Number(row.seq),
        title: basename(row.relative_path),
        deleted: true,
        isMetaOnly: false,
        fileKind: row.file_kind as ProjectWikiFileKind,
        byteSize: 0,
        ...(rev ? { revision: rev } : {}),
      };
    }

    const blob = this.getBlobText(row.next_blob_hash);
    if (blob.isMetaOnly || !blob.found) {
      return {
        projectId,
        relativePath: row.relative_path,
        requestedSeq: targetSeq,
        resolvedSeq: Number(row.seq),
        title: basename(row.relative_path),
        deleted: false,
        isMetaOnly: true,
        fileKind: row.file_kind as ProjectWikiFileKind,
        byteSize: Number(row.byte_size),
        ...(rev ? { revision: rev } : {}),
      };
    }

    const content = blob.text ?? "";
    return {
      projectId,
      relativePath: row.relative_path,
      requestedSeq: targetSeq,
      resolvedSeq: Number(row.seq),
      title: row.file_kind === "markdown" ? extractMarkdownTitle(content, basename(row.relative_path)) : basename(row.relative_path),
      content,
      deleted: false,
      isMetaOnly: false,
      fileKind: row.file_kind as ProjectWikiFileKind,
      byteSize: Number(row.byte_size),
      ...(rev ? { revision: rev } : {}),
    };
  }

  diffRevisions(params: {
    orgWorkspaceDir?: string;
    project?: TaskProject;
    projectId?: string;
    relativePath: string;
    fromRevision?: number;
    toRevision?: number;
  }): WikiDiffSummary {
    const projectId = params.project?.id ?? params.projectId;
    if (!projectId) throw new Error("必须提供 projectId。");
    const normalized = normalizeWikiRelativePath(params.relativePath);
    if (params.orgWorkspaceDir && params.project && params.toRevision === undefined) {
      this.ensureExternalBaseline(params.orgWorkspaceDir, params.project, [normalized]);
    }

    const head = this.getFileHead(projectId, normalized);
    const toSeq = params.toRevision ?? head?.latestSeq ?? this.getLatestProjectSeq(projectId);
    if (toSeq <= 0) {
      throw new Error(`文档「${normalized}」暂无版本记录。`);
    }

    let fromSeq = params.fromRevision;
    if (fromSeq === undefined) {
      const priorRow = this.db
        .prepare(
          `SELECT seq FROM wiki_file_changes
           WHERE project_id = ? AND relative_path = ? AND seq < ?
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(projectId, this.resolvePathAtSeq(projectId, normalized, toSeq), toSeq) as { seq: number } | undefined;
      fromSeq = priorRow ? Number(priorRow.seq) : 0;
    }

    const beforeState = fromSeq > 0 ? this.readFileAtRevision(projectId, normalized, fromSeq) : null;
    const afterState = this.readFileAtRevision(projectId, normalized, toSeq);
    const isMetaOnly = Boolean(beforeState?.isMetaOnly || afterState.isMetaOnly);
    const beforeText = beforeState && !beforeState.deleted && !beforeState.isMetaOnly ? (beforeState.content ?? "") : "";
    const afterText = !afterState.deleted && !afterState.isMetaOnly ? (afterState.content ?? "") : "";

    const diff = computeTextDiff(beforeText, afterText, {
      beforeLabel: fromSeq > 0 ? `${normalized} (v${fromSeq})` : `${normalized} (初始)`,
      afterLabel: `${normalized} (v${toSeq})`,
    });

    return {
      projectId,
      relativePath: normalized,
      fromSeq,
      toSeq,
      isMetaOnly,
      unified: isMetaOnly ? "(非文本资产仅记录哈希与元数据，无行级文本差异)" : diff.unified,
      stats: diff.stats,
      rows: isMetaOnly ? [] : diff.rows,
      ...(fromSeq > 0 ? { fromRevision: this.getRevision(projectId, fromSeq) } : {}),
      ...(toSeq > 0 ? { toRevision: this.getRevision(projectId, toSeq) } : {}),
    };
  }

  /**
   * Traces when a keyword, phrase, or section heading was introduced, modified, or removed across history.
   */
  traceRule(params: {
    projectId: string;
    query: string;
    relativePath?: string;
    limit?: number;
  }): WikiTraceHit[] {
    const cleanQuery = params.query.trim();
    if (!cleanQuery) return [];
    const lowerQ = cleanQuery.toLowerCase();
    const normHeadingQ = normalizeHeadingKey(cleanQuery);
    const cap = Math.max(1, Math.min(40, Math.floor(params.limit ?? 15)));

    const candidatePaths = params.relativePath?.trim()
      ? [normalizeWikiRelativePath(params.relativePath)]
      : this.listFileHeads(params.projectId, { includeDeleted: true }).map((h) => h.relativePath);

    const hits: WikiTraceHit[] = [];
    for (const relPath of candidatePaths) {
      const changeRows = this.db
        .prepare(
          `SELECT c.id, c.revision_id, c.project_id, c.seq, c.relative_path, c.old_path, c.op, c.file_kind,
                  c.prev_blob_hash, c.next_blob_hash, c.affected_headings_json, c.lines_added, c.lines_removed, c.byte_size, c.created_at,
                  r.actor_type, r.actor_id, r.trust_level, r.matter_id, r.task_id, r.reason
           FROM wiki_file_changes c
           JOIN wiki_revisions r ON r.id = c.revision_id
           WHERE c.project_id = ? AND c.relative_path = ?
           ORDER BY c.seq ASC`,
        )
        .all(params.projectId, relPath) as Array<
          FileChangeRow & {
            actor_type: string;
            actor_id: string | null;
            trust_level: number;
            matter_id: string | null;
            task_id: string | null;
            reason: string;
          }
        >;

      let prevSnippet = "";
      let prevPresent = false;
      for (const row of changeRows) {
        if (row.file_kind === "asset") continue;
        const blob = row.op === "delete" ? null : this.getBlobText(row.next_blob_hash ?? undefined);
        const text = blob && !blob.isMetaOnly ? (blob.text ?? "") : "";
        const sections = row.file_kind === "markdown" ? extractMarkdownH2Sections(text) : [];
        const matchedSection = sections.find(
          (s) =>
            (normHeadingQ && s.key.includes(normHeadingQ))
            || s.heading.toLowerCase().includes(lowerQ)
            || s.body.toLowerCase().includes(lowerQ),
        );
        const matchingLines = text
          .split(/\r?\n/)
          .filter((line) => line.toLowerCase().includes(lowerQ));
        const present = Boolean(matchedSection || matchingLines.length > 0);
        const currentSnippet = matchedSection
          ? `## ${matchedSection.heading}\n${matchedSection.body}`
          : matchingLines.join("\n");

        let changeKind: WikiTraceHit["changeKind"] | null = null;
        if (!prevPresent && present) {
          changeKind = "introduced";
        } else if (prevPresent && !present) {
          changeKind = "removed";
        } else if (prevPresent && present && currentSnippet !== prevSnippet) {
          changeKind = "modified";
        }

        if (changeKind) {
          hits.push({
            relativePath: relPath,
            seq: Number(row.seq),
            changeKind,
            actorType: row.actor_type as WikiActorType,
            ...(row.actor_id ? { actorId: row.actor_id } : {}),
            trustLevel: (Number(row.trust_level) === 1 ? 1 : Number(row.trust_level) === 3 ? 3 : 2) as WikiTrustLevel,
            ...(row.matter_id ? { matterId: row.matter_id } : {}),
            ...(row.task_id ? { taskId: row.task_id } : {}),
            reason: row.reason,
            createdAt: Number(row.created_at),
            ...(matchedSection ? { matchedHeading: matchedSection.heading } : {}),
            excerpt: boundText((currentSnippet || prevSnippet).replace(/\s+/g, " ").trim(), 220),
          });
        }
        prevPresent = present;
        prevSnippet = currentSnippet;
      }
    }

    return hits.sort((a, b) => b.seq - a.seq).slice(0, cap);
  }

  rollbackFile(params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    relativePath: string;
    targetSeq: number;
    provenance?: Partial<WikiMutationProvenance>;
    now?: number;
  }): WikiCommitResult {
    const normalized = normalizeWikiRelativePath(params.relativePath);
    const snapshot = this.readFileAtRevision(params.project.id, normalized, params.targetSeq);
    if (snapshot.isMetaOnly) {
      throw new Error(`文件「${normalized}」为非文本二进制资产，仅保留了审计记录，无法恢复旧版本文件内容。`);
    }
    if (snapshot.deleted) {
      if (normalized === PROJECT_AGENTS_FILENAME) {
        throw new Error("AGENTS.md 为项目核心入口，不支持通过回滚删除。");
      }
      return this.applyChangeset({
        orgWorkspaceDir: params.orgWorkspaceDir,
        project: params.project,
        mutations: [{ op: "delete", relativePath: normalized }],
        provenance: {
          actorType: "rollback",
          trustLevel: 3,
          rollbackOfSeq: params.targetSeq,
          reason: params.provenance?.reason?.trim() || `将 ${normalized} 回滚至 v${params.targetSeq}（恢复前不存在）`,
          ...(params.provenance?.actorId ? { actorId: params.provenance.actorId } : {}),
          ...(params.provenance?.matterId ? { matterId: params.provenance.matterId } : {}),
        },
        now: params.now,
      });
    }

    return this.applyChangeset({
      orgWorkspaceDir: params.orgWorkspaceDir,
      project: params.project,
      mutations: [{ op: "write_text", relativePath: normalized, content: snapshot.content ?? "" }],
      provenance: {
        actorType: "rollback",
        trustLevel: 3,
        rollbackOfSeq: params.targetSeq,
        reason: params.provenance?.reason?.trim() || `将 ${normalized} 恢复至 v${params.targetSeq}`,
        ...(params.provenance?.actorId ? { actorId: params.provenance.actorId } : {}),
        ...(params.provenance?.matterId ? { matterId: params.provenance.matterId } : {}),
      },
      now: params.now,
    });
  }

  rollbackMatter(params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    matterId: string;
    seqs?: readonly number[];
    expectedCurrentSeqs?: Readonly<Record<string, number>>;
    force?: boolean;
    provenance?: Partial<WikiMutationProvenance>;
    now?: number;
  }): WikiMatterRollbackResult {
    const allRevisions = this.listRevisions({
      projectId: params.project.id,
      matterId: params.matterId,
      limit: 500,
    }).sort((a, b) => a.seq - b.seq);

    const requestedSeqs = params.seqs?.length
      ? new Set(params.seqs.filter((s) => Number.isInteger(s) && s > 0))
      : null;
    const revisions = requestedSeqs && requestedSeqs.size > 0
      ? allRevisions.filter((r) => r.actorType !== "rollback" && requestedSeqs.has(r.seq))
      : allRevisions;

    if (revisions.length === 0) {
      return { ok: true, conflicts: [], rolledBackPaths: [], skippedAssetPaths: [] };
    }

    const earliestByPath = new Map<string, WikiFileChangeRecord>();
    const latestSeqByPath = new Map<string, number>();
    const selectedSeqsByPath = new Map<string, Set<number>>();
    for (const rev of revisions) {
      for (const ch of rev.changes) {
        if (!earliestByPath.has(ch.relativePath)) {
          earliestByPath.set(ch.relativePath, ch);
        }
        latestSeqByPath.set(ch.relativePath, Math.max(latestSeqByPath.get(ch.relativePath) ?? 0, rev.seq));
        let set = selectedSeqsByPath.get(ch.relativePath);
        if (!set) {
          set = new Set<number>();
          selectedSeqsByPath.set(ch.relativePath, set);
        }
        set.add(rev.seq);
      }
    }

    const touchedPaths = [...earliestByPath.keys()];
    this.ensureExternalBaseline(params.orgWorkspaceDir, params.project, touchedPaths, params.now);

    const conflicts: WikiMatterRollbackConflict[] = [];
    for (const relPath of touchedPaths) {
      const head = this.getFileHead(params.project.id, relPath);
      const earliest = earliestByPath.get(relPath)!;
      const matterLast = latestSeqByPath.get(relPath) ?? 0;
      const selectedForPath = selectedSeqsByPath.get(relPath) ?? new Set<number>();

      // Detect ANY unselected revision of this file after `earliest.seq` — covering both
      // later edits (`seq > matterLast`) and interleaved edits (`earliest.seq < seq < matterLast`,
      // e.g. another matter editing the same doc between two selected revisions).
      const pathChangeRows = this.db
        .prepare(
          `SELECT seq FROM wiki_file_changes
           WHERE project_id = ? AND (relative_path = ? OR old_path = ?) AND seq > ?
           ORDER BY seq ASC`,
        )
        .all(params.project.id, relPath, relPath, earliest.seq) as Array<{ seq: number }>;

      let latestUnselectedSeq = 0;
      for (const row of pathChangeRows) {
        const seq = Number(row.seq);
        if (!selectedForPath.has(seq)) {
          latestUnselectedSeq = Math.max(latestUnselectedSeq, seq);
        }
      }
      if (head && head.latestSeq > matterLast) {
        latestUnselectedSeq = Math.max(latestUnselectedSeq, head.latestSeq);
      }

      if (latestUnselectedSeq > 0) {
        const conflictRev = this.getRevision(params.project.id, latestUnselectedSeq);
        const currentSeq = head?.latestSeq ?? Math.max(matterLast, latestUnselectedSeq);
        conflicts.push({
          relativePath: relPath,
          matterLastSeq: matterLast,
          currentSeq,
          laterActorType: conflictRev?.actorType,
          laterMatterId: conflictRev?.matterId,
        });
      }
    }

    if (conflicts.length > 0) {
      if (!params.force) {
        return { ok: false, conflicts, rolledBackPaths: [], skippedAssetPaths: [] };
      }
      if (params.expectedCurrentSeqs) {
        const expected = params.expectedCurrentSeqs;
        const staleOrUnexpected = conflicts.some((c) => expected[c.relativePath] !== c.currentSeq);
        if (staleOrUnexpected) {
          return { ok: false, conflicts, rolledBackPaths: [], skippedAssetPaths: [] };
        }
      }
    }

    const mutations: WikiPlannedMutation[] = [];
    const rolledBackPaths: string[] = [];
    const skippedAssetPaths: string[] = [];

    for (const [relPath, earliest] of earliestByPath.entries()) {
      if (earliest.fileKind === "asset") {
        skippedAssetPaths.push(relPath);
        continue;
      }
      if (!earliest.prevBlobHash) {
        if (relPath === PROJECT_AGENTS_FILENAME) continue;
        mutations.push({ op: "delete", relativePath: relPath });
        rolledBackPaths.push(relPath);
        continue;
      }
      const prevBlob = this.getBlobText(earliest.prevBlobHash);
      if (!prevBlob.found || prevBlob.isMetaOnly) {
        skippedAssetPaths.push(relPath);
        continue;
      }
      mutations.push({ op: "write_text", relativePath: relPath, content: prevBlob.text ?? "" });
      rolledBackPaths.push(relPath);
    }

    if (mutations.length === 0) {
      return { ok: true, conflicts, rolledBackPaths: [], skippedAssetPaths };
    }

    const defaultReason = requestedSeqs && requestedSeqs.size > 0
      ? `撤销任务 ${params.matterId} 的资料库修订（${[...requestedSeqs].sort((a, b) => a - b).map((s) => `v${s}`).join("、")}）`
      : `撤销任务 ${params.matterId} 对项目资料库的改动`;

    const commit = this.applyChangeset({
      orgWorkspaceDir: params.orgWorkspaceDir,
      project: params.project,
      mutations,
      provenance: {
        actorType: "rollback",
        trustLevel: 3,
        matterId: params.matterId,
        rollbackOfSeq: revisions[revisions.length - 1]!.seq,
        reason: params.provenance?.reason?.trim() || defaultReason,
        ...(params.provenance?.actorId ? { actorId: params.provenance.actorId } : {}),
      },
      now: params.now,
    });

    return {
      ok: commit.ok,
      conflicts,
      ...(commit.revision ? { revision: commit.revision } : {}),
      rolledBackPaths,
      skippedAssetPaths,
    };
  }

  /**
   * Detects trust-tier violations before writing: low-trust automated writers (L1: curator / signal_flow)
   * must NOT silently overwrite or delete high-trust user/boss-locked files or H2 sections (L3).
   */
  detectTrustProtectionConflicts(params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    mutations: readonly WikiPlannedMutation[];
    trustLevel: WikiTrustLevel;
  }): WikiTrustConflict[] {
    if (params.trustLevel >= 2) return [];
    const { path: wikiRootPath } = resolveProjectWikiRoot(params.orgWorkspaceDir, params.project);
    const conflicts: WikiTrustConflict[] = [];

    for (const m of params.mutations) {
      if (m.op === "delete") {
        const norm = normalizeWikiRelativePath(m.relativePath);
        const head = this.getFileHead(params.project.id, norm);
        if (head && !head.deleted && head.trustLevel >= 3) {
          conflicts.push({
            relativePath: norm,
            currentSeq: head.latestSeq,
            currentTrustLevel: head.trustLevel,
            attemptedTrustLevel: params.trustLevel,
            conflictedHeadings: head.lockedHeadings,
            reason: `自动任务（L1）不能静默删除人工/老板确认的文档（L3）：${norm}`,
            unifiedDiff: `--- ${norm} (v${head.latestSeq})\n+++ /dev/null\n`,
          });
        }
        continue;
      }
      if (m.op === "rename") {
        const norm = normalizeWikiRelativePath(m.fromPath);
        const head = this.getFileHead(params.project.id, norm);
        if (head && !head.deleted && head.trustLevel >= 3) {
          conflicts.push({
            relativePath: norm,
            currentSeq: head.latestSeq,
            currentTrustLevel: head.trustLevel,
            attemptedTrustLevel: params.trustLevel,
            conflictedHeadings: head.lockedHeadings,
            reason: `自动任务（L1）不能静默重命名人工/老板确认的文档（L3）：${norm}`,
            unifiedDiff: `rename ${norm} -> ${m.toPath}`,
          });
        }
        continue;
      }
      if (m.op !== "write_text") continue;
      const norm = normalizeWikiRelativePath(m.relativePath);
      this.ensureExternalBaseline(params.orgWorkspaceDir, params.project, [norm]);
      const head = this.getFileHead(params.project.id, norm);
      if (!head || head.deleted || head.trustLevel < 3) continue;

      const beforeDisk = this.inspectDiskFile(wikiRootPath, norm);
      const beforeText = beforeDisk.exists && beforeDisk.isTextBlob ? (beforeDisk.text ?? "") : "";
      if (beforeText === m.content) continue;

      const fileKind = classifyProjectWikiFileKind(basename(norm));
      if (fileKind === "markdown" && head.lockedHeadings.length > 0) {
        const beforeSections = new Map(extractMarkdownH2Sections(beforeText).map((s) => [s.key, s]));
        const afterSections = new Map(extractMarkdownH2Sections(m.content).map((s) => [s.key, s]));
        const conflictedHeadings: string[] = [];
        for (const locked of head.lockedHeadings) {
          const key = normalizeHeadingKey(locked);
          const prev = beforeSections.get(key);
          if (!prev) continue;
          const next = afterSections.get(key);
          if (!next) {
            conflictedHeadings.push(locked);
            continue;
          }
          if (next.body !== prev.body && !isPurelyAdditiveSectionUpdate(prev.body, next.body)) {
            conflictedHeadings.push(locked);
          }
        }
        if (conflictedHeadings.length === 0) {
          // Purely additive appends or brand-new unlocked sections on an L3 doc are safe and allowed!
          continue;
        }
        const diff = computeTextDiff(beforeText, m.content, {
          beforeLabel: `${norm} (v${head.latestSeq} · L3)`,
          afterLabel: `${norm} (待审修订提案)`,
        });
        conflicts.push({
          relativePath: norm,
          currentSeq: head.latestSeq,
          currentTrustLevel: head.trustLevel,
          attemptedTrustLevel: params.trustLevel,
          conflictedHeadings,
          reason: `自动修订尝试改写/删除人工保护小节（${conflictedHeadings.join("、")}），已转为待审提案`,
          unifiedDiff: boundText(diff.unified, 12_000),
        });
      } else if (
        fileKind === "markdown"
        && isPurelyAdditiveSectionUpdate(stripYamlFrontmatter(beforeText), stripYamlFrontmatter(m.content))
      ) {
        // Whole-doc L3 markdown with no H2 headings: allow strictly additive trailing additions / new H2 sections
        continue;
      } else {
        const diff = computeTextDiff(beforeText, m.content, {
          beforeLabel: `${norm} (v${head.latestSeq} · L3)`,
          afterLabel: `${norm} (待审修订提案)`,
        });
        conflicts.push({
          relativePath: norm,
          currentSeq: head.latestSeq,
          currentTrustLevel: head.trustLevel,
          attemptedTrustLevel: params.trustLevel,
          conflictedHeadings: [],
          reason: `自动修订尝试覆写人工保护文档（${norm}），已转为待审提案`,
          unifiedDiff: boundText(diff.unified, 12_000),
        });
      }
    }

    return conflicts;
  }

  /**
   * Explicitly toggles L3 overwrite protection on a tracked Project Library file (or updates
   * which H2 headings remain locked) without creating a spurious content revision.
   */
  setFileProtection(params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    relativePath: string;
    protected: boolean;
    lockedHeadings?: readonly string[];
    now?: number;
  }): WikiFileHeadRecord | undefined {
    const now = params.now ?? Date.now();
    const normalized = normalizeWikiRelativePath(params.relativePath);
    this.ensureExternalBaseline(params.orgWorkspaceDir, params.project, [normalized], now);
    const head = this.getFileHead(params.project.id, normalized);
    if (!head || head.deleted) return undefined;

    const { path: wikiRootPath } = resolveProjectWikiRoot(params.orgWorkspaceDir, params.project);
    const disk = this.inspectDiskFile(wikiRootPath, normalized);
    const fileKind = classifyProjectWikiFileKind(basename(normalized));

    let nextTrust: WikiTrustLevel;
    let nextLocked: string[];

    if (!params.protected) {
      nextTrust = 2;
      nextLocked = [];
    } else if (Array.isArray(params.lockedHeadings)) {
      if (fileKind === "markdown" && disk.exists && disk.isTextBlob && disk.text !== null) {
        const currentByKey = new Map(extractMarkdownH2Sections(disk.text).map((s) => [s.key, s.heading]));
        const seen = new Set<string>();
        nextLocked = [];
        for (const h of params.lockedHeadings) {
          const key = normalizeHeadingKey(h);
          const canonical = currentByKey.get(key);
          if (!key || !canonical || seen.has(key)) continue;
          seen.add(key);
          nextLocked.push(canonical);
        }
        nextLocked = nextLocked.slice(0, 48);
      } else {
        nextLocked = [];
      }
      // If the caller explicitly cleared the last locked heading on a markdown doc that has H2 sections,
      // drop protection down to L2 instead of silently switching into whole-document lock.
      if (nextLocked.length === 0 && fileKind === "markdown" && disk.exists && disk.text !== null && extractMarkdownH2Sections(disk.text).length > 0) {
        nextTrust = 2;
      } else {
        nextTrust = 3;
      }
    } else {
      nextTrust = 3;
      nextLocked = fileKind === "markdown" && disk.exists && disk.isTextBlob && disk.text !== null
        ? extractMarkdownH2Sections(disk.text).map((s) => s.heading).slice(0, 48)
        : [];
    }

    this.db
      .prepare(
        `UPDATE wiki_file_heads
         SET trust_level = ?, locked_headings_json = ?, updated_at = ?
         WHERE project_id = ? AND relative_path = ?`,
      )
      .run(nextTrust, JSON.stringify(nextLocked), now, params.project.id, normalized);

    return this.getFileHead(params.project.id, normalized);
  }

  /**
   * Pure deterministic 0-token Project Library health auditor ("Wiki Gardening"):
   * checks revisions since last gardening pass, broken [[wikilinks]], duplicate H2 headings, and stale docs.
   */
  auditWikiHealth(
    orgWorkspaceDir: string,
    project: TaskProject,
    options?: { now?: number; staleDays?: number },
  ): WikiHealthAuditReport {
    const now = options?.now ?? Date.now();
    const staleDays = Math.max(7, options?.staleDays ?? 60);
    const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
    const latestSeq = this.getLatestProjectSeq(project.id);
    const lastGardeningRow = this.db
      .prepare("SELECT MAX(seq) AS max_seq FROM wiki_revisions WHERE project_id = ? AND actor_type = 'gardening'")
      .get(project.id) as { max_seq: number | null } | undefined;
    const lastGardeningSeq = lastGardeningRow?.max_seq != null ? Number(lastGardeningRow.max_seq) : 0;
    const revisionsSinceLastGardening = Math.max(0, latestSeq - lastGardeningSeq);

    const heads = this.listFileHeads(project.id);
    const headByPath = new Map(heads.map((h) => [h.relativePath, h]));
    const lockedL3Docs = heads.filter((h) => h.trustLevel >= 3).length;
    const lockedL3Headings = heads.reduce((acc, h) => acc + h.lockedHeadings.length, 0);

    const diskFiles = existsSync(wikiRootPath) ? collectWikiFilesFlat(wikiRootPath) : [];
    const brokenLinks: Array<{ sourcePath: string; targetRef: string }> = [];
    const headingMap = new Map<string, { display: string; paths: Set<string> }>();
    const staleDocs: Array<{ relativePath: string; lastSeq: number; updatedAt: number; ageDays: number }> = [];
    const bloatedDocs: Array<{ relativePath: string; byteSize: number; sectionCount: number; bulletCount: number }> = [];
    const similarHeadingGroups: Array<{ relativePath: string; headings: string[] }> = [];

    for (const file of diskFiles) {
      let raw = "";
      try {
        raw = readFileSync(file.absolutePath, "utf8");
      } catch {
        continue;
      }

      // 1. Check [[...]] links
      const body = stripYamlFrontmatter(raw);
      let inFence = false;
      for (const line of body.split(/\r?\n/)) {
        if (/^\s*(`{3,}|~{3,})/.test(line)) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        for (const match of line.matchAll(/\[\[([^[\]|]+?)(?:\|[^[\]]+?)?\]\]/g)) {
          const ref = match[1]?.trim();
          if (!ref || /^[a-z]+:/i.test(ref)) continue;
          const cleanRef = ref.replace(/^\.\//, "");
          const directAbs = join(wikiRootPath, ...cleanRef.split("/"));
          const withMdAbs = cleanRef.endsWith(".md") ? directAbs : `${directAbs}.md`;
          const underWikiAbs = join(wikiRootPath, "wiki", ...cleanRef.split("/"));
          const underWikiMdAbs = cleanRef.endsWith(".md") ? underWikiAbs : `${underWikiAbs}.md`;
          if (
            !existsSync(directAbs)
            && !existsSync(withMdAbs)
            && !existsSync(underWikiAbs)
            && !existsSync(underWikiMdAbs)
          ) {
            if (brokenLinks.length < 30) {
              brokenLinks.push({ sourcePath: file.relativePath, targetRef: ref });
            }
          }
        }
      }

      // 2. Collect H2 headings (excluding AGENTS.md structural headings), intra-file similarity, and bloat metrics
      if (file.relativePath !== PROJECT_AGENTS_FILENAME && classifyProjectWikiFileKind(file.relativePath) === "markdown") {
        const sections = extractMarkdownH2Sections(raw);
        let totalBullets = 0;
        let maxSectionBullets = 0;
        for (const sec of sections) {
          let secBullets = 0;
          let secInFence = false;
          for (const secLine of sec.body.split("\n")) {
            const t = secLine.trim();
            if (/^(`{3,}|~{3,})/.test(t)) {
              secInFence = !secInFence;
              continue;
            }
            if (!secInFence && /^\s*[-*+•]\s+\S/.test(secLine)) {
              secBullets += 1;
            }
          }
          totalBullets += secBullets;
          if (secBullets > maxSectionBullets) maxSectionBullets = secBullets;

          if (!sec.key || sec.key.length < 2) continue;
          const bucket = headingMap.get(sec.key) ?? { display: sec.heading, paths: new Set<string>() };
          bucket.paths.add(file.relativePath);
          headingMap.set(sec.key, bucket);
        }

        const byteSize = Buffer.byteLength(raw, "utf8");
        if (
          byteSize >= WIKI_AUDIT_BLOAT_MIN_BYTES
          || sections.length >= WIKI_AUDIT_BLOAT_MIN_SECTIONS
          || maxSectionBullets >= WIKI_AUDIT_BLOAT_MIN_SECTION_BULLETS
        ) {
          bloatedDocs.push({
            relativePath: file.relativePath,
            byteSize,
            sectionCount: sections.length,
            bulletCount: totalBullets,
          });
        }

        const intraGroups = findSimilarHeadingGroups(sections.map((s) => s.heading));
        for (const grp of intraGroups) {
          if (similarHeadingGroups.length >= 30) break;
          similarHeadingGroups.push({
            relativePath: file.relativePath,
            headings: grp,
          });
        }
      }

      // 3. Stale doc check
      if (file.relativePath !== PROJECT_AGENTS_FILENAME) {
        const head = headByPath.get(file.relativePath);
        const updatedAt = head?.updatedAt ?? file.updatedAt;
        const ageDays = Math.floor(Math.max(0, now - updatedAt) / 86_400_000);
        const lastSeq = head?.latestSeq ?? 0;
        if (ageDays >= staleDays && (latestSeq - lastSeq) >= 15) {
          staleDocs.push({ relativePath: file.relativePath, lastSeq, updatedAt, ageDays });
        }
      }
    }

    bloatedDocs.sort((a, b) => b.byteSize - a.byteSize || b.sectionCount - a.sectionCount);

    const duplicateHeadings = [...headingMap.values()]
      .filter((b) => b.paths.size >= 2)
      .map((b) => ({ heading: b.display, paths: [...b.paths].sort() }))
      .slice(0, 20);

    const recommendations: string[] = [];
    if (similarHeadingGroups.length > 0) {
      recommendations.push(`发现 ${similarHeadingGroups.length} 组单文档内高度相似的重复小节，建议立即执行资料整理合并去重。`);
    }
    if (bloatedDocs.length > 0) {
      const topDoc = bloatedDocs[0]!;
      recommendations.push(
        `发现 ${bloatedDocs.length} 篇文档体积偏大或小节过多（如 ${topDoc.relativePath}，${(topDoc.byteSize / 1024).toFixed(1)} KB / ${topDoc.sectionCount} 节），建议整理精简。`,
      );
    }
    if (brokenLinks.length > 0) {
      recommendations.push(`发现 ${brokenLinks.length} 处失效资料库双链（[[...]]），建议补齐或清理。`);
    }
    if (duplicateHeadings.length > 0) {
      recommendations.push(`发现 ${duplicateHeadings.length} 个重复主题小节分散在多个文档中，建议合并收敛以减少冲突。`);
    }
    if (staleDocs.length > 0) {
      recommendations.push(`发现 ${staleDocs.length} 篇长期未更新的文档，建议核对是否已被新决策替代。`);
    }
    if (revisionsSinceLastGardening >= 15) {
      recommendations.push(`资料库自上次整理以来已累计 ${revisionsSinceLastGardening} 个修订版本，建议发起一次周期整理（Wiki Gardening）。`);
    }

    const needsGardening =
      revisionsSinceLastGardening >= 15
      || similarHeadingGroups.length > 0
      || bloatedDocs.length > 0
      || duplicateHeadings.length > 0;

    return {
      projectId: project.id,
      latestSeq,
      totalTrackedDocs: diskFiles.length,
      revisionsSinceLastGardening,
      lockedL3Docs,
      lockedL3Headings,
      brokenLinks,
      duplicateHeadings,
      staleDocs,
      bloatedDocs,
      similarHeadingGroups,
      needsGardening,
      recommendations,
    };
  }

  /**
   * Exports compact portable revision history (metadata + UTF-8 text snapshots, omitting binary blobs)
   * for multi-device sync shards (`wiki-history/<slug>.ndjson.gz`).
   */
  exportRevisionLog(projectId: string, limit = 100): Array<{
    revision: WikiRevisionRecord;
    blobs: Record<string, { encoding: "gzip" | "meta_only"; text?: string; byteSize: number }>;
  }> {
    const revisions = this.listRevisions({ projectId, limit }).sort((a, b) => a.seq - b.seq);
    const out: Array<{
      revision: WikiRevisionRecord;
      blobs: Record<string, { encoding: "gzip" | "meta_only"; text?: string; byteSize: number }>;
    }> = [];
    const seenBlobs = new Set<string>();
    for (const rev of revisions) {
      const blobs: Record<string, { encoding: "gzip" | "meta_only"; text?: string; byteSize: number }> = {};
      for (const ch of rev.changes) {
        for (const hash of [ch.prevBlobHash, ch.nextBlobHash]) {
          if (!hash || seenBlobs.has(hash)) continue;
          seenBlobs.add(hash);
          const blob = this.getBlobText(hash);
          if (!blob.found) continue;
          blobs[hash] = blob.isMetaOnly
            ? { encoding: "meta_only", byteSize: blob.byteSize }
            : { encoding: "gzip", text: blob.text ?? "", byteSize: blob.byteSize };
        }
      }
      out.push({ revision: rev, blobs });
    }
    return out;
  }

  /**
   * Idempotently imports portable revision history from another synced device without colliding on local seq.
   */
  importRevisionLog(
    projectId: string,
    entries: ReadonlyArray<{
      revision: WikiRevisionRecord;
      blobs?: Record<string, { encoding: "gzip" | "meta_only"; text?: string; byteSize: number }>;
    }>,
  ): { importedRevisions: number; skippedExisting: number } {
    if (entries.length === 0) return { importedRevisions: 0, skippedExisting: 0 };
    let importedRevisions = 0;
    let skippedExisting = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of entries) {
        const rev = item.revision;
        if (!rev?.id) continue;
        const exists = this.db.prepare("SELECT 1 FROM wiki_revisions WHERE id = ?").get(rev.id);
        if (exists) {
          skippedExisting += 1;
          continue;
        }
        if (item.blobs) {
          for (const [hash, b] of Object.entries(item.blobs)) {
            this.storeBlob(hash, b.encoding === "gzip" ? (b.text ?? "") : null, b.byteSize, rev.createdAt);
          }
        }
        const nextSeq = this.getLatestProjectSeq(projectId) + 1;
        this.db
          .prepare(
            `INSERT INTO wiki_revisions (
               id, project_id, seq, actor_type, actor_id, trust_level,
               matter_id, task_id, run_id, approval_id, rollback_of_seq, reason, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            rev.id,
            projectId,
            nextSeq,
            rev.actorType,
            rev.actorId ?? null,
            rev.trustLevel,
            rev.matterId ?? null,
            rev.taskId ?? null,
            rev.runId ?? null,
            rev.approvalId ?? null,
            rev.rollbackOfSeq ?? null,
            rev.reason ?? "",
            rev.createdAt,
          );
        for (const ch of rev.changes ?? []) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO wiki_file_changes (
                 id, revision_id, project_id, seq, relative_path, old_path, op, file_kind,
                 prev_blob_hash, next_blob_hash, affected_headings_json, lines_added, lines_removed, byte_size, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              ch.id || `wchg:${randomUUID()}`,
              rev.id,
              projectId,
              nextSeq,
              ch.relativePath,
              ch.oldPath ?? null,
              ch.op,
              ch.fileKind,
              ch.prevBlobHash ?? null,
              ch.nextBlobHash ?? null,
              JSON.stringify(ch.affectedHeadings ?? []),
              ch.linesAdded ?? 0,
              ch.linesRemoved ?? 0,
              ch.byteSize ?? 0,
              ch.createdAt ?? rev.createdAt,
            );
        }
        importedRevisions += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw err;
    }

    return { importedRevisions, skippedExisting };
  }
}
