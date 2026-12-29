import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { AgentStore } from "./store.ts";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import { isCurrentDeviceMemoryScope, isDeviceMemoryScope } from "./memory-scope.ts";
import {
  appendWikiLinkToAgentsFile,
  ensureProjectWikiScaffold,
  extractMarkdownTitle,
  PROJECT_AGENTS_FILENAME,
  writeProjectWikiFile,
} from "./project-wiki.ts";
import { boundText, type Memory, type TaskProject, type VibeMicroToolDraft } from "./protocol.ts";
import { findMisplacedProjectMemories, type MemoryMisplacedProjectEntry } from "./memory-write-guard.ts";

export interface MemoryConflictEntry {
  normalizedKey: string;
  entries: { scope: string; key: string; value: string; updatedAt: number; source: string }[];
  reason: string;
}

export interface MemoryDuplicatePair {
  scope: string;
  keyA: string;
  keyB: string;
  valueA: string;
  valueB: string;
  similarity: number;
}

export interface MemoryStaleEntry {
  scope: string;
  key: string;
  value: string;
  kind?: string;
  updatedAt: number;
  ageDays: number;
  reason: string;
}

export interface MemoryHealthAuditReport {
  totalChecked: number;
  conflicts: MemoryConflictEntry[];
  duplicates: MemoryDuplicatePair[];
  staleEntries: MemoryStaleEntry[];
  misplacedProjectEntries: MemoryMisplacedProjectEntry[];
  recommendations: string[];
}

function normalizeMemoryKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[\s_.-]+/g, "");
}

function tokenizeForSimilarity(text: string): Set<string> {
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

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) {
    if (b.has(t)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? Math.round((inter / union) * 100) / 100 : 0;
}

/**
 * Pure deterministic memory health auditor designed for Agent-driven curation (0 ML / 0 embeddings):
 * surfaces cross-scope key conflicts, near-duplicate entries, and expired/stale situational notes
 * so an AI partner can reason over them and consolidate via `memory_consolidate`.
 */
export function auditMemoryHealth(
  memories: readonly Memory[],
  options: {
    now?: number;
    staleDays?: number;
    allowedScopes?: ReadonlySet<string>;
    projects?: readonly Pick<TaskProject, "id" | "name" | "slug" | "defaultCwd" | "wikiDir">[];
  } = {},
): MemoryHealthAuditReport {
  const now = options.now ?? Date.now();
  const staleDays = Math.max(1, options.staleDays ?? 30);
  const filtered = options.allowedScopes
    ? memories.filter((m) => options.allowedScopes!.has(m.scope))
    : [...memories];

  // 1. Cross-scope conflicts (same normalized key with meaningfully different values)
  const byNormKey = new Map<string, Memory[]>();
  for (const item of filtered) {
    const nk = normalizeMemoryKey(item.key);
    if (!nk) continue;
    const list = byNormKey.get(nk) ?? [];
    list.push(item);
    byNormKey.set(nk, list);
  }
  const conflicts: MemoryConflictEntry[] = [];
  for (const [normalizedKey, list] of byNormKey.entries()) {
    if (list.length < 2) continue;
    const distinctValues = new Set(list.map((m) => m.value.trim().toLowerCase()));
    if (distinctValues.size > 1) {
      conflicts.push({
        normalizedKey,
        entries: list
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((m) => ({
            scope: m.scope,
            key: m.key,
            value: m.value,
            updatedAt: m.updatedAt,
            source: m.source,
          })),
        reason: `同一键「${list[0]!.key}」在 ${list.length} 个作用域存在不同取值，建议合并或确认优先级。`,
      });
    }
  }

  // 2. Near-duplicate entries within the same scope (high value token overlap)
  const byScope = new Map<string, Memory[]>();
  for (const item of filtered) {
    const list = byScope.get(item.scope) ?? [];
    list.push(item);
    byScope.set(item.scope, list);
  }
  const duplicates: MemoryDuplicatePair[] = [];
  for (const [scope, list] of byScope.entries()) {
    const tokenized = list.map((m) => ({ item: m, tokens: tokenizeForSimilarity(`${m.key} ${m.value}`) }));
    for (let i = 0; i < tokenized.length && duplicates.length < 25; i += 1) {
      for (let j = i + 1; j < tokenized.length && duplicates.length < 25; j += 1) {
        const sim = jaccardSimilarity(tokenized[i]!.tokens, tokenized[j]!.tokens);
        if (sim >= 0.62) {
          duplicates.push({
            scope,
            keyA: tokenized[i]!.item.key,
            keyB: tokenized[j]!.item.key,
            valueA: tokenized[i]!.item.value,
            valueB: tokenized[j]!.item.value,
            similarity: sim,
          });
        }
      }
    }
  }

  // 3. Stale or expired entries
  const staleEntries: MemoryStaleEntry[] = [];
  const staleMs = staleDays * 86_400_000;
  for (const item of filtered) {
    const ageMs = Math.max(0, now - item.updatedAt);
    const ageDays = Math.floor(ageMs / 86_400_000);
    if (typeof item.validUntil === "number" && item.validUntil > 0 && item.validUntil < now) {
      staleEntries.push({
        scope: item.scope,
        key: item.key,
        value: item.value,
        kind: item.kind,
        updatedAt: item.updatedAt,
        ageDays,
        reason: "已超过声明的有效截止时间（validUntil）。",
      });
    } else if (item.kind === "situation" && ageMs >= staleMs) {
      staleEntries.push({
        scope: item.scope,
        key: item.key,
        value: item.value,
        kind: item.kind,
        updatedAt: item.updatedAt,
        ageDays,
        reason: `临时情境记忆已超过 ${staleDays} 天未更新。`,
      });
    }
  }

  const misplacedProjectEntries = options.projects?.length
    ? findMisplacedProjectMemories(filtered, options.projects)
    : [];

  const recommendations: string[] = [];
  if (conflicts.length > 0) {
    recommendations.push(`发现 ${conflicts.length} 组跨作用域冲突，可调用 memory_consolidate 合并，或向老板发起决策卡确认最终偏好。`);
  }
  if (duplicates.length > 0) {
    recommendations.push(`发现 ${duplicates.length} 对高度相似的冗余记忆，建议合并为单一规范键以减少提示词噪音。`);
  }
  if (staleEntries.length > 0) {
    recommendations.push(`发现 ${staleEntries.length} 条过期/陈旧的临时情境记忆，建议归档清理。`);
  }
  if (misplacedProjectEntries.length > 0) {
    recommendations.push(`发现 ${misplacedProjectEntries.length} 条疑似属于特定项目的记忆误存于跨项目长期记忆中，建议迁入对应项目资料库（project_wiki_write）后清理，避免跨项目串台。`);
  }

  return {
    totalChecked: filtered.length,
    conflicts,
    duplicates,
    staleEntries,
    misplacedProjectEntries,
    recommendations,
  };
}

export type MemoryConsolidationOp =
  | {
      action: "merge";
      targetScope: string;
      targetKey: string;
      mergedValue: string;
      removeEntries: { scope: string; key: string }[];
      reason?: string;
    }
  | {
      action: "supersede";
      scope: string;
      key: string;
      newValue: string;
      reason?: string;
    }
  | {
      action: "archive_stale";
      entries: { scope: string; key: string }[];
      reason?: string;
    };

export function executeMemoryConsolidation(
  store: AgentStore,
  actorSource: string,
  op: MemoryConsolidationOp,
  allowedScopes?: ReadonlySet<string>,
): { ok: true; updated: number; removed: number; summary: string } {
  const localDeviceId = store.workspace.getOrCreateLocalDeviceId();
  const checkScope = (scope: string) => {
    if (isDeviceMemoryScope(scope) && !isCurrentDeviceMemoryScope(scope, localDeviceId)) {
      throw new Error("无权修改其他设备的本机记忆。");
    }
    if (allowedScopes && !allowedScopes.has(scope)) {
      throw new Error(`无权修改记忆作用域：${scope}`);
    }
  };

  if (op.action === "merge") {
    checkScope(op.targetScope);
    const key = op.targetKey.trim();
    const val = op.mergedValue.trim();
    if (!key || !val) throw new Error("合并目标键与内容不能为空。");
    if (CREDENTIAL_IN_MEMORY.test(`${key}\n${val}`)) throw new Error("凭据不能写入长期记忆。");
    store.memoryUpdate(op.targetScope, key, boundText(val, 900), actorSource);
    let removed = 0;
    for (const rem of op.removeEntries ?? []) {
      if (rem.scope === op.targetScope && rem.key.trim() === key) continue;
      checkScope(rem.scope);
      if (store.memoryDelete(rem.scope, rem.key.trim())) removed += 1;
    }
    store.audit.record({
      category: "memory_governance",
      action: "memory_consolidate:merge",
      actorType: actorSource.startsWith("agent:") ? "agent" : "user",
      actorId: actorSource,
      target: `${op.targetScope}:${key}`,
      riskLevel: "low",
      outcome: "allowed",
      detail: { removed, reason: op.reason },
    });
    return { ok: true, updated: 1, removed, summary: `已合并至 ${op.targetScope}/${key}，清理 ${removed} 条冗余记忆。` };
  }

  if (op.action === "supersede") {
    checkScope(op.scope);
    const key = op.key.trim();
    const val = op.newValue.trim();
    if (!key || !val) throw new Error("更新键与内容不能为空。");
    if (CREDENTIAL_IN_MEMORY.test(`${key}\n${val}`)) throw new Error("凭据不能写入长期记忆。");
    store.memoryUpdate(op.scope, key, boundText(val, 900), actorSource);
    store.audit.record({
      category: "memory_governance",
      action: "memory_consolidate:supersede",
      actorType: actorSource.startsWith("agent:") ? "agent" : "user",
      actorId: actorSource,
      target: `${op.scope}:${key}`,
      riskLevel: "low",
      outcome: "allowed",
      detail: { reason: op.reason },
    });
    return { ok: true, updated: 1, removed: 0, summary: `已更新覆盖 ${op.scope}/${key}。` };
  }

  let removed = 0;
  for (const entry of op.entries ?? []) {
    checkScope(entry.scope);
    if (store.memoryDelete(entry.scope, entry.key.trim())) removed += 1;
  }
  store.audit.record({
    category: "memory_governance",
    action: "memory_consolidate:archive_stale",
    actorType: actorSource.startsWith("agent:") ? "agent" : "user",
    actorId: actorSource,
    target: `${removed} entries`,
    riskLevel: "low",
    outcome: "allowed",
    detail: { removed, reason: op.reason },
  });
  return { ok: true, updated: 0, removed, summary: `已归档清理 ${removed} 条陈旧记忆。` };
}

export interface MatterWikiAdrResult {
  rootTaskId: string;
  projectId?: string;
  suggestedPath: string;
  markdown: string;
  writtenPath?: string;
  context: {
    title: string;
    goal: string;
    bossSummary?: string;
    subtasks: { title: string; status: string; summary?: string }[];
    reviews: { round: number; verdict: string; summary: string; issues: string[] }[];
    decisions: { title: string; status: string; choice?: string; note?: string }[];
    artifacts: { name: string; mimeType: string }[];
  };
}

function slugifyAscii(raw: string): string {
  const s = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || createHash("sha1").update(raw).digest("hex").slice(0, 8);
}

/**
 * Packages a Matter's full decision/review/artifact context into a structured ADR / Postmortem Markdown document
 * and optionally writes it directly into the project's Wiki (`wiki/adr/...`).
 */
export function extractMatterWikiAdr(
  store: AgentStore,
  options: {
    rootTaskId: string;
    projectId?: string;
    kind?: "adr" | "postmortem";
    relativePath?: string;
    customMarkdown?: string;
    writeToWiki?: boolean;
    actorAgentId?: string;
    runId?: string;
  },
): MatterWikiAdrResult {
  const detail = store.backgroundDetail(options.rootTaskId, false);
  const task = detail.task;
  const projectId = options.projectId || task.projectId;
  const subtasks = store.listSubtasksForMatter(task.id, true);
  const reviews = store.workspace.listReviews(task.id);
  const approvals = store.workspace.listApprovals({ rootTaskId: task.id, limit: 30 });
  const artifacts = store.listMatterArtifacts(task.id);

  const now = new Date();
  const dateStamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const kind = options.kind === "postmortem" ? "postmortem" : "adr";
  const suggestedPath = options.relativePath?.trim()
    || `wiki/${kind === "postmortem" ? "postmortems" : "adr"}/${kind.toUpperCase()}-${dateStamp}-${slugifyAscii(task.title)}.md`;

  const context = {
    title: task.title,
    goal: boundText(task.text, 2_000),
    bossSummary: task.bossSummary,
    subtasks: subtasks.map((s) => ({
      title: s.title,
      status: s.status,
      summary: s.result?.text ? boundText(s.result.text, 400) : undefined,
    })),
    reviews: reviews.map((r) => ({
      round: r.round,
      verdict: r.verdict,
      summary: r.summary,
      issues: r.issues,
    })),
    decisions: approvals.map((a) => ({
      title: a.title,
      status: a.status,
      choice: a.chosenOptionId,
      note: a.decisionNote,
    })),
    artifacts: artifacts.map((a) => ({ name: a.name, mimeType: a.mimeType })),
  };

  const markdown = options.customMarkdown?.trim() || [
    `# ${kind === "postmortem" ? "复盘记录" : "架构与决策记录 (ADR)"}：${task.title}`,
    "",
    `- **来源事项**: \`${task.id}\``,
    `- **日期**: ${now.toISOString().slice(0, 10)}`,
    `- **状态**: ${task.matterPhase ?? task.status}`,
    "",
    "## 背景与目标",
    context.goal,
    "",
    "## 核心结论与交付摘要",
    context.bossSummary || (task.result?.text ? boundText(task.result.text, 1_500) : "（待补充）"),
    ...(context.decisions.length > 0
      ? [
          "",
          "## 关键拍板与决策",
          ...context.decisions.map(
            (d) => `- **${d.title}**（${d.status}${d.choice ? ` / 选择: ${d.choice}` : ""}）${d.note ? `：${d.note}` : ""}`,
          ),
        ]
      : []),
    ...(context.reviews.length > 0
      ? [
          "",
          "## 质量审校与风险点",
          ...context.reviews.map(
            (r) => `- 第 ${r.round} 轮 **${r.verdict}**：${r.summary}${r.issues.length ? `（问题：${r.issues.join("；")}）` : ""}`,
          ),
        ]
      : []),
    ...(context.subtasks.length > 0
      ? [
          "",
          "## 执行拆解",
          ...context.subtasks.map((s) => `- [${s.status === "completed" ? "x" : " "}] ${s.title}`),
        ]
      : []),
    ...(context.artifacts.length > 0
      ? [
          "",
          "## 关联产物",
          ...context.artifacts.map((a) => `- \`${a.name}\` (${a.mimeType})`),
        ]
      : []),
    "",
  ].join("\n");

  let writtenPath: string | undefined;
  if (options.writeToWiki) {
    if (!projectId) {
      throw new Error("当前事项未关联项目，请指定 projectId 后再写入项目 Wiki。");
    }
    const project = store.workspace.listProjects(true).find((p) => p.id === projectId);
    if (!project) throw new Error(`未找到项目：${projectId}`);
    const orgWorkspaceDir = store.orgWorkspaceRoot(project.orgId);
    const { agentsPath, createdAgents } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
    if (createdAgents) {
      store.wikiVersions.recordInitialScaffold(orgWorkspaceDir, project);
    }
    const mutations: Array<{ op: "write_text"; relativePath: string; content: string }> = [
      { op: "write_text", relativePath: suggestedPath, content: markdown },
    ];
    if (existsSync(agentsPath)) {
      try {
        const rawAgents = readFileSync(agentsPath, "utf8");
        if (!rawAgents.includes(suggestedPath)) {
          const title = extractMarkdownTitle(markdown, suggestedPath);
          const bullet = `- [[${suggestedPath}|${title}]]`;
          const headingMatch = rawAgents.match(/(^##\s+Wiki\s*目录[^\n]*\n)/m);
          const nextAgents = headingMatch && headingMatch.index !== undefined
            ? `${rawAgents.slice(0, headingMatch.index + headingMatch[0].length)}${bullet}\n${rawAgents.slice(headingMatch.index + headingMatch[0].length)}`
            : `${rawAgents}${rawAgents.endsWith("\n") ? "" : "\n"}\n## Wiki 目录\n${bullet}\n`;
          mutations.push({ op: "write_text", relativePath: PROJECT_AGENTS_FILENAME, content: nextAgents });
        }
      } catch {
        // Non-fatal index update
      }
    }
    const committed = store.wikiVersions.applyChangeset({
      orgWorkspaceDir,
      project,
      mutations,
      provenance: {
        actorType: options.actorAgentId ? "agent" : "user",
        ...(options.actorAgentId ? { actorId: options.actorAgentId } : {}),
        trustLevel: options.actorAgentId ? 2 : 3,
        matterId: task.id,
        ...(options.runId ? { runId: options.runId } : {}),
        reason: `沉淀事项「${task.title}」的 ${kind === "postmortem" ? "复盘" : "ADR 决策记录"}`,
      },
    });
    const saved = committed.writtenDocs.find((d) => d.relativePath === suggestedPath)
      ?? writeProjectWikiFile(orgWorkspaceDir, project, suggestedPath, markdown);
    try {
      store.syncProjectWikiFts(project);
    } catch {
      // Non-fatal FTS update
    }
    writtenPath = saved.relativePath;
  }

  return {
    rootTaskId: task.id,
    projectId,
    suggestedPath,
    markdown,
    ...(writtenPath ? { writtenPath } : {}),
    context,
  };
}

export interface MatterDistillTraceStep {
  runId: string;
  taskTitle: string;
  toolName: string;
  status: string;
  inputPreview?: string;
  outputPreview?: string;
}

export interface MatterTraceForDistill {
  rootTaskId: string;
  title: string;
  goal: string;
  bossSummary?: string;
  detectedUrls: string[];
  detectedPaths: string[];
  steps: MatterDistillTraceStep[];
  suggestedMicroToolDraft: VibeMicroToolDraft;
}

/**
 * Extracts concrete execution-trace tool steps, URLs, and file paths from a Matter so an Agent
 * (or the 1-click UI distiller) can compile repeatable multi-step traces into deterministic 0-Token `.ktool` scripts.
 */
export function buildMatterTraceForDistill(store: AgentStore, rootTaskId: string): MatterTraceForDistill {
  const detail = store.backgroundDetail(rootTaskId, true);
  const root = detail.task;
  const subtasks = store.listSubtasksForMatter(root.id, true);
  const allTasks = [root, ...subtasks];

  const steps: MatterDistillTraceStep[] = [];
  const corpusParts: string[] = [root.text, root.bossSummary ?? "", root.result?.text ?? ""];

  for (const t of allTasks) {
    if (!t.runId) continue;
    try {
      const run = store.backgroundDetail(t.id, false).run;
      if (!run) continue;
      for (const tool of run.tools ?? []) {
        const inputStr = tool.input ? boundText(String(tool.input), 400) : undefined;
        const outputStr = tool.output ? boundText(String(tool.output), 400) : undefined;
        if (inputStr) corpusParts.push(inputStr);
        steps.push({
          runId: run.id,
          taskTitle: t.title,
          toolName: tool.name,
          status: tool.status,
          ...(inputStr ? { inputPreview: inputStr } : {}),
          ...(outputStr ? { outputPreview: outputStr } : {}),
        });
      }
    } catch {
      // Run may have been pruned
    }
  }

  const corpus = corpusParts.join("\n");
  const detectedUrls = [...new Set(corpus.match(/https?:\/\/[^\s"'`<>)\]}]+/g) ?? [])].slice(0, 12);
  const detectedPaths = [...new Set(corpus.match(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)[^\s"'`<>)\]}]+/g) ?? [])].slice(0, 12);

  const slugBase = slugifyAscii(root.title).slice(0, 28);
  const slug = slugBase.length >= 3 ? slugBase : `distill-${createHash("sha1").update(root.id).digest("hex").slice(0, 8)}`;
  const stepComments = steps.length > 0
    ? steps.slice(0, 12).map((s, idx) => ` *   ${idx + 1}. ${s.toolName} (${s.status})${s.inputPreview ? ` — ${s.inputPreview.replace(/\*\//g, "").replace(/\s+/g, " ").slice(0, 80)}` : ""}`).join("\n")
    : " *   (本次事项未记录底层工具步骤，请按需补充确定性逻辑)";

  const defaultUrl = detectedUrls[0] ?? "";
  const hasUrls = detectedUrls.length > 0;
  const code = `/**
 * ${root.title.replace(/\*\//g, "")}（从执行轨迹蒸馏的 0-Token 本地工具草稿）
 * 观测到的历史执行步骤：
${stepComments}
 */
export default async function run(input) {
  const url = typeof input?.url === "string" && input.url.trim() ? input.url.trim() : ${JSON.stringify(defaultUrl)};
  const text = typeof input?.text === "string" ? input.text.trim() : "";
  ${hasUrls ? `if (url) {
    const resp = await fetch(url);
    const body = await resp.text();
    const fingerprint = body.replace(/\\s+/g, " ").trim().slice(0, 500);
    return { changed: Boolean(fingerprint), status: resp.status, url, preview: fingerprint };
  }` : ""}
  if (!text) {
    return { changed: false, summary: "暂无有效输入，跳过唤醒大模型（0 Token）。" };
  }
  const lines = text.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
  return {
    changed: lines.length > 0,
    lineCount: lines.length,
    preview: lines.slice(0, 15).join("\\n"),
  };
}
`;

  const suggestedMicroToolDraft: VibeMicroToolDraft = {
    slug,
    title: `${root.title.slice(0, 36)} · 蒸馏工具`,
    description: `基于 ${steps.length} 条执行轨迹步骤蒸馏的确定性 0-Token 脚本`,
    permissions: hasUrls ? ["net:read"] : [],
    inputSchema: {
      type: "object",
      properties: {
        ...(hasUrls ? { url: { type: "string", title: "目标 URL", default: defaultUrl } } : {}),
        text: { type: "string", title: "输入文本" },
      },
    },
    code,
    usedAi: false,
  };

  return {
    rootTaskId: root.id,
    title: root.title,
    goal: boundText(root.text, 2_000),
    bossSummary: root.bossSummary,
    detectedUrls,
    detectedPaths,
    steps: steps.slice(0, 40),
    suggestedMicroToolDraft,
  };
}
