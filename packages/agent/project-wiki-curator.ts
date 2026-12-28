import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname, join, posix } from "node:path";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  appendWikiLinkToAgentsFile,
  collectProjectWikiAssetsFlat,
  collectWikiFilesFlat,
  ensureProjectWikiScaffold,
  extractMarkdownTitle,
  normalizeWikiRelativePath,
  PROJECT_AGENTS_FILENAME,
  PROJECT_FILES_SUBDIR,
  PROJECT_WIKI_SUBDIR,
  resolveProjectWikiRoot,
  saveProjectWikiFileFromSource,
  stripYamlFrontmatter,
  writeProjectWikiFile,
} from "./project-wiki.ts";
import {
  boundText,
  type ApprovalActionKind,
  type ApprovalStatus,
  type MatterDocumentKind,
  type MatterDocumentStatus,
  type TaskProject,
  type WikiMutationProvenance,
  type WikiRevisionRecord,
} from "./protocol.ts";
import type { ProjectWikiVersionStore, WikiPlannedMutation } from "./project-wiki-versions.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";

export type ProjectWikiSignalKind =
  | "doc_written"
  | "doc_approved"
  | "decision_resolved"
  | "subtask_completed"
  | "turn_delivered"
  | "matter_closed";

export type ProjectWikiSignalPriority = "high" | "normal" | "low";

export interface ProjectWikiSignalInput {
  kind: ProjectWikiSignalKind;
  projectId: string;
  rootTaskId?: string;
  sourceTaskId?: string;
  taskTitle?: string;
  text?: string;
  docId?: string;
  docKind?: MatterDocumentKind;
  docTitle?: string;
  docStatus?: MatterDocumentStatus;
  docRevision?: number;
  approvalActionKind?: ApprovalActionKind;
  approvalStatus?: ApprovalStatus;
  approvalTitle?: string;
  approvalChoice?: string;
  approvalNote?: string;
  agentAlreadyWroteWiki?: boolean;
  hasDurableArtifacts?: boolean;
  at?: number;
}

export interface ProjectWikiSignalEvaluation {
  eligible: boolean;
  priority: ProjectWikiSignalPriority;
  reason: string;
}

export interface ProjectWikiMatterWatermark {
  lastTurnAt?: number;
  lastTurnTaskId?: string;
  lastSubtaskAt?: number;
  lastDecisionAt?: number;
  docRevisions?: Record<string, number>;
}

export interface ProjectWikiCuratorState {
  version: 1;
  lastCuratedAt?: number;
  lastWriteAt?: number;
  lastGardenedAt?: number;
  lastGardenAttemptAt?: number;
  lastEvidenceHash?: string;
  lastWrittenPaths?: string[];
  matters: Record<string, ProjectWikiMatterWatermark>;
}

export interface ProjectWikiEvidenceItem {
  kind: "doc" | "decision" | "subtask" | "turn";
  matterId: string;
  matterTitle: string;
  at: number;
  headline: string;
  body: string;
  docId?: string;
  docRevision?: number;
  taskId?: string;
}

export interface ProjectWikiCandidateArtifact {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  matterId: string;
  matterTitle: string;
  at: number;
}

export interface ProjectWikiCatalogSectionExcerpt {
  heading: string;
  content: string;
  bulletCount: number;
  locked?: boolean;
}

export interface ProjectWikiCatalogEntry {
  relativePath: string;
  title: string;
  headings: string[];
  totalHeadings?: number;
  byteSize?: number;
  updatedAt: number;
  excerpt?: string;
  relevantSections?: ProjectWikiCatalogSectionExcerpt[];
  protectedLevel?: 3;
  lockedHeadings?: string[];
}

export interface ProjectWikiCuratorContext {
  project: Pick<TaskProject, "id" | "name" | "description" | "defaultCwd" | "slug" | "wikiDir">;
  agentsExcerpt: string;
  catalog: ProjectWikiCatalogEntry[];
  existingAssets?: Array<{ relativePath: string; name: string; size: number }>;
  evidence: ProjectWikiEvidenceItem[];
  candidateArtifacts?: ProjectWikiCandidateArtifact[];
  defaultCreatePrefix: string;
  dateStamp: string;
}

export type ProjectWikiCuratorOperation =
  | {
      op: "upsert_section";
      relativePath: string;
      pageTitle?: string;
      sectionHeading: string;
      content: string;
    }
  | {
      op: "merge_sections";
      relativePath: string;
      pageTitle?: string;
      targetHeading: string;
      sourceHeadings: string[];
      content: string;
    }
  | {
      op: "append_bullets";
      relativePath: string;
      pageTitle?: string;
      sectionHeading?: string;
      bullets: string[];
    }
  | {
      op: "archive_artifact";
      artifactId: string;
      relativePath: string;
    };

export interface ParsedProjectWikiCurationPlan {
  skip: boolean;
  reason?: string;
  operations: ProjectWikiCuratorOperation[];
}

export type ProjectWikiCuratorCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

export interface ProjectWikiStagedProposal {
  projectId: string;
  relativePath: string;
  content: string;
  reason: string;
  baseSeq: number;
  unifiedDiff: string;
  conflictedHeadings: string[];
  matterId?: string;
}

export interface ProjectWikiApplyResult {
  changed: boolean;
  writtenPaths: string[];
  createdPaths: string[];
  stagedPaths?: string[];
  skippedOperations: number;
  revision?: WikiRevisionRecord;
}

export interface ProjectWikiCurationRunResult {
  ok: boolean;
  skipped: boolean;
  reason?: string;
  writtenPaths: string[];
  createdPaths: string[];
  stagedPaths?: string[];
  evidenceHash: string;
  revision?: WikiRevisionRecord;
}

export const PROJECT_WIKI_CURATOR_STATE_PREFIX = "project_wiki_curator_state:";
export const DEFAULT_WIKI_DEBOUNCE_HIGH_MS = 12_000;
export const DEFAULT_WIKI_DEBOUNCE_CLOSE_MS = 4_000;
export const DEFAULT_WIKI_DEBOUNCE_LOW_MS = 45_000;
export const DEFAULT_WIKI_COOLDOWN_MS = 90_000;

const MAX_TRACKED_MATTERS = 40;
const MAX_OPERATIONS_PER_PASS = 3;
const MAX_SECTION_CHARS = 3_600;
const MAX_MERGED_SECTION_BYTES = 4_800;
const MAX_SOURCE_HEADINGS_PER_MERGE = 8;
const MAX_BULLETS_PER_OP = 12;
const MAX_BULLET_CHARS = 640;
const MAX_EVIDENCE_ITEMS = 14;
const MAX_CANDIDATE_ARTIFACTS = 12;
const MAX_CATALOG_HEADINGS = 60;
const MAX_PROMPT_HEADINGS = 40;
const MAX_CATALOG_EXCERPT_FILES = 4;
const MAX_CATALOG_EXCERPT_CHARS = 2_400;
const MAX_RELEVANT_SECTIONS_TOTAL = 8;
const MAX_RELEVANT_SECTIONS_PER_FILE = 4;
const MAX_SECTION_EXCERPT_BYTES = 2_400;
const MAX_TOTAL_EXCERPT_BYTES = 14_000;
const MAX_CURATOR_AUTO_ARCHIVE_BYTES = 25 * 1024 * 1024;

const CURATOR_SENSITIVE_ARTIFACT_EXTS = new Set([
  ".p12", ".pfx", ".key", ".pem", ".jks", ".keystore", ".kdbx", ".env", ".ppk",
]);
const CURATOR_EPHEMERAL_ARTIFACT_EXTS = new Set([
  ".dmg", ".pkg", ".exe", ".msi", ".appimage", ".deb", ".rpm", ".iso",
  ".log", ".tmp", ".bak", ".part", ".crdownload",
  ".mp4", ".mov", ".webm", ".mkv", ".avi",
]);
const CURATOR_SENSITIVE_NAME_RE = /(?:^|[._-])(?:private[-_]?key|id_rsa|id_ed25519|credentials?|secrets?|passwd|password|api[-_]?key|tokens?)(?:[._-]|$)/i;
const CURATOR_EPHEMERAL_NAME_RE = /^(?:screenshot[-_]|browser[-_]screenshot|debug[-_]|tmp[-_]|temp[-_]|网页工具原文\.txt$)/i;
const PRIVATE_KEY_PEM_MARKER_RE = /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/;

export function isCuratorArchivableArtifact(art: { name: string; mimeType?: string; size: number }): boolean {
  const name = art.name.trim();
  if (!name || !Number.isFinite(art.size) || art.size <= 0 || art.size > MAX_CURATOR_AUTO_ARCHIVE_BYTES) {
    return false;
  }
  const ext = extname(name).toLowerCase();
  if (CURATOR_SENSITIVE_ARTIFACT_EXTS.has(ext) || CURATOR_EPHEMERAL_ARTIFACT_EXTS.has(ext)) {
    return false;
  }
  if (CURATOR_SENSITIVE_NAME_RE.test(name) || CURATOR_EPHEMERAL_NAME_RE.test(name)) {
    return false;
  }
  return true;
}

function fileContainsPrivateKeyMaterial(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(2048);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString("utf8");
    return PRIVATE_KEY_PEM_MARKER_RE.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function normalizeCuratorAssetTargetPath(rawPath: string, fallbackFileName?: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  let candidate = trimmed;
  if (!candidate || candidate.endsWith("/")) {
    const cleanFallback = fallbackFileName
      ? basename(fallbackFileName.trim().replace(/\\/g, "/")).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_")
      : "";
    if (!cleanFallback) return null;
    candidate = candidate ? posix.join(candidate, cleanFallback) : posix.join(PROJECT_FILES_SUBDIR, cleanFallback);
  }
  let normalized: string;
  try {
    normalized = normalizeWikiRelativePath(candidate);
  } catch {
    return null;
  }
  if (normalized.split("/").some((seg) => seg.toLowerCase() === PROJECT_AGENTS_FILENAME.toLowerCase())) {
    return null;
  }
  if (!normalized.startsWith(`${PROJECT_FILES_SUBDIR}/`) && !normalized.startsWith(`${PROJECT_WIKI_SUBDIR}/`)) {
    normalized = posix.join(PROJECT_FILES_SUBDIR, normalized);
  }
  try {
    return normalizeWikiRelativePath(normalized);
  } catch {
    return null;
  }
}

const KNOWLEDGE_APPROVAL_KINDS = new Set<ApprovalActionKind>([
  "owner_escalation",
  "plan_approval",
]);

const UI_CARD_FENCE_RE = /```[ \t]*(?:a2ui|keyline-card)[ \t]*\r?\n[\s\S]*?```/gi;
const KNOWLEDGE_KEYWORDS_RE =
  /(?:架构|设计|方案|决定|决策|拍板|约定|规范|红线|根因|原因|踩坑|修复|排查|接口|端口|配置|目录|流程|结论|选型|依赖|迁移|策略|兼容|边界|协议|数据流|数据结构|权限|部署|构建|发布|测试环境|验收标准|architecture|decision|convention|root\s*cause|workaround|endpoint|schema|migration|contract|trade-?off|protocol|runbook|config|workflow)/i;
const TECH_FACT_RE =
  /(?:https?:\/\/[^\s)]+|`[^`\n]{3,80}`|(?:\b[a-z0-9_-]+\/){2,}[a-z0-9_.-]+|\.(?:ts|tsx|js|mjs|rs|py|go|sql|json|yaml|yml|toml|md)\b|\/api\/[a-z0-9_/-]+|\b[A-Z][A-Z0-9_]{3,}\b)/;
const BOOTSTRAP_TITLE_RE = /^初始化项目「/;
const TRIVIAL_REPLY_RE = /^(?:好的|收到|明白|了解|已收到|已开启后台任务|已创建任务|已完成|ok|done|got it)[。！!.\s]*$/i;

const CANONICAL_WIKI_PRIORITY = new Map<string, number>([
  ["wiki/architecture.md", 0],
  ["wiki/decisions.md", 1],
  ["wiki/product.md", 2],
  ["wiki/runbook.md", 3],
  ["wiki/overview.md", 4],
  ["architecture.md", 0],
  ["decisions.md", 1],
  ["product.md", 2],
  ["runbook.md", 3],
  ["overview.md", 4],
]);

export function projectWikiCuratorStateKey(projectId: string): string {
  return `${PROJECT_WIKI_CURATOR_STATE_PREFIX}${projectId.trim()}`;
}

export function normalizeProjectWikiCuratorState(raw: unknown): ProjectWikiCuratorState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { version: 1, matters: {} };
  }
  const obj = raw as Record<string, unknown>;
  const mattersRaw = obj.matters && typeof obj.matters === "object" && !Array.isArray(obj.matters)
    ? (obj.matters as Record<string, unknown>)
    : {};
  const matters: Record<string, ProjectWikiMatterWatermark> = {};
  for (const [matterId, val] of Object.entries(mattersRaw)) {
    if (!matterId.trim() || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const m = val as Record<string, unknown>;
    const docRevisions: Record<string, number> = {};
    if (m.docRevisions && typeof m.docRevisions === "object" && !Array.isArray(m.docRevisions)) {
      for (const [docId, rev] of Object.entries(m.docRevisions as Record<string, unknown>)) {
        if (typeof rev === "number" && Number.isFinite(rev) && rev > 0) {
          docRevisions[docId] = Math.floor(rev);
        }
      }
    }
    matters[matterId] = {
      ...(typeof m.lastTurnAt === "number" && Number.isFinite(m.lastTurnAt) ? { lastTurnAt: m.lastTurnAt } : {}),
      ...(typeof m.lastTurnTaskId === "string" && m.lastTurnTaskId.trim() ? { lastTurnTaskId: m.lastTurnTaskId.trim() } : {}),
      ...(typeof m.lastSubtaskAt === "number" && Number.isFinite(m.lastSubtaskAt) ? { lastSubtaskAt: m.lastSubtaskAt } : {}),
      ...(typeof m.lastDecisionAt === "number" && Number.isFinite(m.lastDecisionAt) ? { lastDecisionAt: m.lastDecisionAt } : {}),
      ...(Object.keys(docRevisions).length > 0 ? { docRevisions } : {}),
    };
  }
  return {
    version: 1,
    ...(typeof obj.lastCuratedAt === "number" && Number.isFinite(obj.lastCuratedAt) ? { lastCuratedAt: obj.lastCuratedAt } : {}),
    ...(typeof obj.lastWriteAt === "number" && Number.isFinite(obj.lastWriteAt) ? { lastWriteAt: obj.lastWriteAt } : {}),
    ...(typeof obj.lastGardenedAt === "number" && Number.isFinite(obj.lastGardenedAt) ? { lastGardenedAt: obj.lastGardenedAt } : {}),
    ...(typeof obj.lastGardenAttemptAt === "number" && Number.isFinite(obj.lastGardenAttemptAt) ? { lastGardenAttemptAt: obj.lastGardenAttemptAt } : {}),
    ...(typeof obj.lastEvidenceHash === "string" && obj.lastEvidenceHash.trim() ? { lastEvidenceHash: obj.lastEvidenceHash.trim() } : {}),
    ...(Array.isArray(obj.lastWrittenPaths)
      ? { lastWrittenPaths: obj.lastWrittenPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 12) }
      : {}),
    matters,
  };
}

export function pruneProjectWikiCuratorState(state: ProjectWikiCuratorState): ProjectWikiCuratorState {
  const entries = Object.entries(state.matters);
  if (entries.length <= MAX_TRACKED_MATTERS) return state;
  const sorted = entries.sort(([, a], [, b]) => {
    const maxA = Math.max(a.lastTurnAt ?? 0, a.lastSubtaskAt ?? 0, a.lastDecisionAt ?? 0);
    const maxB = Math.max(b.lastTurnAt ?? 0, b.lastSubtaskAt ?? 0, b.lastDecisionAt ?? 0);
    return maxB - maxA;
  });
  const pruned: Record<string, ProjectWikiMatterWatermark> = {};
  for (const [id, wm] of sorted.slice(0, MAX_TRACKED_MATTERS)) {
    pruned[id] = wm;
  }
  return { ...state, matters: pruned };
}

/**
 * Strip directives and inline UI card fences so prose length & knowledge density
 * reflect actual informational content rather than A2UI/card JSON boilerplate.
 */
export function cleanProseForWikiSignal(raw: string | undefined): string {
  if (!raw) return "";
  return stripAgentDirectives(raw)
    .replace(UI_CARD_FENCE_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function scoreKnowledgeDensity(cleanText: string): number {
  let score = 0;
  if (/^#{1,4}\s+\S/m.test(cleanText)) score += 1;
  const structuredLines = cleanText
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:\d+[.、)]|[-*•]|\[[ xX]\])\s+\S/.test(line))
    .length;
  if (structuredLines >= 3) score += 1;
  if (KNOWLEDGE_KEYWORDS_RE.test(cleanText)) score += 1;
  if (TECH_FACT_RE.test(cleanText)) score += 1;
  if (/```[a-z0-9_-]*\r?\n[\s\S]{20,}?```/i.test(cleanText)) score += 1;
  return score;
}

/**
 * Layer 1: Pure deterministic 0-token pre-filter deciding whether an incoming task/doc/decision
 * event warrants queuing a Project Wiki curation pass and at what priority.
 */
export function evaluateProjectWikiSignal(signal: ProjectWikiSignalInput): ProjectWikiSignalEvaluation {
  if (!signal.projectId?.trim()) {
    return { eligible: false, priority: "low", reason: "missing_project_id" };
  }
  if (signal.taskTitle && BOOTSTRAP_TITLE_RE.test(signal.taskTitle.trim())) {
    return { eligible: false, priority: "low", reason: "bootstrap_task_handles_wiki_directly" };
  }
  if (signal.agentAlreadyWroteWiki && (signal.kind === "turn_delivered" || signal.kind === "subtask_completed")) {
    return { eligible: false, priority: "low", reason: "agent_already_updated_wiki_in_turn" };
  }

  switch (signal.kind) {
    case "doc_approved":
      return { eligible: true, priority: "high", reason: "document_approved_by_user" };

    case "doc_written": {
      const cleaned = cleanProseForWikiSignal(signal.text);
      const len = Array.from(cleaned).length;
      if (len < 180 && signal.docStatus !== "approved") {
        return { eligible: false, priority: "low", reason: "doc_too_short" };
      }
      const isKeyKind = signal.docKind === "spec" || signal.docKind === "plan" || signal.docKind === "review";
      return {
        eligible: true,
        priority: isKeyKind || len >= 420 || signal.docStatus === "approved" ? "high" : "normal",
        reason: "substantive_document_written",
      };
    }

    case "decision_resolved": {
      if (signal.approvalStatus && signal.approvalStatus !== "approved" && signal.approvalStatus !== "rejected") {
        return { eligible: false, priority: "low", reason: "approval_not_decided" };
      }
      if (signal.approvalActionKind && !KNOWLEDGE_APPROVAL_KINDS.has(signal.approvalActionKind)) {
        return { eligible: false, priority: "low", reason: "mechanical_approval_skipped" };
      }
      const hasSubstance = Boolean(
        signal.approvalTitle?.trim()
        || signal.approvalChoice?.trim()
        || (signal.approvalNote?.trim() && Array.from(signal.approvalNote.trim()).length >= 8),
      );
      if (!hasSubstance) {
        return { eligible: false, priority: "low", reason: "empty_decision" };
      }
      return { eligible: true, priority: "high", reason: "owner_decision_resolved" };
    }

    case "subtask_completed": {
      const cleaned = cleanProseForWikiSignal(signal.text);
      const len = Array.from(cleaned).length;
      if (len < 160 || TRIVIAL_REPLY_RE.test(cleaned)) {
        if (signal.hasDurableArtifacts) {
          return { eligible: true, priority: "normal", reason: "subtask_produced_candidate_artifacts" };
        }
        return { eligible: false, priority: "low", reason: "subtask_output_too_short" };
      }
      const density = scoreKnowledgeDensity(cleaned);
      if (len >= 480 || (len >= 220 && density >= 2)) {
        return { eligible: true, priority: "high", reason: "substantive_subtask_completed" };
      }
      if (density >= 1 || signal.hasDurableArtifacts) {
        return { eligible: true, priority: "normal", reason: "moderate_subtask_completed" };
      }
      return { eligible: false, priority: "low", reason: "low_knowledge_density_subtask" };
    }

    case "turn_delivered": {
      const cleaned = cleanProseForWikiSignal(signal.text);
      const len = Array.from(cleaned).length;
      if (len < 160 || TRIVIAL_REPLY_RE.test(cleaned)) {
        if (signal.hasDurableArtifacts) {
          return { eligible: true, priority: "normal", reason: "turn_produced_candidate_artifacts" };
        }
        return { eligible: false, priority: "low", reason: "turn_reply_too_short" };
      }
      const density = scoreKnowledgeDensity(cleaned);
      if (len >= 550 || (len >= 240 && density >= 3)) {
        return { eligible: true, priority: "high", reason: "high_signal_turn_delivered" };
      }
      if (len >= 340 || (len >= 200 && density >= 2) || signal.hasDurableArtifacts) {
        return { eligible: true, priority: "normal", reason: "normal_signal_turn_delivered" };
      }
      if (density >= 1) {
        return { eligible: true, priority: "low", reason: "low_signal_turn_queued_for_batch" };
      }
      return { eligible: false, priority: "low", reason: "conversational_turn_skipped" };
    }

    case "matter_closed":
      return { eligible: true, priority: "normal", reason: "matter_closed_catchup_sweep" };
  }
}

export function computeWikiCurationDelayMs(params: {
  priority: ProjectWikiSignalPriority;
  hasCloseOrApproval: boolean;
  lastCuratedAt?: number;
  now: number;
  debounceHighMs?: number;
  debounceCloseMs?: number;
  debounceLowMs?: number;
  cooldownMs?: number;
}): number {
  const debounceHigh = params.debounceHighMs ?? DEFAULT_WIKI_DEBOUNCE_HIGH_MS;
  const debounceClose = params.debounceCloseMs ?? DEFAULT_WIKI_DEBOUNCE_CLOSE_MS;
  const debounceLow = params.debounceLowMs ?? DEFAULT_WIKI_DEBOUNCE_LOW_MS;
  const cooldownMs = params.cooldownMs ?? DEFAULT_WIKI_COOLDOWN_MS;

  const baseDebounce = params.hasCloseOrApproval
    ? debounceClose
    : params.priority === "low"
      ? debounceLow
      : debounceHigh;

  const lastAt = params.lastCuratedAt ?? 0;
  const cooldownRemaining = lastAt > 0 ? Math.max(0, lastAt + cooldownMs - params.now) : 0;
  return Math.max(baseDebounce, cooldownRemaining);
}

export interface ParsedWikiH2Section {
  index: number;
  heading: string;
  key: string;
  startLine: number;
  endLine: number; // exclusive (relative to frontmatter-stripped body lines)
  body: string;
  bulletCount: number;
  byteSize: number;
}

export function parseMarkdownH2Sections(raw: string): ParsedWikiH2Section[] {
  const body = stripYamlFrontmatter(raw).replace(/\r\n/g, "\n");
  const lines = body.split("\n");
  const spans = scanH2Spans(lines);
  return spans.map((span, index) => {
    const secLines = lines.slice(span.startLine + 1, span.endLine);
    const secBody = secLines.join("\n").trim();
    let bulletCount = 0;
    let inFence = false;
    for (const line of secLines) {
      const trimmed = line.trim();
      if (/^(`{3,}|~{3,})/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && /^\s*[-*+•]\s+\S/.test(line)) {
        bulletCount += 1;
      }
    }
    return {
      index,
      heading: span.heading.slice(0, 120),
      key: span.key,
      startLine: span.startLine,
      endLine: span.endLine,
      body: secBody,
      bulletCount,
      byteSize: Buffer.byteLength(`## ${span.heading}\n\n${secBody}`, "utf8"),
    };
  });
}

export function tokenizeWikiKeywords(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const tokens = new Set<string>();
  for (const part of clean.split(/\s+/)) {
    if (!part) continue;
    if (/^\p{Script=Han}+$/u.test(part) && part.length >= 2) {
      for (let i = 0; i < part.length - 1; i += 1) {
        tokens.add(part.slice(i, i + 2));
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

const tokenizeKeywords = tokenizeWikiKeywords;

function overlapCount(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const t of a) {
    if (b.has(t)) count += 1;
  }
  return count;
}

function selectCatalogHeadingsForPrompt(
  sections: ReadonlyArray<{ heading: string; score: number }>,
  limit: number,
): string[] {
  if (sections.length <= limit) {
    return sections.map((s) => s.heading);
  }
  // Always include top-scored relevant headings + recent tail headings + initial headings, preserving doc order
  const selectedIdx = new Set<number>();
  const byScore = sections
    .map((s, idx) => ({ idx, score: s.score }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.idx - a.idx);
  const relevantQuota = Math.min(Math.floor(limit * 0.5), byScore.length);
  for (let i = 0; i < relevantQuota; i += 1) {
    selectedIdx.add(byScore[i]!.idx);
  }
  // Fill recent tail headings first (where recent incremental additions live)
  const tailTarget = Math.min(limit, selectedIdx.size + Math.ceil((limit - selectedIdx.size) * 0.65));
  for (let i = sections.length - 1; i >= 0 && selectedIdx.size < tailTarget; i -= 1) {
    selectedIdx.add(i);
  }
  // Fill remaining from head
  for (let i = 0; i < sections.length && selectedIdx.size < limit; i += 1) {
    selectedIdx.add(i);
  }
  return [...selectedIdx].sort((a, b) => a - b).map((idx) => sections[idx]!.heading);
}

export function buildProjectWikiCatalogForCurator(params: {
  orgWorkspaceDir: string;
  project: TaskProject;
  evidenceText: string;
  versionStore?: ProjectWikiVersionStore;
}): {
  agentsExcerpt: string;
  catalog: ProjectWikiCatalogEntry[];
  existingAssets: Array<{ relativePath: string; name: string; size: number }>;
  defaultCreatePrefix: string;
  catalogSignature: string;
} {
  const { path: wikiRootPath, isCustom } = resolveProjectWikiRoot(params.orgWorkspaceDir, params.project);
  const wikiSubdir = join(wikiRootPath, PROJECT_WIKI_SUBDIR);
  const hasWikiSubdir = existsSync(wikiSubdir) && statSync(wikiSubdir).isDirectory();
  const defaultCreatePrefix = !isCustom || hasWikiSubdir ? PROJECT_WIKI_SUBDIR : "";

  let agentsExcerpt = "";
  const agentsPath = join(wikiRootPath, PROJECT_AGENTS_FILENAME);
  if (existsSync(agentsPath)) {
    try {
      agentsExcerpt = boundText(stripYamlFrontmatter(readFileSync(agentsPath, "utf8")).trim(), 1_600);
    } catch {
      agentsExcerpt = "";
    }
  }

  const files = collectWikiFilesFlat(wikiRootPath)
    .filter((f) => f.relativePath !== PROJECT_AGENTS_FILENAME)
    .slice(0, 40);

  const headsByPath = params.versionStore
    ? new Map(params.versionStore.listFileHeads(params.project.id).map((h) => [h.relativePath, h]))
    : null;

  const evidenceTokens = tokenizeKeywords(params.evidenceText);
  const parsedFiles = files.map((file) => {
    let raw = "";
    try {
      raw = readFileSync(file.absolutePath, "utf8");
    } catch {
      raw = "";
    }
    const title = extractMarkdownTitle(raw, basename(file.absolutePath));
    const parsedSections = parseMarkdownH2Sections(raw);
    const body = stripYamlFrontmatter(raw).trim();
    const head = headsByPath?.get(file.relativePath);
    const lockedKeys = new Set(
      (head && !head.deleted && head.trustLevel >= 3 ? head.lockedHeadings : []).map((h) => normalizeHeadingKey(h)),
    );
    const scoredSections = parsedSections.map((sec) => {
      const headingTokens = tokenizeKeywords(sec.heading);
      const bodyTokens = tokenizeKeywords(boundText(sec.body, 2_400));
      const headingHits = overlapCount(evidenceTokens, headingTokens);
      const bodyHits = overlapCount(evidenceTokens, bodyTokens);
      // Weight heading matches strongly so existing sections on the same topic are always recalled
      const score = headingHits * 4 + bodyHits;
      return {
        ...sec,
        score,
        locked: lockedKeys.has(sec.key),
      };
    });
    const fileHeaderTokens = tokenizeKeywords(`${file.relativePath} ${title}`);
    const maxSecScore = scoredSections.reduce((m, s) => Math.max(m, s.score), 0);
    const relevance = overlapCount(evidenceTokens, fileHeaderTokens) * 2 + maxSecScore;
    const canonicalRank = CANONICAL_WIKI_PRIORITY.get(file.relativePath.toLowerCase()) ?? 99;
    return {
      relativePath: file.relativePath,
      title,
      sections: scoredSections,
      allHeadings: parsedSections.map((s) => s.heading),
      updatedAt: file.updatedAt,
      byteSize: Buffer.byteLength(raw, "utf8"),
      body,
      relevance,
      canonicalRank,
    };
  });

  // Section-level relevance recall: pull the best-matching H2 sections across the whole library
  // regardless of where they live in the file (solving top-of-file truncation blindness).
  const candidateSections = parsedFiles.flatMap((file) =>
    file.sections
      .filter((sec) => sec.score > 0 && sec.body.length > 0)
      .map((sec) => ({
        relativePath: file.relativePath,
        canonicalRank: file.canonicalRank,
        updatedAt: file.updatedAt,
        section: sec,
      })),
  );
  candidateSections.sort(
    (a, b) =>
      (b.section.score - a.section.score)
      || (b.section.index - a.section.index)
      || (a.canonicalRank - b.canonicalRank)
      || (b.updatedAt - a.updatedAt),
  );

  const relevantByPath = new Map<string, ProjectWikiCatalogSectionExcerpt[]>();
  let totalExcerptBytes = 0;
  let totalRelevantCount = 0;
  for (const cand of candidateSections) {
    if (totalRelevantCount >= MAX_RELEVANT_SECTIONS_TOTAL) break;
    const list = relevantByPath.get(cand.relativePath) ?? [];
    if (list.length >= MAX_RELEVANT_SECTIONS_PER_FILE) continue;
    const boundedContent = boundText(cand.section.body, MAX_SECTION_EXCERPT_BYTES);
    const cost = Buffer.byteLength(boundedContent, "utf8") + Buffer.byteLength(cand.section.heading, "utf8");
    if (totalRelevantCount > 0 && totalExcerptBytes + cost > MAX_TOTAL_EXCERPT_BYTES) continue;
    list.push({
      heading: cand.section.heading,
      content: boundedContent,
      bulletCount: cand.section.bulletCount,
      ...(cand.section.locked ? { locked: true } : {}),
    });
    relevantByPath.set(cand.relativePath, list);
    totalExcerptBytes += cost;
    totalRelevantCount += 1;
  }

  // Fallback for H2-less docs or when no section matched keywords: give bounded excerpts for top files
  const excerptTargets = new Set(
    [...parsedFiles]
      .sort((a, b) => (
        (b.relevance - a.relevance)
        || (a.canonicalRank - b.canonicalRank)
        || (b.updatedAt - a.updatedAt)
      ))
      .slice(0, MAX_CATALOG_EXCERPT_FILES)
      .map((f) => f.relativePath),
  );

  const catalog: ProjectWikiCatalogEntry[] = parsedFiles.map((f) => {
    const head = headsByPath?.get(f.relativePath);
    const isProtected = Boolean(head && !head.deleted && head.trustLevel >= 3);
    const recalled = relevantByPath.get(f.relativePath);
    const fallbackRecentSections: ProjectWikiCatalogSectionExcerpt[] | undefined =
      !recalled && excerptTargets.has(f.relativePath) && f.sections.length > 0 && totalExcerptBytes < MAX_TOTAL_EXCERPT_BYTES
        ? f.sections.slice(-2).map((sec) => {
            const content = boundText(sec.body, Math.min(MAX_SECTION_EXCERPT_BYTES, 1_400));
            totalExcerptBytes += Buffer.byteLength(content, "utf8");
            return {
              heading: sec.heading,
              content,
              bulletCount: sec.bulletCount,
              ...(sec.locked ? { locked: true } : {}),
            };
          })
        : undefined;
    const relevantSections = recalled ?? fallbackRecentSections;
    const needsFlatExcerpt = (!relevantSections || relevantSections.length === 0)
      && excerptTargets.has(f.relativePath)
      && Boolean(f.body);
    return {
      relativePath: f.relativePath,
      title: f.title,
      headings: selectCatalogHeadingsForPrompt(f.sections, MAX_CATALOG_HEADINGS),
      totalHeadings: f.allHeadings.length,
      byteSize: f.byteSize,
      updatedAt: f.updatedAt,
      ...(needsFlatExcerpt ? { excerpt: boundText(f.body, MAX_CATALOG_EXCERPT_CHARS) } : {}),
      ...(relevantSections && relevantSections.length > 0 ? { relevantSections } : {}),
      ...(isProtected
        ? {
            protectedLevel: 3 as const,
            ...(head && head.lockedHeadings.length > 0 ? { lockedHeadings: head.lockedHeadings.slice(0, 20) } : {}),
          }
        : {}),
    };
  });

  const existingAssets = collectProjectWikiAssetsFlat(wikiRootPath)
    .slice(0, 40)
    .map((a) => ({ relativePath: a.relativePath, name: a.name, size: a.size }));

  const catalogSignature = [
    ...parsedFiles.map((f) => `${f.relativePath}|${f.title}|${f.byteSize}|${f.allHeadings.join(",")}`),
    ...existingAssets.map((a) => `asset:${a.relativePath}|${a.size}`),
  ].join("\n");

  return { agentsExcerpt, catalog, existingAssets, defaultCreatePrefix, catalogSignature };
}

export function computeProjectWikiEvidenceHash(
  evidence: readonly ProjectWikiEvidenceItem[],
  catalogSignature: string,
  candidateArtifacts: readonly ProjectWikiCandidateArtifact[] = [],
): string {
  const hash = createHash("sha256");
  hash.update(catalogSignature);
  hash.update("\n---\n");
  for (const item of evidence) {
    hash.update(`${item.kind}|${item.matterId}|${item.docId ?? ""}|${item.docRevision ?? ""}|${item.taskId ?? ""}|${item.headline}\n`);
    hash.update(item.body);
    hash.update("\n===\n");
  }
  for (const art of candidateArtifacts) {
    hash.update(`artifact|${art.id}|${art.name}|${art.size}|${art.matterId}\n`);
  }
  return hash.digest("hex");
}

export const PROJECT_WIKI_CURATOR_SYSTEM_PROMPT = [
  "你是 Keyline 软件内置的「项目资料库自动维护器」（后台静默系统服务，不面向用户对话）。",
  "你的职责：从项目内任务的最新增量进展（文档、拍板决策、子步骤成果、轮次交付）中，提炼**真正具备跨任务长期复用价值**的项目知识，以极简、无重复、始终保持“当前终态”的方式维护项目 Wiki（`wiki/*.md`）。",
  "",
  "严格遵守以下准则：",
  "1. 【宁缺毋滥——没有长期价值必须跳过】",
  "   - 如果增量内容只是普通闲聊、临时排障过程日志、一次性构建/测试流水账、状态播报，或内容已完整存在于现有 `AGENTS.md` / Wiki 中，**必须**输出 `{\"skip\": true, \"reason\": \"...\", \"operations\": []}`。",
  "   - 绝不把“某个任务做了什么流水账”当成资料库文章；只沉淀后续新任务真正用得上的**持久事实**：",
  "     · 架构与模块边界、关键路径与数据流（推荐 `wiki/architecture.md`）",
  "     · 已拍板的关键技术/产品决策及取舍原因（推荐 `wiki/decisions.md`）",
  "     · 产品需求边界、业务规则、术语与核心流程（推荐 `wiki/product.md`）",
  "     · 环境搭建、构建发布、排查手册与踩坑约定（推荐 `wiki/runbook.md`）",
  "     · 仅当出现独立且厚重的专项主题（如完整接口契约、某核心子系统规范）时，才新建 `wiki/<topic-slug>.md`。",
  "2. 【收敛整理优先——严禁重复叠小节与只加不理】",
  "   - **必须先检查已有文档的全部 `##` 小节目录与召回的相关小节原文**。",
  "   - **严禁为同一主题换个说法再开新 `##` 小节**！如果已有同主题小节，且新进展更新、细化或推翻了旧结论，**优先用 `upsert_section` 原地重写为精炼的最新终态**（移除已被替代的旧草案、旧术语、“待确认/仍待合入”等过期中间状态），同时保留仍有效的路径、约束与来源链接。",
  "   - 如果发现文档中已经存在 **2 个及以上高度重叠/近似的同主题小节**，必须使用 `merge_sections` 将它们合并收敛为 1 个清晰的规范小节，消除重复和口径冲突。",
  "   - `append_bullets` 仅适用于条目较少（< 10 条）的清单型小节补充 1~3 条完全独立的新要点；若小节已经很长（>= 10 条）或新要点与旧要点存在更新/替代关系，必须改用 `upsert_section` 重写收敛，不要无脑往末尾追加。",
  "   - 若文档或某些 `##` 小节标注了「已保护（L3）」，优先用 `append_bullets` 在末尾追加新要点或新建独立 `##` 小节（系统会静默放行）；仅当原有结论确实过时/矛盾需要改写时，才用 `upsert_section`/`merge_sections` 覆写（系统会自动转为待审提案交用户确认）。",
  "   - **严禁**写入或修改 `AGENTS.md`（路径必须在 `wiki/` 下，且以 `.md` 结尾）。",
  "   - **严禁**写入任何密码、API Key、Token、私钥或敏感凭据。",
  "3. 【结构化操作（每次最多 3 个操作）】",
  "   - `upsert_section`：按 `sectionHeading` 原地更新/重写已有 `##` 小节（或确实为全新独立主题时新增 `##` 小节）。正文保持简洁终态，必要时在末尾用 `来源：[任务名](keyline://task/<matterId>)` 标注溯源。",
  "   - `merge_sections`：将同一文档内多个重复/演进中的旧 `##` 小节（`sourceHeadings`）合并为 1 个规范小节（`targetHeading`），用整合去重后的终态 `content` 替代它们并删除多余旧小节。",
  "   - `append_bullets`：仅在简短清单小节下追加 1~3 条完全独立的新要点（每条一句话，不含前导 `- `）。",
  "   - `archive_artifact`：仅当候选任务产物中存在**跨任务长期复用的正式项目资产**（如公开签名证书 `.cer`/`.certSigningRequest`、正式规范/合同/架构 PDF、品牌 Logo/视觉规范、可复用模板或配置基线），且尚未收入项目资料库时，将其直接归档到 `files/<主题>/<文件名>`（或与对应文档同目录的 `wiki/...`），并可在同批操作中用 `[[files/...|文件名]]` 登记索引。**严禁**归档一次性过程截图、临时导出表、调试日志或任何私钥/凭据文件。",
  "4. 【输出格式】",
  "   - 严格只输出 1 个合法 JSON 对象，不要输出任何额外解释或 Markdown 代码块。",
  "   - Schema：",
  '     {"skip":false,"reason":"一句话说明沉淀或合并整理了什么","operations":[{"op":"upsert_section","relativePath":"wiki/decisions.md","pageTitle":"关键决策记录","sectionHeading":"OAuth 回调约定","content":"- **决策**：...\\n- **原因**：...\\n- **来源**：[任务名](keyline://task/task_id)"},{"op":"merge_sections","relativePath":"wiki/overview.md","targetHeading":"托管 npm 选源策略","sourceHeadings":["托管 npm 安装与源配置","托管 npm 源策略"],"content":"- **策略**：..."},{"op":"append_bullets","relativePath":"wiki/runbook.md","pageTitle":"开发与排查手册","sectionHeading":"常见问题与踩坑","bullets":["..."]},{"op":"archive_artifact","artifactId":"<候选产物ID>","relativePath":"files/releases/example.cer"}]}',
].join("\n");

export function buildProjectWikiCuratorUserPrompt(ctx: ProjectWikiCuratorContext): string {
  const sections: string[] = [];

  sections.push(
    [
      "【项目信息】",
      `项目名称：${ctx.project.name}`,
      ...(ctx.project.defaultCwd?.trim() ? [`默认工作目录：${ctx.project.defaultCwd.trim()}`] : []),
      `推荐文档目录前缀：${ctx.defaultCreatePrefix ? `${ctx.defaultCreatePrefix}/` : "（根目录）"}`,
      `当前日期：${ctx.dateStamp}`,
      ...(ctx.agentsExcerpt ? [`已有 AGENTS.md 摘录（勿重复抄写，且严禁修改 AGENTS.md）：\n${ctx.agentsExcerpt}`] : []),
    ].join("\n"),
  );

  if (ctx.catalog.length > 0) {
    const catalogLines = ["【当前项目资料库已有文档与完整小节目录】"];
    for (const entry of ctx.catalog) {
      const shownHeadings = entry.headings.slice(0, MAX_PROMPT_HEADINGS);
      const totalH = entry.totalHeadings ?? entry.headings.length;
      const sizeStr = typeof entry.byteSize === "number" && entry.byteSize > 0
        ? ` (${(entry.byteSize / 1024).toFixed(1)}KB, ${totalH}节)`
        : "";
      const headingStr = shownHeadings.length > 0
        ? ` | 小节：${shownHeadings.join(" / ")}${totalH > shownHeadings.length ? ` …(共${totalH}节)` : ""}`
        : "";
      const protectionStr = entry.protectedLevel === 3
        ? (entry.lockedHeadings && entry.lockedHeadings.length > 0
            ? ` | [已保护小节（仅可末尾 append_bullets 追加，勿改写原文）：${entry.lockedHeadings.slice(0, 12).join(" / ")}]`
            : " | [人工保护文档（仅可末尾追加或新建 ## 小节，勿改写原文）]")
        : "";
      catalogLines.push(`- \`${entry.relativePath}\` — 《${entry.title}》${sizeStr}${headingStr}${protectionStr}`);
    }

    const recalledBlocks: string[] = [];
    for (const entry of ctx.catalog) {
      if (entry.relevantSections && entry.relevantSections.length > 0) {
        for (const sec of entry.relevantSections) {
          const lockTag = sec.locked ? " [L3 已保护]" : "";
          const bloatHint = sec.bulletCount >= 10 ? ` [已有 ${sec.bulletCount} 条要点，优先 upsert_section 合并精简]` : "";
          recalledBlocks.push(
            `--- ${entry.relativePath} :: ## ${sec.heading}${lockTag}${bloatHint} ---\n${sec.content}`,
          );
        }
      } else if (entry.excerpt) {
        recalledBlocks.push(`--- ${entry.relativePath}（《${entry.title}》） ---\n${entry.excerpt}`);
      }
    }
    if (recalledBlocks.length > 0) {
      catalogLines.push(
        "",
        "【按相关性召回的已有小节原文（请优先原地更新重写或用 merge_sections 合并同类旧小节，严禁另起同主题重复标题）】",
        ...recalledBlocks,
      );
    }
    sections.push(catalogLines.join("\n"));
  } else {
    sections.push(
      `【当前项目资料库已有文档】\n（当前尚无 Wiki 文档；如有高复用长期知识，优先按主题建在 \`${ctx.defaultCreatePrefix ? `${ctx.defaultCreatePrefix}/` : ""}architecture.md\`、\`decisions.md\`、\`product.md\` 或 \`runbook.md\`）`,
    );
  }

  if (ctx.existingAssets && ctx.existingAssets.length > 0) {
    const assetLines = ["【当前项目资料库已有附件/文件（勿重复归档同名文件）】"];
    for (const a of ctx.existingAssets.slice(0, 30)) {
      assetLines.push(`- \`${a.relativePath}\` (${a.size} B)`);
    }
    sections.push(assetLines.join("\n"));
  }

  const evidenceLines = ["【本次待评估的新增任务进展（增量）】"];
  for (const item of ctx.evidence.slice(0, MAX_EVIDENCE_ITEMS)) {
    const kindLabel =
      item.kind === "doc" ? "任务文档"
      : item.kind === "decision" ? "老板拍板决策"
      : item.kind === "subtask" ? "子步骤成果"
      : "任务轮次交付";
    evidenceLines.push(
      `--- [${kindLabel}] 任务「${boundText(item.matterTitle, 72)}」(matterId: ${item.matterId}) · ${item.headline} ---\n${item.body}`,
    );
  }
  sections.push(evidenceLines.join("\n\n"));

  if (ctx.candidateArtifacts && ctx.candidateArtifacts.length > 0) {
    const artLines = ["【本次任务新增候选产物（仅在属于跨任务长期复用项目资产时使用 archive_artifact 归档，临时稿/截图/日志必须跳过）】"];
    for (const art of ctx.candidateArtifacts.slice(0, MAX_CANDIDATE_ARTIFACTS)) {
      artLines.push(`- artifactId="${art.id}" name="${art.name}" mime="${art.mimeType}" size=${art.size}B 任务「${boundText(art.matterTitle, 48)}」`);
    }
    sections.push(artLines.join("\n"));
  }

  sections.push("请评估以上增量信息与候选产物是否包含值得沉淀到项目资料库的长期知识或持久文件，并严格按 Schema 输出唯一 JSON 对象。");
  return sections.join("\n\n");
}

function extractBalancedJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function normalizeCuratorTargetPath(rawPath: string, defaultCreatePrefix: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  let normalized: string;
  try {
    normalized = normalizeWikiRelativePath(trimmed);
  } catch {
    return null;
  }
  if (normalized.toLowerCase() === PROJECT_AGENTS_FILENAME.toLowerCase()) {
    return null;
  }
  if (normalized.split("/").some((seg) => seg.toLowerCase() === PROJECT_AGENTS_FILENAME.toLowerCase())) {
    return null;
  }
  const ext = extname(normalized).toLowerCase();
  if (!ext) {
    normalized = `${normalized}.md`;
  } else if (ext !== ".md" && ext !== ".markdown") {
    return null;
  }
  if (defaultCreatePrefix && !normalized.startsWith(`${defaultCreatePrefix}/`)) {
    normalized = posix.join(defaultCreatePrefix, normalized);
  }
  try {
    return normalizeWikiRelativePath(normalized);
  } catch {
    return null;
  }
}

export function parseProjectWikiCurationOutput(
  rawText: string,
  defaultCreatePrefix = PROJECT_WIKI_SUBDIR,
): ParsedProjectWikiCurationPlan | null {
  if (!rawText || !rawText.trim()) return null;
  const trimmed = rawText.trim();
  const candidates: string[] = [];

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  candidates.push(trimmed);
  const balanced = extractBalancedJsonObject(trimmed);
  if (balanced) candidates.push(balanced);

  let parsed: Record<string, unknown> | null = null;
  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
        break;
      }
    } catch {
      // Try next candidate
    }
  }
  if (!parsed) return null;

  const reason = typeof parsed.reason === "string" && parsed.reason.trim()
    ? boundText(parsed.reason.trim(), 200)
    : undefined;

  if (parsed.skip === true) {
    return { skip: true, ...(reason ? { reason } : {}), operations: [] };
  }

  const rawOps = Array.isArray(parsed.operations) ? parsed.operations : [];
  const operations: ProjectWikiCuratorOperation[] = [];

  for (const item of rawOps) {
    if (operations.length >= MAX_OPERATIONS_PER_PASS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const op = typeof rec.op === "string" ? rec.op.trim() : "";
    const rawPath = typeof rec.relativePath === "string" ? rec.relativePath : "";

    if (op === "archive_artifact") {
      const artifactId = typeof rec.artifactId === "string" ? rec.artifactId.trim() : "";
      const assetPath = normalizeCuratorAssetTargetPath(rawPath);
      if (!artifactId || !assetPath) continue;
      operations.push({
        op: "archive_artifact",
        artifactId,
        relativePath: assetPath,
      });
      continue;
    }

    const relativePath = normalizeCuratorTargetPath(rawPath, defaultCreatePrefix);
    if (!relativePath) continue;

    const pageTitle = typeof rec.pageTitle === "string" && rec.pageTitle.trim()
      ? boundText(rec.pageTitle.replace(/[\r\n#]+/g, " ").trim(), 100)
      : undefined;

    if (op === "upsert_section") {
      const sectionHeading = typeof rec.sectionHeading === "string"
        ? boundText(rec.sectionHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 100)
        : "";
      const content = typeof rec.content === "string"
        ? boundText(rec.content.trim(), MAX_SECTION_CHARS)
        : "";
      if (!sectionHeading || !content) continue;
      if (CREDENTIAL_IN_MEMORY.test(`${sectionHeading}\n${content}`)) continue;
      operations.push({
        op: "upsert_section",
        relativePath,
        ...(pageTitle ? { pageTitle } : {}),
        sectionHeading,
        content,
      });
    } else if (op === "merge_sections") {
      const targetHeading = typeof rec.targetHeading === "string"
        ? boundText(rec.targetHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 100)
        : "";
      const rawSources = Array.isArray(rec.sourceHeadings) ? rec.sourceHeadings : [];
      const sourceHeadings: string[] = [];
      const seenSourceKeys = new Set<string>();
      for (const s of rawSources) {
        if (sourceHeadings.length >= MAX_SOURCE_HEADINGS_PER_MERGE) break;
        if (typeof s !== "string") continue;
        const clean = boundText(s.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 100);
        const k = normalizeHeadingKey(clean);
        if (!clean || !k || seenSourceKeys.has(k)) continue;
        seenSourceKeys.add(k);
        sourceHeadings.push(clean);
      }
      const content = typeof rec.content === "string"
        ? boundText(rec.content.trim(), MAX_MERGED_SECTION_BYTES)
        : "";
      if (!targetHeading || sourceHeadings.length === 0 || !content) continue;
      if (CREDENTIAL_IN_MEMORY.test(`${targetHeading}\n${sourceHeadings.join("\n")}\n${content}`)) continue;
      operations.push({
        op: "merge_sections",
        relativePath,
        ...(pageTitle ? { pageTitle } : {}),
        targetHeading,
        sourceHeadings,
        content,
      });
    } else if (op === "append_bullets") {
      const sectionHeading = typeof rec.sectionHeading === "string" && rec.sectionHeading.trim()
        ? boundText(rec.sectionHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 100)
        : undefined;
      const rawBullets = Array.isArray(rec.bullets) ? rec.bullets : [];
      const bullets: string[] = [];
      for (const b of rawBullets) {
        if (bullets.length >= MAX_BULLETS_PER_OP) break;
        if (typeof b !== "string") continue;
        const cleaned = boundText(b.replace(/^\s*[-*•]\s+/, "").replace(/\r?\n+/g, " ").trim(), MAX_BULLET_CHARS);
        if (!cleaned || CREDENTIAL_IN_MEMORY.test(cleaned)) continue;
        bullets.push(cleaned);
      }
      if (bullets.length === 0) continue;
      operations.push({
        op: "append_bullets",
        relativePath,
        ...(pageTitle ? { pageTitle } : {}),
        ...(sectionHeading ? { sectionHeading } : {}),
        bullets,
      });
    }
  }

  return {
    skip: operations.length === 0,
    ...(reason ? { reason } : {}),
    operations,
  };
}

export function normalizeWikiHeadingKey(heading: string): string {
  return heading
    .replace(/^#+\s*/, "")
    .replace(/[`*_~「」『』【】[\]()（）:：\-—·.,，。!?！？\s]+/g, "")
    .toLowerCase();
}

const normalizeHeadingKey = normalizeWikiHeadingKey;

function normalizeBulletKey(line: string): string {
  return line
    .replace(/^\s*[-*+•]\s+/, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function jaccardTokens(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) {
    if (b.has(t)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function updateFrontmatterDate(raw: string, dateStamp: string): string {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) return raw;
  const match = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!match) return raw;
  const fmBody = match[2]!;
  const updatedFm = /^updated:\s*.+$/m.test(fmBody)
    ? fmBody.replace(/^updated:\s*.+$/m, `updated: ${dateStamp}`)
    : `${fmBody}\nupdated: ${dateStamp}`;
  return `${match[1]}${updatedFm}${match[3]}${raw.slice(match[0].length)}`;
}

function splitFrontmatter(raw: string): { frontmatter: string; body: string } {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { frontmatter: "", body: raw };
  }
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (!match) return { frontmatter: "", body: raw };
  return {
    frontmatter: match[0],
    body: raw.slice(match[0].length),
  };
}

interface H2Span {
  heading: string;
  key: string;
  startLine: number;
  endLine: number; // exclusive
}

function scanH2Spans(lines: string[]): H2Span[] {
  const spans: H2Span[] = [];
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
      if (spans.length > 0) {
        spans[spans.length - 1]!.endLine = i;
      }
      const heading = match[1].trim();
      spans.push({
        heading,
        key: normalizeHeadingKey(heading),
        startLine: i,
        endLine: lines.length,
      });
    }
  }
  return spans;
}

function buildFreshWikiPage(params: {
  pageTitle: string;
  dateStamp: string;
  bodyBlock: string;
}): string {
  const safeTitle = params.pageTitle.replace(/[\r\n"]+/g, " ").trim() || "项目资料";
  return [
    "---",
    `title: "${safeTitle}"`,
    `updated: ${params.dateStamp}`,
    "autoCurated: true",
    "---",
    "",
    `# ${safeTitle}`,
    "",
    params.bodyBlock.trim(),
    "",
  ].join("\n");
}

/**
 * Safely merges 1+ existing H2 sections (specified by `sourceHeadings` and/or `targetHeading`)
 * into a single unified H2 section at the earliest matched position, removing redundant copies
 * while preserving YAML frontmatter and all unrelated sections verbatim.
 */
export function mergeMarkdownSections(
  existingRaw: string | null,
  params: {
    pageTitle: string;
    targetHeading: string;
    sourceHeadings: readonly string[];
    content: string;
    dateStamp: string;
  },
): { content: string; changed: boolean; mergedCount: number } {
  const cleanTarget = params.targetHeading.replace(/^#+\s*/, "").trim();
  const targetKey = normalizeHeadingKey(cleanTarget);
  if (!cleanTarget || !targetKey) {
    return { content: existingRaw ?? "", changed: false, mergedCount: 0 };
  }

  const rawBodyLines = params.content.replace(/\r\n/g, "\n").trim().split("\n");
  if (rawBodyLines.length > 0) {
    const firstH2 = rawBodyLines[0]!.trim().match(/^##\s+(.+?)\s*#*\s*$/);
    if (firstH2?.[1] && normalizeHeadingKey(firstH2[1]) === targetKey) {
      rawBodyLines.shift();
    }
  }
  const cleanBody = rawBodyLines.join("\n").trim();
  if (!cleanBody) {
    return { content: existingRaw ?? "", changed: false, mergedCount: 0 };
  }

  const sectionBlock = `## ${cleanTarget}\n\n${cleanBody}`;
  if (!existingRaw || !existingRaw.trim()) {
    return {
      content: buildFreshWikiPage({
        pageTitle: params.pageTitle,
        dateStamp: params.dateStamp,
        bodyBlock: sectionBlock,
      }),
      changed: true,
      mergedCount: 0,
    };
  }

  const removeKeys = new Set<string>([targetKey]);
  for (const s of params.sourceHeadings) {
    const k = normalizeHeadingKey(s);
    if (k) removeKeys.add(k);
  }

  const normalizedExisting = existingRaw.replace(/\r\n/g, "\n");
  const { frontmatter, body } = splitFrontmatter(normalizedExisting);
  const lines = body.split("\n");
  const spans = scanH2Spans(lines);
  const matchedSpans = spans.filter((s) => removeKeys.has(s.key));

  if (matchedSpans.length === 0) {
    const trimmedBody = body.trimEnd();
    const nextBody = trimmedBody
      ? `${trimmedBody}\n\n${sectionBlock}\n`
      : `# ${params.pageTitle}\n\n${sectionBlock}\n`;
    const nextFrontmatter = frontmatter ? updateFrontmatterDate(frontmatter, params.dateStamp) : "";
    const combined = `${nextFrontmatter}${nextBody}`;
    return {
      content: combined,
      changed: combined !== normalizedExisting,
      mergedCount: 0,
    };
  }

  const firstMatched = matchedSpans[0]!;
  const matchedSet = new Set(matchedSpans);
  const outLines: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (!matchedSet.has(span)) continue;
    if (span.startLine > cursor) {
      outLines.push(...lines.slice(cursor, span.startLine));
    }
    if (span === firstMatched) {
      outLines.push(`## ${cleanTarget}`, "", ...cleanBody.split("\n"), "");
    }
    cursor = span.endLine;
  }
  if (cursor < lines.length) {
    outLines.push(...lines.slice(cursor));
  }

  const nextBody = outLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  const nextFrontmatter = frontmatter ? updateFrontmatterDate(frontmatter, params.dateStamp) : "";
  const combined = `${nextFrontmatter}${nextBody}`;
  return {
    content: combined,
    changed: combined !== normalizedExisting,
    mergedCount: matchedSpans.length,
  };
}

/**
 * Safely removes specified H2 sections from a Markdown document while preserving
 * frontmatter and all other sections verbatim.
 */
export function removeMarkdownSections(
  existingRaw: string,
  params: {
    sectionHeadings: readonly string[];
    dateStamp: string;
  },
): { content: string; changed: boolean; removedCount: number } {
  const removeKeys = new Set<string>();
  for (const h of params.sectionHeadings) {
    const k = normalizeHeadingKey(h);
    if (k) removeKeys.add(k);
  }
  if (removeKeys.size === 0 || !existingRaw.trim()) {
    return { content: existingRaw, changed: false, removedCount: 0 };
  }
  const normalizedExisting = existingRaw.replace(/\r\n/g, "\n");
  const { frontmatter, body } = splitFrontmatter(normalizedExisting);
  const lines = body.split("\n");
  const spans = scanH2Spans(lines);
  const matched = spans.filter((s) => removeKeys.has(s.key));
  if (matched.length === 0) {
    return { content: existingRaw, changed: false, removedCount: 0 };
  }
  const matchedSet = new Set(matched);
  const outLines: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (!matchedSet.has(span)) continue;
    if (span.startLine > cursor) {
      outLines.push(...lines.slice(cursor, span.startLine));
    }
    cursor = span.endLine;
  }
  if (cursor < lines.length) {
    outLines.push(...lines.slice(cursor));
  }
  const nextBody = outLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  const nextFrontmatter = frontmatter ? updateFrontmatterDate(frontmatter, params.dateStamp) : "";
  const combined = `${nextFrontmatter}${nextBody}`;
  return {
    content: combined,
    changed: combined !== normalizedExisting,
    removedCount: matched.length,
  };
}

/**
 * Safely upserts an H2 section in a Markdown document without touching YAML frontmatter
 * or any unrelated sections (preserving all user-authored sections).
 */
export function upsertMarkdownSection(
  existingRaw: string | null,
  params: {
    pageTitle: string;
    sectionHeading: string;
    content: string;
    dateStamp: string;
  },
): { content: string; changed: boolean } {
  const cleanHeading = params.sectionHeading.replace(/^#+\s*/, "").trim();
  const targetKey = normalizeHeadingKey(cleanHeading);
  const rawBodyLines = params.content.replace(/\r\n/g, "\n").trim().split("\n");
  if (rawBodyLines.length > 0) {
    const firstH2 = rawBodyLines[0]!.trim().match(/^##\s+(.+?)\s*#*\s*$/);
    if (firstH2?.[1] && normalizeHeadingKey(firstH2[1]) === targetKey) {
      rawBodyLines.shift();
    }
  }
  const cleanBody = rawBodyLines.join("\n").trim();
  if (!cleanBody) {
    return { content: existingRaw ?? "", changed: false };
  }
  const sectionBlock = `## ${cleanHeading}\n\n${cleanBody}`;

  if (!existingRaw || !existingRaw.trim()) {
    return {
      content: buildFreshWikiPage({
        pageTitle: params.pageTitle,
        dateStamp: params.dateStamp,
        bodyBlock: sectionBlock,
      }),
      changed: true,
    };
  }

  const normalizedExisting = existingRaw.replace(/\r\n/g, "\n");
  const { frontmatter, body } = splitFrontmatter(normalizedExisting);
  const lines = body.split("\n");
  const spans = scanH2Spans(lines);
  const matched = spans.find((s) => s.key === targetKey);

  let nextBody: string;
  if (matched) {
    const existingSectionBody = lines
      .slice(matched.startLine + 1, matched.endLine)
      .join("\n")
      .trim();
    if (existingSectionBody === cleanBody) {
      return { content: existingRaw, changed: false };
    }
    const before = lines.slice(0, matched.startLine);
    const after = lines.slice(matched.endLine);
    const replacementLines = [`## ${matched.heading}`, "", ...cleanBody.split("\n"), ""];
    nextBody = [...before, ...replacementLines, ...after].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  } else {
    const trimmedBody = body.trimEnd();
    nextBody = trimmedBody
      ? `${trimmedBody}\n\n${sectionBlock}\n`
      : `# ${params.pageTitle}\n\n${sectionBlock}\n`;
  }

  const nextFrontmatter = frontmatter ? updateFrontmatterDate(frontmatter, params.dateStamp) : "";
  const combined = `${nextFrontmatter}${nextBody}`;
  return {
    content: combined,
    changed: combined !== normalizedExisting,
  };
}

/**
 * Safely appends deduplicated Markdown bullet points under a target H2 section (or end of file),
 * skipping entries already present verbatim or near-identically.
 */
export function appendUniqueMarkdownBullets(
  existingRaw: string | null,
  params: {
    pageTitle: string;
    sectionHeading?: string;
    bullets: readonly string[];
    dateStamp: string;
  },
): { content: string; changed: boolean; addedCount: number } {
  const cleanBullets = params.bullets
    .map((b) => b.replace(/^\s*[-*+•]\s+/, "").replace(/\r?\n+/g, " ").trim())
    .filter(Boolean);
  if (cleanBullets.length === 0) {
    return { content: existingRaw ?? "", changed: false, addedCount: 0 };
  }

  const heading = params.sectionHeading?.replace(/^#+\s*/, "").trim();

  if (!existingRaw || !existingRaw.trim()) {
    const uniqueInit: string[] = [];
    const seenKeys = new Set<string>();
    for (const b of cleanBullets) {
      const k = normalizeBulletKey(b);
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      uniqueInit.push(`- ${b}`);
    }
    const bodyBlock = heading ? `## ${heading}\n\n${uniqueInit.join("\n")}` : uniqueInit.join("\n");
    return {
      content: buildFreshWikiPage({
        pageTitle: params.pageTitle,
        dateStamp: params.dateStamp,
        bodyBlock,
      }),
      changed: true,
      addedCount: uniqueInit.length,
    };
  }

  const normalizedExisting = existingRaw.replace(/\r\n/g, "\n");
  const { frontmatter, body } = splitFrontmatter(normalizedExisting);
  const lines = body.split("\n");
  const spans = scanH2Spans(lines);
  const matched = heading ? spans.find((s) => s.key === normalizeHeadingKey(heading)) : undefined;

  const existingScopeLines = matched
    ? lines.slice(matched.startLine + 1, matched.endLine)
    : lines;
  const existingKeys = new Set<string>();
  const existingTokenSets: Set<string>[] = [];
  for (const line of existingScopeLines) {
    if (/^\s*[-*+•]\s+\S/.test(line)) {
      const k = normalizeBulletKey(line);
      if (k) {
        existingKeys.add(k);
        existingTokenSets.push(tokenizeKeywords(k));
      }
    }
  }

  const toAdd: string[] = [];
  for (const b of cleanBullets) {
    const k = normalizeBulletKey(b);
    if (!k || existingKeys.has(k)) continue;
    const bTokens = tokenizeKeywords(k);
    const isNearDuplicate = bTokens.size >= 3 && existingTokenSets.some((et) => {
      if (jaccardTokens(bTokens, et) >= 0.72) return true;
      const minSize = Math.min(bTokens.size, et.size);
      if (minSize >= 4) {
        let inter = 0;
        for (const t of bTokens) {
          if (et.has(t)) inter += 1;
        }
        if (inter / minSize >= 0.85) return true;
      }
      return false;
    });
    if (isNearDuplicate) continue;
    existingKeys.add(k);
    existingTokenSets.push(bTokens);
    toAdd.push(`- ${b}`);
  }

  if (toAdd.length === 0) {
    return { content: existingRaw, changed: false, addedCount: 0 };
  }

  let nextBody: string;
  if (matched) {
    // Insert cleanly right after the last non-empty line inside the matched section
    let insertAt = matched.endLine;
    while (insertAt > matched.startLine + 1 && !lines[insertAt - 1]!.trim()) {
      insertAt -= 1;
    }
    const before = lines.slice(0, insertAt);
    const after = lines.slice(insertAt);
    const needsBlankAfterHeading = insertAt === matched.startLine + 1;
    const inserted = needsBlankAfterHeading ? ["", ...toAdd] : toAdd;
    nextBody = [...before, ...inserted, ...after].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  } else if (heading) {
    const trimmedBody = body.trimEnd();
    const block = `## ${heading}\n\n${toAdd.join("\n")}`;
    nextBody = trimmedBody ? `${trimmedBody}\n\n${block}\n` : `# ${params.pageTitle}\n\n${block}\n`;
  } else {
    const trimmedBody = body.trimEnd();
    nextBody = trimmedBody ? `${trimmedBody}\n${toAdd.join("\n")}\n` : `# ${params.pageTitle}\n\n${toAdd.join("\n")}\n`;
  }

  const nextFrontmatter = frontmatter ? updateFrontmatterDate(frontmatter, params.dateStamp) : "";
  const combined = `${nextFrontmatter}${nextBody}`;
  return {
    content: combined,
    changed: combined !== normalizedExisting,
    addedCount: toAdd.length,
  };
}

function defaultPageTitleForPath(relativePath: string, projectName: string): string {
  const base = basename(relativePath, extname(relativePath)).toLowerCase();
  if (base === "architecture") return `${projectName} · 架构与技术栈`;
  if (base === "decisions") return `${projectName} · 关键决策记录`;
  if (base === "product") return `${projectName} · 产品与业务规则`;
  if (base === "runbook") return `${projectName} · 开发与排查手册`;
  if (base === "overview") return `${projectName} · 项目总览`;
  return basename(relativePath, extname(relativePath)).replace(/[-_]+/g, " ");
}

export function applyProjectWikiCuratorOperations(params: {
  orgWorkspaceDir: string;
  project: TaskProject;
  operations: readonly ProjectWikiCuratorOperation[];
  dateStamp?: string;
  allowedArtifactIds?: ReadonlySet<string>;
  resolveArtifactSource?: (artifactId: string) => { path: string; name: string; mimeType?: string; size?: number } | null;
  versionStore?: ProjectWikiVersionStore;
  provenance?: Partial<WikiMutationProvenance>;
  stageProposal?: (proposal: ProjectWikiStagedProposal) => void;
}): ProjectWikiApplyResult {
  if (params.operations.length === 0) {
    return { changed: false, writtenPaths: [], createdPaths: [], skippedOperations: 0 };
  }
  const dateStamp = params.dateStamp ?? new Date().toISOString().slice(0, 10);
  const { wikiRootPath, agentsPath, isCustom, createdAgents } = ensureProjectWikiScaffold(params.orgWorkspaceDir, params.project);
  if (createdAgents && params.versionStore) {
    params.versionStore.recordInitialScaffold(params.orgWorkspaceDir, params.project);
  }
  const wikiSubdir = join(wikiRootPath, PROJECT_WIKI_SUBDIR);
  const hasWikiSubdir = existsSync(wikiSubdir) && statSync(wikiSubdir).isDirectory();
  const defaultCreatePrefix = !isCustom || hasWikiSubdir ? PROJECT_WIKI_SUBDIR : "";

  const writtenSet = new Set<string>();
  const createdSet = new Set<string>();
  const stagedSet = new Set<string>();
  const createdLinks: Array<{ relativePath: string; title: string }> = [];
  const plannedMutations: WikiPlannedMutation[] = [];
  const pendingContentByPath = new Map<string, string>();
  let skippedOperations = 0;

  for (const op of params.operations.slice(0, MAX_OPERATIONS_PER_PASS)) {
    if (op.op === "archive_artifact") {
      if (!params.resolveArtifactSource) {
        skippedOperations += 1;
        continue;
      }
      if (params.allowedArtifactIds && !params.allowedArtifactIds.has(op.artifactId)) {
        skippedOperations += 1;
        continue;
      }
      const resolvedArt = params.resolveArtifactSource(op.artifactId);
      if (!resolvedArt || !existsSync(resolvedArt.path)) {
        skippedOperations += 1;
        continue;
      }
      const stat = statSync(resolvedArt.path);
      if (
        !isCuratorArchivableArtifact({
          name: resolvedArt.name,
          mimeType: resolvedArt.mimeType,
          size: resolvedArt.size ?? stat.size,
        })
        || fileContainsPrivateKeyMaterial(resolvedArt.path)
      ) {
        skippedOperations += 1;
        continue;
      }
      const assetRelPath = normalizeCuratorAssetTargetPath(op.relativePath, resolvedArt.name);
      if (!assetRelPath) {
        skippedOperations += 1;
        continue;
      }
      const targetAbs = join(wikiRootPath, ...assetRelPath.split("/"));
      const existed = existsSync(targetAbs);
      if (existed) {
        skippedOperations += 1;
        continue;
      }
      if (params.versionStore) {
        plannedMutations.push({
          op: "save_asset",
          sourceAbsolutePath: resolvedArt.path,
          relativePath: assetRelPath,
          fallbackFileName: resolvedArt.name,
          overwrite: false,
        });
        writtenSet.add(assetRelPath);
        createdSet.add(assetRelPath);
      } else {
        try {
          const saved = saveProjectWikiFileFromSource(params.orgWorkspaceDir, params.project, {
            sourceAbsolutePath: resolvedArt.path,
            relativePath: assetRelPath,
            fallbackFileName: resolvedArt.name,
            overwrite: false,
          });
          writtenSet.add(saved.relativePath);
          createdSet.add(saved.relativePath);
        } catch {
          skippedOperations += 1;
        }
      }
      continue;
    }

    const normalizedPath = normalizeCuratorTargetPath(op.relativePath, defaultCreatePrefix);
    if (!normalizedPath) {
      skippedOperations += 1;
      continue;
    }
    const targetAbs = join(wikiRootPath, ...normalizedPath.split("/"));
    const existed = existsSync(targetAbs) || pendingContentByPath.has(normalizedPath);
    let existingRaw: string | null = pendingContentByPath.get(normalizedPath) ?? null;
    if (existingRaw === null && existsSync(targetAbs)) {
      try {
        existingRaw = readFileSync(targetAbs, "utf8");
      } catch {
        skippedOperations += 1;
        continue;
      }
    }

    const pageTitle = op.pageTitle?.trim() || defaultPageTitleForPath(normalizedPath, params.project.name);
    let patched: { content: string; changed: boolean };
    if (op.op === "upsert_section") {
      patched = upsertMarkdownSection(existingRaw, {
        pageTitle,
        sectionHeading: op.sectionHeading,
        content: op.content,
        dateStamp,
      });
    } else if (op.op === "merge_sections") {
      patched = mergeMarkdownSections(existingRaw, {
        pageTitle,
        targetHeading: op.targetHeading,
        sourceHeadings: op.sourceHeadings,
        content: op.content,
        dateStamp,
      });
    } else {
      patched = appendUniqueMarkdownBullets(existingRaw, {
        pageTitle,
        sectionHeading: op.sectionHeading,
        bullets: op.bullets,
        dateStamp,
      });
    }

    if (!patched.changed) {
      skippedOperations += 1;
      continue;
    }

    if (params.versionStore) {
      pendingContentByPath.set(normalizedPath, patched.content);
      writtenSet.add(normalizedPath);
      if (!existed) {
        createdSet.add(normalizedPath);
        createdLinks.push({
          relativePath: normalizedPath,
          title: extractMarkdownTitle(patched.content, basename(normalizedPath)) || pageTitle,
        });
      }
    } else {
      const saved = writeProjectWikiFile(params.orgWorkspaceDir, params.project, normalizedPath, patched.content);
      writtenSet.add(saved.relativePath);
      if (!existed) {
        createdSet.add(saved.relativePath);
        appendWikiLinkToAgentsFile(agentsPath, saved.relativePath, saved.title || pageTitle);
      }
    }
  }

  let revision: WikiRevisionRecord | undefined;
  if (params.versionStore) {
    const effectiveTrustLevel = params.provenance?.trustLevel ?? 1;
    for (const [relPath, content] of pendingContentByPath.entries()) {
      const candidate: WikiPlannedMutation = { op: "write_text", relativePath: relPath, content };
      const trustConflicts = params.versionStore.detectTrustProtectionConflicts({
        orgWorkspaceDir: params.orgWorkspaceDir,
        project: params.project,
        mutations: [candidate],
        trustLevel: effectiveTrustLevel,
      });
      if (trustConflicts.length > 0 && params.stageProposal) {
        const conflict = trustConflicts[0]!;
        params.stageProposal({
          projectId: params.project.id,
          relativePath: relPath,
          content,
          reason: params.provenance?.reason?.trim() || conflict.reason,
          baseSeq: conflict.currentSeq,
          unifiedDiff: conflict.unifiedDiff,
          conflictedHeadings: conflict.conflictedHeadings,
          ...(params.provenance?.matterId ? { matterId: params.provenance.matterId } : {}),
        });
        writtenSet.delete(relPath);
        createdSet.delete(relPath);
        stagedSet.add(relPath);
        continue;
      }
      plannedMutations.push(candidate);
    }
    if (createdLinks.length > 0 && existsSync(agentsPath)) {
      try {
        let nextAgents = readFileSync(agentsPath, "utf8");
        let agentsChanged = false;
        for (const link of createdLinks) {
          if (stagedSet.has(link.relativePath) || nextAgents.includes(link.relativePath)) continue;
          const bullet = `- [[${link.relativePath}|${link.title}]]`;
          const headingMatch = nextAgents.match(/(^##\s+Wiki\s*目录[^\n]*\n)/m);
          if (headingMatch && headingMatch.index !== undefined) {
            const insertAt = headingMatch.index + headingMatch[0].length;
            nextAgents = `${nextAgents.slice(0, insertAt)}${bullet}\n${nextAgents.slice(insertAt)}`;
          } else {
            const suffix = `${nextAgents.endsWith("\n") ? "" : "\n"}\n## Wiki 目录\n${bullet}\n`;
            nextAgents = `${nextAgents}${suffix}`;
          }
          agentsChanged = true;
        }
        if (agentsChanged) {
          plannedMutations.push({ op: "write_text", relativePath: PROJECT_AGENTS_FILENAME, content: nextAgents });
        }
      } catch {
        // Non-fatal index update
      }
    }
    if (plannedMutations.length > 0) {
      const committed = params.versionStore.applyChangeset({
        orgWorkspaceDir: params.orgWorkspaceDir,
        project: params.project,
        mutations: plannedMutations,
        provenance: {
          actorType: "curator",
          actorId: "system:project_wiki_curator",
          trustLevel: effectiveTrustLevel,
          ...params.provenance,
        },
      });
      revision = committed.revision;
    }
  }

  return {
    changed: writtenSet.size > 0,
    writtenPaths: [...writtenSet],
    createdPaths: [...createdSet],
    ...(stagedSet.size > 0 ? { stagedPaths: [...stagedSet] } : {}),
    skippedOperations,
    ...(revision ? { revision } : {}),
  };
}

export async function curateProjectWikiWithCompleter(
  completer: ProjectWikiCuratorCompleter,
  params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    evidence: readonly ProjectWikiEvidenceItem[];
    candidateArtifacts?: readonly ProjectWikiCandidateArtifact[];
    resolveArtifactSource?: (artifactId: string) => { path: string; name: string; mimeType?: string; size?: number } | null;
    previousEvidenceHash?: string;
    dateStamp?: string;
    signal?: AbortSignal;
    versionStore?: ProjectWikiVersionStore;
    provenance?: Partial<WikiMutationProvenance>;
    stageProposal?: (proposal: ProjectWikiStagedProposal) => void;
  },
): Promise<ProjectWikiCurationRunResult> {
  const candidateArtifacts = (params.candidateArtifacts ?? []).filter((a) => isCuratorArchivableArtifact(a));
  if (params.evidence.length === 0 && candidateArtifacts.length === 0) {
    return {
      ok: true,
      skipped: true,
      reason: "no_unseen_evidence",
      writtenPaths: [],
      createdPaths: [],
      evidenceHash: params.previousEvidenceHash ?? "",
    };
  }

  const evidenceText = [
    ...params.evidence.map((e) => `${e.matterTitle} ${e.headline} ${e.body}`),
    ...candidateArtifacts.map((a) => `${a.matterTitle} ${a.name}`),
  ].join("\n");
  const { agentsExcerpt, catalog, existingAssets, defaultCreatePrefix, catalogSignature } = buildProjectWikiCatalogForCurator({
    orgWorkspaceDir: params.orgWorkspaceDir,
    project: params.project,
    evidenceText,
    versionStore: params.versionStore,
  });

  const existingAssetNames = new Set(existingAssets.map((a) => a.name.toLowerCase()));
  const filteredCandidateArtifacts = candidateArtifacts.filter((a) => !existingAssetNames.has(a.name.toLowerCase()));

  const evidenceHash = computeProjectWikiEvidenceHash(params.evidence, catalogSignature, filteredCandidateArtifacts);
  if (params.previousEvidenceHash && evidenceHash === params.previousEvidenceHash) {
    return {
      ok: true,
      skipped: true,
      reason: "evidence_fingerprint_unchanged",
      writtenPaths: [],
      createdPaths: [],
      evidenceHash,
    };
  }

  const dateStamp = params.dateStamp ?? new Date().toISOString().slice(0, 10);
  const userPrompt = buildProjectWikiCuratorUserPrompt({
    project: params.project,
    agentsExcerpt,
    catalog,
    existingAssets,
    evidence: [...params.evidence],
    candidateArtifacts: filteredCandidateArtifacts,
    defaultCreatePrefix,
    dateStamp,
  });

  const rawOutput = await completer(PROJECT_WIKI_CURATOR_SYSTEM_PROMPT, userPrompt, params.signal);
  if (!rawOutput || !rawOutput.trim()) {
    return {
      ok: false,
      skipped: true,
      reason: "empty_model_output",
      writtenPaths: [],
      createdPaths: [],
      evidenceHash,
    };
  }

  const plan = parseProjectWikiCurationOutput(rawOutput, defaultCreatePrefix);
  if (!plan) {
    return {
      ok: false,
      skipped: true,
      reason: "invalid_model_json",
      writtenPaths: [],
      createdPaths: [],
      evidenceHash,
    };
  }

  if (plan.skip || plan.operations.length === 0) {
    return {
      ok: true,
      skipped: true,
      reason: plan.reason ?? "model_skipped_no_durable_knowledge",
      writtenPaths: [],
      createdPaths: [],
      evidenceHash,
    };
  }

  const primaryMatterId = params.provenance?.matterId
    ?? params.evidence[params.evidence.length - 1]?.matterId
    ?? filteredCandidateArtifacts[0]?.matterId;
  const isPureOwnerDecision = params.evidence.length > 0 && params.evidence.every((e) => e.kind === "decision");

  const applied = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: params.orgWorkspaceDir,
    project: params.project,
    operations: plan.operations,
    dateStamp,
    allowedArtifactIds: new Set(filteredCandidateArtifacts.map((a) => a.id)),
    resolveArtifactSource: params.resolveArtifactSource,
    versionStore: params.versionStore,
    provenance: {
      actorType: "curator",
      actorId: "system:project_wiki_curator",
      trustLevel: isPureOwnerDecision ? 2 : 1,
      ...(primaryMatterId ? { matterId: primaryMatterId } : {}),
      ...(plan.reason ? { reason: plan.reason } : {}),
      ...params.provenance,
    },
    stageProposal: params.stageProposal,
  });

  return {
    ok: true,
    skipped: !applied.changed && !(applied.stagedPaths && applied.stagedPaths.length > 0),
    reason: plan.reason,
    writtenPaths: applied.writtenPaths,
    createdPaths: applied.createdPaths,
    ...(applied.stagedPaths && applied.stagedPaths.length > 0 ? { stagedPaths: applied.stagedPaths } : {}),
    evidenceHash,
    ...(applied.revision ? { revision: applied.revision } : {}),
  };
}
