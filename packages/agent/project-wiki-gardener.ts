import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  mergeMarkdownSections,
  normalizeWikiHeadingKey,
  parseMarkdownH2Sections,
  removeMarkdownSections,
  upsertMarkdownSection,
  type ParsedWikiH2Section,
  type ProjectWikiCuratorCompleter,
  type ProjectWikiCuratorState,
  type ProjectWikiStagedProposal,
} from "./project-wiki-curator.ts";
import {
  findSimilarHeadingGroups,
  type ProjectWikiVersionStore,
  type WikiPlannedMutation,
} from "./project-wiki-versions.ts";
import {
  classifyProjectWikiFileKind,
  collectWikiFilesFlat,
  ensureProjectWikiScaffold,
  extractMarkdownTitle,
  normalizeWikiRelativePath,
  parseFrontmatterField,
  PROJECT_AGENTS_FILENAME,
  resolveProjectWikiRoot,
  writeProjectWikiFile,
} from "./project-wiki.ts";
import {
  boundText,
  type TaskProject,
  type WikiHealthAuditReport,
  type WikiMutationProvenance,
  type WikiRevisionRecord,
} from "./protocol.ts";

export const DEFAULT_WIKI_GARDEN_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_WIKI_GARDEN_URGENT_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes when heavily accumulated
export const DEFAULT_WIKI_GARDEN_DEBOUNCE_MS = 60_000; // 60s idle debounce after curator activity
export const DEFAULT_WIKI_GARDEN_MIN_REVISIONS = 15;
export const DEFAULT_WIKI_GARDEN_URGENT_REVISIONS = 30;

const MAX_GARDENING_OPS_PER_DOC = 14;
const MAX_SOURCE_HEADINGS_PER_MERGE = 10;
const MAX_GARDENING_SECTION_OUTPUT_BYTES = 5_200;
const MAX_GARDENING_PROMPT_SECTION_BYTES = 26_000;
const MAX_GARDENING_SECTION_PREVIEW_BYTES = 3_600;
const MIN_CONDENSE_CONTENT_CHARS = 24;
const SUPERSEDED_TITLE_RE = /(?:已替代|已废弃|已作废|已过期|superseded|deprecated|obsolete)/i;

export type ProjectWikiGardeningOperation =
  | {
      op: "merge_sections";
      targetHeading: string;
      sourceHeadings: string[];
      content: string;
    }
  | {
      op: "condense_section";
      sectionHeading: string;
      newHeading?: string;
      content: string;
    }
  | {
      op: "remove_section";
      sectionHeading: string;
      supersededByHeading?: string;
      reason?: string;
    };

export interface ParsedWikiGardeningPlan {
  skip: boolean;
  summary?: string;
  operations: ProjectWikiGardeningOperation[];
}

export interface ProjectWikiGardeningTarget {
  relativePath: string;
  absolutePath: string;
  title: string;
  byteSize: number;
  sectionCount: number;
  similarGroupCount: number;
  oversizedSectionCount: number;
  score: number;
}

export interface ProjectWikiGardeningApplyStats {
  changed: boolean;
  content: string;
  mergedSections: number;
  condensedSections: number;
  removedSections: number;
  skippedOperations: number;
  guardRejectedReason?: string;
}

export interface ProjectWikiGardeningRunResult {
  ok: boolean;
  changed: boolean;
  skipped: boolean;
  reason: string;
  writtenPaths: string[];
  stagedPaths: string[];
  mergedSections: number;
  condensedSections: number;
  removedSections: number;
  bytesBefore: number;
  bytesAfter: number;
  revision?: WikiRevisionRecord;
}

export function shouldAutoGardenProjectWiki(params: {
  audit: WikiHealthAuditReport;
  state: ProjectWikiCuratorState;
  now?: number;
  cooldownMs?: number;
  urgentCooldownMs?: number;
  minRevisions?: number;
}): { shouldGarden: boolean; reason: string } {
  const now = params.now ?? Date.now();
  const cooldownMs = params.cooldownMs ?? DEFAULT_WIKI_GARDEN_COOLDOWN_MS;
  const urgentCooldownMs = params.urgentCooldownMs ?? DEFAULT_WIKI_GARDEN_URGENT_COOLDOWN_MS;
  const minRevisions = params.minRevisions ?? DEFAULT_WIKI_GARDEN_MIN_REVISIONS;
  const { audit, state } = params;

  const revs = audit.revisionsSinceLastGardening;
  const similarCount = audit.similarHeadingGroups?.length ?? 0;
  const bloatedCount = audit.bloatedDocs?.length ?? 0;
  const dupCrossCount = audit.duplicateHeadings.length;

  const lastAttempt = Math.max(state.lastGardenedAt ?? 0, state.lastGardenAttemptAt ?? 0);
  const elapsed = lastAttempt > 0 ? Math.max(0, now - lastAttempt) : Number.POSITIVE_INFINITY;
  const isUrgent = revs >= DEFAULT_WIKI_GARDEN_URGENT_REVISIONS || similarCount >= 4;
  const requiredCooldown = isUrgent ? urgentCooldownMs : cooldownMs;
  if (elapsed < requiredCooldown) {
    return { shouldGarden: false, reason: "gardening_cooldown_active" };
  }

  if (similarCount >= 2 && revs >= 3) {
    return { shouldGarden: true, reason: `detected_${similarCount}_similar_heading_groups` };
  }
  if (revs >= minRevisions) {
    return { shouldGarden: true, reason: `revisions_since_gardening_${revs}` };
  }
  if (bloatedCount >= 1 && revs >= 5) {
    return { shouldGarden: true, reason: `bloated_docs_${bloatedCount}` };
  }
  if (dupCrossCount >= 1 && revs >= 3) {
    return { shouldGarden: true, reason: `cross_doc_duplicates_${dupCrossCount}` };
  }

  return { shouldGarden: false, reason: "library_healthy_no_gardening_needed" };
}

export function selectWikiGardeningTargets(params: {
  orgWorkspaceDir: string;
  project: TaskProject;
  relativePath?: string;
  force?: boolean;
  maxDocs?: number;
}): ProjectWikiGardeningTarget[] {
  const { path: wikiRootPath } = resolveProjectWikiRoot(params.orgWorkspaceDir, params.project);
  if (!existsSync(wikiRootPath)) return [];

  const maxDocs = Math.max(1, params.maxDocs ?? (params.force ? 4 : 2));
  const wantedPath = params.relativePath?.trim()
    ? normalizeWikiRelativePath(params.relativePath)
    : undefined;

  const files = collectWikiFilesFlat(wikiRootPath).filter((f) => {
    if (f.relativePath === PROJECT_AGENTS_FILENAME) return false;
    if (classifyProjectWikiFileKind(f.relativePath) !== "markdown") return false;
    if (wantedPath && f.relativePath !== wantedPath) return false;
    return true;
  });

  const targets: ProjectWikiGardeningTarget[] = [];
  for (const file of files) {
    let raw = "";
    try {
      raw = readFileSync(file.absolutePath, "utf8");
    } catch {
      continue;
    }
    if (!wantedPath) {
      const gardenFlag = parseFrontmatterField(raw, "gardening")?.toLowerCase();
      if (gardenFlag === "false" || gardenFlag === "off" || raw.includes("<!-- keyline:no-garden -->")) {
        continue;
      }
    }
    const byteSize = Buffer.byteLength(raw, "utf8");
    const sections = parseMarkdownH2Sections(raw);
    if (sections.length < 2 && byteSize < 6_000 && !wantedPath) continue;

    const similarGroups = findSimilarHeadingGroups(sections.map((s) => s.heading));
    const oversizedSectionCount = sections.filter((s) => s.bulletCount >= 14 || s.byteSize >= 2_400).length;
    const hasSupersededTitle = sections.some((s) => SUPERSEDED_TITLE_RE.test(s.heading));
    const needsWork =
      similarGroups.length > 0
      || oversizedSectionCount > 0
      || hasSupersededTitle
      || byteSize >= 14_000
      || sections.length >= 10
      || Boolean(params.force || wantedPath);

    if (!needsWork) continue;

    const score =
      similarGroups.length * 40
      + oversizedSectionCount * 15
      + (hasSupersededTitle ? 20 : 0)
      + Math.floor(byteSize / 2_000)
      + Math.max(0, sections.length - 6) * 2;

    targets.push({
      relativePath: file.relativePath,
      absolutePath: file.absolutePath,
      title: extractMarkdownTitle(raw, basename(file.absolutePath)),
      byteSize,
      sectionCount: sections.length,
      similarGroupCount: similarGroups.length,
      oversizedSectionCount,
      score,
    });
  }

  targets.sort((a, b) => b.score - a.score || b.byteSize - a.byteSize);
  return targets.slice(0, maxDocs);
}

export const PROJECT_WIKI_GARDENER_SYSTEM_PROMPT = [
  "你是 Keyline 软件内置的「项目资料库周期整理器」（Wiki Gardening 系统服务，不面向用户对话）。",
  "你的职责：对一篇长期累积、出现重复小节或冗长堆叠的项目 Wiki 文档执行**结构化收敛与瘦身整理**，让文档回归清晰、精炼、无重复、口径一致的“当前终态”。",
  "",
  "严格遵守以下铁律：",
  "1. 【零有效信息丢失】",
  "   - 所有**仍然有效**的核心架构边界、文件路径、接口名、参数/端口、CLI 命令、验收红线、硬性约束和关键溯源链接（`[任务名](keyline://task/...)`）必须完整保留。",
  "   - 重点清理：① 同一主题演进过程中散落的多个近似/重复 `##` 小节；② 已被后续决策推翻的旧草案、旧术语、相互矛盾的过期口径；③ 临时中间状态（如“仍待合入”、“待确认”，但后续已有终态）；④ 同一小节内高度重复的 bullet 要点。",
  "2. 【严禁改动 L3 人工保护小节】",
  "   - 标注 `[L3 已保护]` 的小节严禁出现在 `sourceHeadings`、`targetHeading`、`sectionHeading` 中，必须原封不动保留。",
  "3. 【结构化操作（最多 14 个操作）】",
  "   - `merge_sections`：将 2 个及以上同主题/演进中/重复的已有 `##` 小节（`sourceHeadings`）合并为 1 个清晰的规范小节（`targetHeading`），用去重整合后的终态 Markdown `content` 替代它们并删除冗余旧小节。",
  "   - `condense_section`：对单节过于冗长或含重复/过期条目的 `sectionHeading` 原地重写精炼（可选用 `newHeading` 修正为更准确的标题）。",
  "   - `remove_section`：仅当某个小节已 100% 被文档中另一保留小节（`supersededByHeading`）替代，或标题明确标明已废弃/已替代时，才可删除；绝不能凭空删除唯一知识来源。",
  "4. 【若文档本身已经整洁清晰】",
  "   - 如果没有重复小节、没有明显冗余或口径冲突，必须输出 `{\"skip\": true, \"summary\": \"文档已整洁，无需整理\", \"operations\": []}`。",
  "5. 【输出格式】",
  "   - 严格只输出 1 个合法 JSON 对象，不要输出任何额外解释或 Markdown 代码块。",
  "   - Schema：",
  '     {"skip":false,"summary":"一句话概括本次整理合并与精简结果","operations":[{"op":"merge_sections","targetHeading":"托管 npm 选源策略","sourceHeadings":["托管 npm 安装与源配置","托管 npm 源策略","托管 npm 安装与选源"],"content":"- **策略**：...\\n- **来源**：[任务名](keyline://task/...)"},{"op":"condense_section","sectionHeading":"常用验证","content":"- ..."},{"op":"remove_section","sectionHeading":"旧方案（已被替代）","supersededByHeading":"新方案","reason":"已被新方案完全替代"}]}',
].join("\n");

export function buildWikiGardeningUserPrompt(params: {
  project: Pick<TaskProject, "name">;
  relativePath: string;
  title: string;
  rawMarkdown: string;
  lockedHeadings?: readonly string[];
  dateStamp: string;
}): { userPrompt: string; includedSectionCount: number; totalSectionCount: number } {
  const sections = parseMarkdownH2Sections(params.rawMarkdown);
  const lockedKeys = new Set((params.lockedHeadings ?? []).map((h) => normalizeWikiHeadingKey(h)));
  const similarGroups = findSimilarHeadingGroups(sections.map((s) => s.heading));

  const similarHeadingKeySet = new Set<string>();
  for (const grp of similarGroups) {
    for (const h of grp) {
      similarHeadingKeySet.add(normalizeWikiHeadingKey(h));
    }
  }

  // Prioritize which sections get full body included within prompt budget:
  // 1. Unlocked sections belonging to detected similar heading clusters
  // 2. Unlocked sections with superseded titles or high bullet/byte bloat
  // 3. Remaining sections in chronological order
  const ranked = sections.map((sec) => {
    const locked = lockedKeys.has(sec.key);
    const inSimilar = similarHeadingKeySet.has(sec.key);
    const isSuperseded = SUPERSEDED_TITLE_RE.test(sec.heading);
    const isBloated = sec.bulletCount >= 14 || sec.byteSize >= 2_400;
    const priority = locked
      ? -1
      : (inSimilar ? 100 : 0) + (isSuperseded ? 60 : 0) + (isBloated ? 40 : 0);
    return { sec, locked, priority };
  });

  const sortedForBudget = [...ranked].sort(
    (a, b) => (b.priority - a.priority) || (a.sec.index - b.sec.index),
  );

  const selectedIndices = new Set<number>();
  let usedBytes = 0;
  for (const item of sortedForBudget) {
    if (item.locked) continue;
    const bodyPreview = boundText(item.sec.body, MAX_GARDENING_SECTION_PREVIEW_BYTES);
    const cost = Buffer.byteLength(bodyPreview, "utf8") + Buffer.byteLength(item.sec.heading, "utf8") + 32;
    if (selectedIndices.size > 0 && usedBytes + cost > MAX_GARDENING_PROMPT_SECTION_BYTES) {
      continue;
    }
    selectedIndices.add(item.sec.index);
    usedBytes += cost;
  }

  const lines: string[] = [
    "【待整理文档信息】",
    `项目：${params.project.name}`,
    `文档路径：\`${params.relativePath}\`（《${params.title}》）`,
    `当前体积：${(Buffer.byteLength(params.rawMarkdown, "utf8") / 1024).toFixed(1)} KB | 共 ${sections.length} 个 \`##\` 小节 | 日期：${params.dateStamp}`,
    "",
    "【文档完整小节目录】",
  ];

  for (const item of ranked) {
    const lockTag = item.locked ? " [L3 已保护，禁止改动]" : "";
    const simTag = similarHeadingKeySet.has(item.sec.key) ? " [疑似重复]" : "";
    lines.push(
      `${item.sec.index + 1}. ## ${item.sec.heading} (${item.sec.bulletCount}条要点, ${(item.sec.byteSize / 1024).toFixed(1)}KB)${lockTag}${simTag}`,
    );
  }

  if (similarGroups.length > 0) {
    lines.push("", "【自动检测到的疑似重复小节聚类（请优先用 merge_sections 合并）】");
    for (let i = 0; i < similarGroups.length; i += 1) {
      lines.push(`- 聚类 ${i + 1}：${similarGroups[i]!.map((h) => `「${h}」`).join(" / ")}`);
    }
  }

  lines.push("", "【本次纳入整理范围的小节原文】");
  const orderedSelected = sections.filter((s) => selectedIndices.has(s.index));
  for (const sec of orderedSelected) {
    const bodyPreview = boundText(sec.body, MAX_GARDENING_SECTION_PREVIEW_BYTES);
    lines.push(`--- [${sec.index + 1}] ## ${sec.heading} ---\n${bodyPreview}`);
  }

  lines.push(
    "",
    "请仔细对照以上目录与小节原文，合并重复小节、精简冗余要点并清理已过时/被替代的旧表述。严格按 Schema 输出唯一 JSON 对象。",
  );

  return {
    userPrompt: lines.join("\n"),
    includedSectionCount: orderedSelected.length,
    totalSectionCount: sections.length,
  };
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
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  return null;
}

export function parseWikiGardeningPlan(rawText: string): ParsedWikiGardeningPlan | null {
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

  const summary = typeof parsed.summary === "string" && parsed.summary.trim()
    ? boundText(parsed.summary.trim(), 220)
    : (typeof parsed.reason === "string" && parsed.reason.trim() ? boundText(parsed.reason.trim(), 220) : undefined);

  if (parsed.skip === true) {
    return { skip: true, ...(summary ? { summary } : {}), operations: [] };
  }

  const rawOps = Array.isArray(parsed.operations) ? parsed.operations : [];
  const operations: ProjectWikiGardeningOperation[] = [];

  for (const item of rawOps) {
    if (operations.length >= MAX_GARDENING_OPS_PER_DOC) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const op = typeof rec.op === "string" ? rec.op.trim() : "";

    if (op === "merge_sections") {
      const targetHeading = typeof rec.targetHeading === "string"
        ? boundText(rec.targetHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 120)
        : "";
      const rawSources = Array.isArray(rec.sourceHeadings) ? rec.sourceHeadings : [];
      const sourceHeadings: string[] = [];
      const seen = new Set<string>();
      for (const s of rawSources) {
        if (sourceHeadings.length >= MAX_SOURCE_HEADINGS_PER_MERGE) break;
        if (typeof s !== "string") continue;
        const clean = boundText(s.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 120);
        const k = normalizeWikiHeadingKey(clean);
        if (!clean || !k || seen.has(k)) continue;
        seen.add(k);
        sourceHeadings.push(clean);
      }
      const content = typeof rec.content === "string"
        ? boundText(rec.content.trim(), MAX_GARDENING_SECTION_OUTPUT_BYTES)
        : "";
      if (!targetHeading || sourceHeadings.length === 0 || !content) continue;
      if (CREDENTIAL_IN_MEMORY.test(`${targetHeading}\n${sourceHeadings.join("\n")}\n${content}`)) continue;
      operations.push({ op: "merge_sections", targetHeading, sourceHeadings, content });
    } else if (op === "condense_section") {
      const sectionHeading = typeof rec.sectionHeading === "string"
        ? boundText(rec.sectionHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 120)
        : "";
      const newHeading = typeof rec.newHeading === "string" && rec.newHeading.trim()
        ? boundText(rec.newHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 120)
        : undefined;
      const content = typeof rec.content === "string"
        ? boundText(rec.content.trim(), MAX_GARDENING_SECTION_OUTPUT_BYTES)
        : "";
      if (!sectionHeading || Array.from(content).length < MIN_CONDENSE_CONTENT_CHARS) continue;
      if (CREDENTIAL_IN_MEMORY.test(`${sectionHeading}\n${newHeading ?? ""}\n${content}`)) continue;
      operations.push({
        op: "condense_section",
        sectionHeading,
        ...(newHeading ? { newHeading } : {}),
        content,
      });
    } else if (op === "remove_section") {
      const sectionHeading = typeof rec.sectionHeading === "string"
        ? boundText(rec.sectionHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 120)
        : "";
      const supersededByHeading = typeof rec.supersededByHeading === "string" && rec.supersededByHeading.trim()
        ? boundText(rec.supersededByHeading.replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trim(), 120)
        : undefined;
      const reason = typeof rec.reason === "string" && rec.reason.trim()
        ? boundText(rec.reason.trim(), 160)
        : undefined;
      if (!sectionHeading) continue;
      operations.push({
        op: "remove_section",
        sectionHeading,
        ...(supersededByHeading ? { supersededByHeading } : {}),
        ...(reason ? { reason } : {}),
      });
    }
  }

  return {
    skip: operations.length === 0,
    ...(summary ? { summary } : {}),
    operations,
  };
}

export function applyWikiGardeningPlanToMarkdown(
  existingRaw: string,
  plan: ParsedWikiGardeningPlan,
  options: {
    pageTitle: string;
    dateStamp: string;
    lockedHeadings?: readonly string[];
  },
): ProjectWikiGardeningApplyStats {
  if (plan.skip || plan.operations.length === 0 || !existingRaw.trim()) {
    return {
      changed: false,
      content: existingRaw,
      mergedSections: 0,
      condensedSections: 0,
      removedSections: 0,
      skippedOperations: 0,
    };
  }

  const origSections = parseMarkdownH2Sections(existingRaw);
  const origBytes = Buffer.byteLength(existingRaw, "utf8");
  const lockedKeys = new Set((options.lockedHeadings ?? []).map((h) => normalizeWikiHeadingKey(h)));

  let current = existingRaw;
  let mergedSections = 0;
  let condensedSections = 0;
  let removedSections = 0;
  let skippedOperations = 0;

  for (const op of plan.operations) {
    const liveSections = parseMarkdownH2Sections(current);
    const liveKeys = new Set(liveSections.map((s) => s.key));

    if (op.op === "merge_sections") {
      const targetKey = normalizeWikiHeadingKey(op.targetHeading);
      const sourceKeys = op.sourceHeadings.map((h) => normalizeWikiHeadingKey(h)).filter(Boolean);
      const touchedKeys = new Set<string>([targetKey, ...sourceKeys]);
      if ([...touchedKeys].some((k) => lockedKeys.has(k))) {
        skippedOperations += 1;
        continue;
      }
      // Must actually match at least 1 existing section (prevent gardening from inventing new unrelated sections)
      const matchedExisting = [...touchedKeys].filter((k) => liveKeys.has(k));
      if (matchedExisting.length === 0) {
        skippedOperations += 1;
        continue;
      }
      const res = mergeMarkdownSections(current, {
        pageTitle: options.pageTitle,
        targetHeading: op.targetHeading,
        sourceHeadings: op.sourceHeadings,
        content: op.content,
        dateStamp: options.dateStamp,
      });
      if (res.changed) {
        current = res.content;
        mergedSections += Math.max(1, res.mergedCount);
      } else {
        skippedOperations += 1;
      }
    } else if (op.op === "condense_section") {
      const secKey = normalizeWikiHeadingKey(op.sectionHeading);
      const nextKey = op.newHeading ? normalizeWikiHeadingKey(op.newHeading) : secKey;
      if (!secKey || !liveKeys.has(secKey) || lockedKeys.has(secKey) || lockedKeys.has(nextKey)) {
        skippedOperations += 1;
        continue;
      }
      if (op.newHeading && nextKey !== secKey) {
        const res = mergeMarkdownSections(current, {
          pageTitle: options.pageTitle,
          targetHeading: op.newHeading,
          sourceHeadings: [op.sectionHeading],
          content: op.content,
          dateStamp: options.dateStamp,
        });
        if (res.changed) {
          current = res.content;
          condensedSections += 1;
        } else {
          skippedOperations += 1;
        }
      } else {
        const res = upsertMarkdownSection(current, {
          pageTitle: options.pageTitle,
          sectionHeading: op.sectionHeading,
          content: op.content,
          dateStamp: options.dateStamp,
        });
        if (res.changed) {
          current = res.content;
          condensedSections += 1;
        } else {
          skippedOperations += 1;
        }
      }
    } else if (op.op === "remove_section") {
      const secKey = normalizeWikiHeadingKey(op.sectionHeading);
      if (!secKey || !liveKeys.has(secKey) || lockedKeys.has(secKey)) {
        skippedOperations += 1;
        continue;
      }
      // Never delete the last remaining section
      if (liveSections.length <= 1) {
        skippedOperations += 1;
        continue;
      }
      const supKey = op.supersededByHeading ? normalizeWikiHeadingKey(op.supersededByHeading) : "";
      const hasValidSuperseder = Boolean(supKey && supKey !== secKey && liveKeys.has(supKey));
      const explicitlyObsolete = SUPERSEDED_TITLE_RE.test(op.sectionHeading);
      if (!hasValidSuperseder && !explicitlyObsolete) {
        skippedOperations += 1;
        continue;
      }
      const res = removeMarkdownSections(current, {
        sectionHeadings: [op.sectionHeading],
        dateStamp: options.dateStamp,
      });
      if (res.changed) {
        current = res.content;
        removedSections += res.removedCount;
      } else {
        skippedOperations += 1;
      }
    }
  }

  if (current === existingRaw) {
    return {
      changed: false,
      content: existingRaw,
      mergedSections: 0,
      condensedSections: 0,
      removedSections: 0,
      skippedOperations,
    };
  }

  // Anti-wipe safety guard: never allow catastrophic truncation or emptying a structured doc
  const nextSections = parseMarkdownH2Sections(current);
  const nextBytes = Buffer.byteLength(current, "utf8");
  if (origSections.length >= 2 && nextSections.length === 0) {
    return {
      changed: false,
      content: existingRaw,
      mergedSections: 0,
      condensedSections: 0,
      removedSections: 0,
      skippedOperations: plan.operations.length,
      guardRejectedReason: "anti_wipe_zero_sections",
    };
  }
  const minAllowedBytes = origBytes >= 800 ? Math.max(400, Math.floor(origBytes * 0.18)) : 80;
  if (nextBytes < minAllowedBytes) {
    return {
      changed: false,
      content: existingRaw,
      mergedSections: 0,
      condensedSections: 0,
      removedSections: 0,
      skippedOperations: plan.operations.length,
      guardRejectedReason: "anti_wipe_excessive_shrink",
    };
  }

  return {
    changed: true,
    content: current,
    mergedSections,
    condensedSections,
    removedSections,
    skippedOperations,
  };
}

export async function gardenProjectWikiWithCompleter(
  completer: ProjectWikiCuratorCompleter,
  params: {
    orgWorkspaceDir: string;
    project: TaskProject;
    relativePath?: string;
    force?: boolean;
    maxDocs?: number;
    maxRoundsPerDoc?: number;
    dateStamp?: string;
    signal?: AbortSignal;
    versionStore?: ProjectWikiVersionStore;
    provenance?: Partial<WikiMutationProvenance>;
    stageProposal?: (proposal: ProjectWikiStagedProposal) => void;
  },
): Promise<ProjectWikiGardeningRunResult> {
  ensureProjectWikiScaffold(params.orgWorkspaceDir, params.project);
  const targets = selectWikiGardeningTargets({
    orgWorkspaceDir: params.orgWorkspaceDir,
    project: params.project,
    relativePath: params.relativePath,
    force: params.force,
    maxDocs: params.maxDocs,
  });

  if (targets.length === 0) {
    return {
      ok: true,
      changed: false,
      skipped: true,
      reason: "no_gardening_targets",
      writtenPaths: [],
      stagedPaths: [],
      mergedSections: 0,
      condensedSections: 0,
      removedSections: 0,
      bytesBefore: 0,
      bytesAfter: 0,
    };
  }

  const dateStamp = params.dateStamp ?? new Date().toISOString().slice(0, 10);
  const maxRoundsPerDoc = Math.max(1, Math.min(3, params.maxRoundsPerDoc ?? 1));
  const headsByPath = params.versionStore
    ? new Map(params.versionStore.listFileHeads(params.project.id).map((h) => [h.relativePath, h]))
    : null;

  const pendingByPath = new Map<string, string>();
  const summaries: string[] = [];
  let totalMerged = 0;
  let totalCondensed = 0;
  let totalRemoved = 0;
  let totalBytesBefore = 0;
  let totalBytesAfter = 0;
  let attemptedCalls = 0;
  let failedCalls = 0;

  for (const target of targets) {
    if (params.signal?.aborted) break;
    let workingRaw: string;
    try {
      workingRaw = readFileSync(target.absolutePath, "utf8");
    } catch {
      continue;
    }
    const initialRaw = workingRaw;
    const head = headsByPath?.get(target.relativePath);
    const isWholeDocProtected = Boolean(head && !head.deleted && head.trustLevel >= 3 && head.lockedHeadings.length === 0);
    if (isWholeDocProtected) {
      // Respect whole-doc L3 protection silently in gardening
      continue;
    }
    const lockedHeadings = head && !head.deleted && head.trustLevel >= 3 ? head.lockedHeadings : [];

    let docChanged = false;
    for (let round = 0; round < maxRoundsPerDoc; round += 1) {
      if (params.signal?.aborted) break;
      const { userPrompt, includedSectionCount } = buildWikiGardeningUserPrompt({
        project: params.project,
        relativePath: target.relativePath,
        title: target.title,
        rawMarkdown: workingRaw,
        lockedHeadings,
        dateStamp,
      });
      if (includedSectionCount === 0) break;

      attemptedCalls += 1;
      const rawOutput = await completer(PROJECT_WIKI_GARDENER_SYSTEM_PROMPT, userPrompt, params.signal);
      if (!rawOutput || !rawOutput.trim()) {
        failedCalls += 1;
        break;
      }
      const plan = parseWikiGardeningPlan(rawOutput);
      if (!plan) {
        failedCalls += 1;
        break;
      }
      if (plan.skip || plan.operations.length === 0) {
        break;
      }

      const applied = applyWikiGardeningPlanToMarkdown(workingRaw, plan, {
        pageTitle: target.title,
        dateStamp,
        lockedHeadings,
      });
      if (!applied.changed) {
        break;
      }

      workingRaw = applied.content;
      docChanged = true;
      totalMerged += applied.mergedSections;
      totalCondensed += applied.condensedSections;
      totalRemoved += applied.removedSections;
      if (plan.summary) summaries.push(`${basename(target.relativePath)}：${plan.summary}`);

      // Continue to next round only if another pass is needed (still has similar clusters or large size)
      const nextSections = parseMarkdownH2Sections(workingRaw);
      const remainingSimilar = findSimilarHeadingGroups(nextSections.map((s) => s.heading)).length;
      if (remainingSimilar === 0 && Buffer.byteLength(workingRaw, "utf8") < 18_000) {
        break;
      }
    }

    if (docChanged && workingRaw !== initialRaw) {
      pendingByPath.set(target.relativePath, workingRaw);
      totalBytesBefore += Buffer.byteLength(initialRaw, "utf8");
      totalBytesAfter += Buffer.byteLength(workingRaw, "utf8");
    }
  }

  if (pendingByPath.size === 0) {
    const allFailed = attemptedCalls > 0 && failedCalls === attemptedCalls;
    return {
      ok: !allFailed,
      changed: false,
      skipped: true,
      reason: allFailed ? "gardener_model_failed" : "already_clean",
      writtenPaths: [],
      stagedPaths: [],
      mergedSections: 0,
      condensedSections: 0,
      removedSections: 0,
      bytesBefore: 0,
      bytesAfter: 0,
    };
  }

  const reason = boundText(
    summaries.length > 0
      ? `资料整理：${summaries.join("；")}`
      : `资料整理：整理 ${pendingByPath.size} 篇文档，合并 ${totalMerged} 节、精简 ${totalCondensed} 节、移除 ${totalRemoved} 节`,
    300,
  );

  const writtenPaths: string[] = [];
  const stagedPaths: string[] = [];
  let revision: WikiRevisionRecord | undefined;

  if (params.versionStore) {
    const plannedMutations: WikiPlannedMutation[] = [];
    for (const [relPath, content] of pendingByPath.entries()) {
      const candidate: WikiPlannedMutation = { op: "write_text", relativePath: relPath, content };
      const conflicts = params.versionStore.detectTrustProtectionConflicts({
        orgWorkspaceDir: params.orgWorkspaceDir,
        project: params.project,
        mutations: [candidate],
        trustLevel: 1,
      });
      if (conflicts.length > 0 && params.stageProposal) {
        const conflict = conflicts[0]!;
        params.stageProposal({
          projectId: params.project.id,
          relativePath: relPath,
          content,
          reason,
          baseSeq: conflict.currentSeq,
          unifiedDiff: conflict.unifiedDiff,
          conflictedHeadings: conflict.conflictedHeadings,
        });
        stagedPaths.push(relPath);
        continue;
      }
      plannedMutations.push(candidate);
      writtenPaths.push(relPath);
    }

    if (plannedMutations.length > 0) {
      const committed = params.versionStore.applyChangeset({
        orgWorkspaceDir: params.orgWorkspaceDir,
        project: params.project,
        mutations: plannedMutations,
        provenance: {
          actorType: "gardening",
          actorId: "system:project_wiki_gardener",
          trustLevel: 1,
          reason,
          ...params.provenance,
        },
      });
      revision = committed.revision;
    }
  } else {
    for (const [relPath, content] of pendingByPath.entries()) {
      const saved = writeProjectWikiFile(params.orgWorkspaceDir, params.project, relPath, content);
      writtenPaths.push(saved.relativePath);
    }
  }

  return {
    ok: true,
    changed: writtenPaths.length > 0 || stagedPaths.length > 0,
    skipped: writtenPaths.length === 0 && stagedPaths.length === 0,
    reason,
    writtenPaths,
    stagedPaths,
    mergedSections: totalMerged,
    condensedSections: totalCondensed,
    removedSections: totalRemoved,
    bytesBefore: totalBytesBefore,
    bytesAfter: totalBytesAfter,
    ...(revision ? { revision } : {}),
  };
}
