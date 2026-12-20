import { formatBrowserReference, type BrowserReference } from "./browser/references.ts";
import { matchComposerSkill, pluginSkillParts } from "./skill-names.ts";
import { agentNamePinyinKeys } from "./agent-mention.ts";

export type ComposerTriggerChar = "/" | "@" | "$";

export interface ActiveComposerTrigger {
  trigger: ComposerTriggerChar;
  query: string;
  /** Index of the trigger character (`/`, `@`, or `$`) in the full text. */
  start: number;
  /** Caret end index of the trigger token in the full text. */
  end: number;
}

export type SlashCommandId =
  | "new"
  | "plan"
  | "review"
  | "summarize"
  | "task"
  | "schedule"
  | "files"
  | "config";

export type SlashCommandKind = "action" | "mode";

export interface ComposerSlashCommand {
  id: SlashCommandId;
  name: string;
  label: string;
  title: string;
  description: string;
  kind: SlashCommandKind;
  manualOnly?: boolean;
  allowEmptyBody?: boolean;
  placeholderHint?: string;
  aliases: readonly string[];
  keywords: readonly string[];
}

export interface ComposerSkillItem {
  id: string;
  name: string;
  description: string;
  pluginName?: string;
  summary?: string;
  enabled?: boolean;
  bound?: boolean;
}

/** Keep display copy out of the invocation token and serialized prompt. */
export function composerSkillDisplay(skill: Pick<ComposerSkillItem, "id" | "name"> & Partial<ComposerSkillItem>) {
  const plugin = pluginSkillParts(skill.id);
  const source = skill.pluginName || plugin?.slug;
  const name = skill.name && skill.name !== skill.id ? skill.name : plugin?.key ?? skill.id;
  const prefix = plugin && plugin.slug + " · ";
  const detail = skill.summary || (prefix && skill.description?.startsWith(prefix)
    ? skill.description.slice(prefix.length) : skill.description);
  const chip = source && !name.toLowerCase().startsWith(source.toLowerCase()) ? source + " · " + name : name;
  return { source, name, detail, chip };
}

export interface ComposerDocumentItem {
  id: string;
  title: string;
  kind: string;
  summary?: string;
}

export type ComposerContextRefInput = BrowserReference | {
  id: string;
  kind: "file" | "dir" | "doc";
  label: string;
  path?: string;
  docId?: string;
  docKind?: string;
};

export const BUILTIN_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [
  {
    id: "plan",
    name: "plan",
    label: "/plan",
    title: "制定方案",
    description: "先调研并给出实施计划，确认后再执行",
    kind: "mode",
    placeholderHint: "描述想规划的目标，确认方案后再执行…",
    aliases: ["方案", "计划"],
    keywords: ["规划", "拆解", "设计", "步骤"],
  },
  {
    id: "review",
    name: "review",
    label: "/review",
    title: "独立复核",
    description: "对照原始要求和提供的材料检查成果，列出问题与依据",
    kind: "mode",
    manualOnly: true,
    allowEmptyBody: true,
    placeholderHint: "可补充要检查的内容和重点…",
    aliases: ["audit", "复核", "审查", "检查", "复盘"],
    keywords: ["检查", "复核", "核验", "排查", "挑刺", "审查"],
  },
  {
    id: "summarize",
    name: "summarize",
    label: "/summarize",
    title: "总结对话",
    description: "提炼本轮对话的关键结论、决策与待办",
    kind: "mode",
    allowEmptyBody: true,
    placeholderHint: "可选补充聚焦点，直接回车立即总结本轮对话…",
    aliases: ["summary", "tldr", "总结"],
    keywords: ["摘要", "汇总", "整理", "纪要"],
  },
  {
    id: "new",
    name: "new",
    label: "/new",
    title: "开启新会话",
    description: "清空上下文与引擎会话，保留历史记录",
    kind: "action",
    aliases: ["clear", "reset"],
    keywords: ["新对话", "重新开始", "清空", "重置"],
  },
  {
    id: "task",
    name: "task",
    label: "/task",
    title: "派发后台任务",
    description: "将事项交给伙伴在后台异步推进",
    kind: "action",
    aliases: ["todo", "任务"],
    keywords: ["后台", "异步", "新建任务", "派发"],
  },
  {
    id: "schedule",
    name: "schedule",
    label: "/schedule",
    title: "创建定时任务",
    description: "设置按周期自动执行的定时任务",
    kind: "action",
    aliases: ["cron", "定时"],
    keywords: ["周期", "提醒", "自动化", "计划任务"],
  },
  {
    id: "files",
    name: "files",
    label: "/files",
    title: "工作区文件",
    description: "打开右侧工作区文件与文档栏",
    kind: "action",
    aliases: ["workspace", "文件", "工作区"],
    keywords: ["目录", "文档", "侧边栏"],
  },
  {
    id: "config",
    name: "config",
    label: "/config",
    title: "伙伴配置",
    description: "调整当前伙伴的引擎、形象、技能与连接",
    kind: "action",
    aliases: ["settings", "partner", "配置", "设置"],
    keywords: ["模型", "提示词", "形象", "技能"],
  },
];

// Keep the full registry for typed commands, saved drafts, and message history.
export const SUGGESTED_SLASH_COMMANDS: readonly ComposerSlashCommand[] = BUILTIN_SLASH_COMMANDS.filter((cmd) => !cmd.manualOnly);

const SLASH_LINE_TRIGGER_RE = /(?:^|\n)[ \t]*\/([^\s/]*)$/u;
const AT_TRIGGER_RE = /(?:^|[\s(（[【,，。！？!?:：;；])@([^\s@,，。！？!?:：;；()（）[\]【】]*)$/u;
const DOLLAR_TRIGGER_RE = /(?:^|[\s(（[【,，。！？!?:：;；])\$(plugin:[a-z0-9_.-]*(?::[a-z0-9-]*)?|[a-zA-Z_\u4e00-\u9fff][a-zA-Z0-9_\-\u4e00-\u9fff]*)?$/u;

/**
 * Detects an active composer trigger (`/`, `@`, or `$`) immediately before the caret.
 * - `/` only activates at the start of input or start of a line (avoids URLs and paths).
 * - `@` activates after whitespace/punctuation and allows `/` and `.` for workspace paths.
 * - `$` activates Codex-style skill selection when empty or followed by a non-digit token (never `$100`).
 */
export function findActiveComposerTrigger(
  text: string,
  caretIndex: number = text.length,
): ActiveComposerTrigger | null {
  const safeCaret = Math.max(0, Math.min(caretIndex, text.length));
  const before = text.slice(0, safeCaret);
  if (!before) return null;

  const slashMatch = before.match(SLASH_LINE_TRIGGER_RE);
  if (slashMatch) {
    const query = slashMatch[1] ?? "";
    const start = safeCaret - query.length - 1;
    if (start >= 0 && before[start] === "/") {
      // Let Enter submit a complete typed command instead of picking a fuzzy skill match.
      if (safeCaret === text.length && !before.slice(0, start).trim()) {
        const parsed = parseLeadingSlashInput(before);
        if (parsed?.kind === "builtin" && parsed.command.manualOnly) return null;
      }
      return { trigger: "/", query, start, end: safeCaret };
    }
  }

  const atMatch = before.match(AT_TRIGGER_RE);
  if (atMatch) {
    const query = atMatch[1] ?? "";
    const start = safeCaret - query.length - 1;
    if (start >= 0 && before[start] === "@") {
      return { trigger: "@", query, start, end: safeCaret };
    }
  }

  const dollarMatch = before.match(DOLLAR_TRIGGER_RE);
  if (dollarMatch) {
    const query = dollarMatch[1] ?? "";
    const start = safeCaret - query.length - 1;
    if (start >= 0 && before[start] === "$") {
      // Guard against `$100` when the user has already typed a digit right after `$`
      const nextChar = text[safeCaret];
      if (!query && nextChar && /\d/.test(nextChar)) {
        return null;
      }
      return { trigger: "$", query, start, end: safeCaret };
    }
  }

  return null;
}

function normalizeCompact(text: string): string {
  return text.trim().toLowerCase().replace(/[\s/_-]+/g, "");
}

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function matchPinyinScore(text: string, compactQuery: string): number {
  if (!compactQuery) return Infinity;
  const keys = agentNamePinyinKeys(text);
  if (keys.full.includes(compactQuery) || keys.initials.includes(compactQuery)) return 0;
  if (
    keys.full.some((f) => f.startsWith(compactQuery))
    || keys.initials.some((i) => i.startsWith(compactQuery))
  ) {
    return 1;
  }
  if (
    keys.full.some((f) => f.includes(compactQuery))
    || keys.initials.some((i) => i.includes(compactQuery))
  ) {
    return 2;
  }
  return Infinity;
}

export function matchSlashCommand(cmd: ComposerSlashCommand, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) return 10;
  const compact = normalizeCompact(q);

  const nameLower = cmd.name.toLowerCase();
  const aliases = cmd.aliases.map((a) => a.toLowerCase());
  const titleLower = cmd.title.toLowerCase();

  if (nameLower === q || aliases.includes(q)) return 0;
  if (nameLower.startsWith(q) || aliases.some((a) => a.startsWith(q))) return 1;
  if (titleLower === q || titleLower.startsWith(q)) return 2;

  const titlePinyin = matchPinyinScore(cmd.title, compact);
  if (titlePinyin <= 1) return 3;

  if (nameLower.includes(q) || aliases.some((a) => a.includes(q)) || titleLower.includes(q)) return 4;

  for (const kw of cmd.keywords) {
    const kwLower = kw.toLowerCase();
    if (kwLower === q || kwLower.startsWith(q)) return 5;
    if (matchPinyinScore(kw, compact) <= 1) return 5;
    if (kwLower.includes(q)) return 6;
  }

  if (titlePinyin === 2) return 6;
  if (q.length >= 2 && cmd.description.toLowerCase().includes(q)) return 7;
  if (compact.length >= 2 && isSubsequence(compact, normalizeCompact(cmd.name))) return 8;

  return Infinity;
}

export function matchSkillQuery(skill: ComposerSkillItem, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase().replace(/^[/\$]+/, "");
  if (!q) return skill.bound ? 5 : 10;
  const compact = normalizeCompact(q);
  const plugin = pluginSkillParts(skill.id);
  // Keep qualified IDs usable, without fuzzy matches across "plugin", slug and key.
  const fullId = skill.id.toLowerCase();
  if (fullId === q) return 0;
  if (q.includes(":")) return fullId.startsWith(q) ? 1 : Infinity;
  if (!compact) return Infinity;
  const key = normalizeCompact(plugin?.key ?? skill.id);
  const name = normalizeCompact(skill.name);
  if (key === compact || name === compact) return 0;
  if (name.startsWith(compact) || (!plugin && key.startsWith(compact))) return 1;

  const source = normalizeCompact(skill.pluginName ?? "");
  const slug = normalizeCompact(plugin?.slug ?? "");
  if (source === compact || slug === compact || key.startsWith(compact)) return 2;
  if (source.startsWith(compact) || slug.startsWith(compact)) return 3;
  const namePinyin = Math.min(matchPinyinScore(skill.name, compact),
    skill.pluginName ? matchPinyinScore(skill.pluginName, compact) : Infinity);
  if (namePinyin === 0) return 2;
  if (namePinyin === 1) return 3;
  if ([key, name, source, slug].some(part => part.includes(compact))) return 4;
  if (namePinyin === 2) return 5;
  if (q.length >= 2 && (skill.summary?.toLowerCase().includes(q) || skill.description.toLowerCase().includes(q))) return 6;
  if (compact.length >= 2 && (isSubsequence(compact, key) || isSubsequence(compact, name))) return 7;

  return Infinity;
}

/** Match only the caller's authorized catalog. A plugin name narrows the result to
 * its skills, even if an unrelated guide mentions it. Keep exact shortcuts usable. */
export function searchComposerSkills(skills: readonly ComposerSkillItem[], query: string) {
  const [first, ...rest] = query.trim().toLowerCase().replace(/^[/\$]+/, "").split(/\s+/);
  const source = normalizeCompact(first);
  const fromSource = (s: ComposerSkillItem) => normalizeCompact(s.pluginName ?? "") === source
    || normalizeCompact(pluginSkillParts(s.id)?.slug ?? "") === source;
  const scoped = !!source && skills.some(fromSource);
  return skills
    .map(skill => {
      let rank = matchSkillQuery(skill, first);
      if (scoped && rank !== 0 && !fromSource(skill)) rank = Infinity;
      for (const term of rest) {
        if (!Number.isFinite(rank)) break;
        rank += matchSkillQuery(skill, term);
      }
      return { skill, rank, exact: skill.id.toLowerCase() === first };
    })
    .filter(item => item.rank < Infinity)
    .sort((a, b) => a.rank - b.rank || Number(b.exact) - Number(a.exact) || Number(!!b.skill.bound) - Number(!!a.skill.bound))
    .map(item => item.skill);
}

export function matchDocumentQuery(doc: ComposerDocumentItem, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 10;
  const compact = normalizeCompact(q);
  const titleLower = doc.title.trim().toLowerCase();

  if (titleLower === q) return 0;
  if (titleLower.startsWith(q)) return 1;
  const pinyin = matchPinyinScore(doc.title, compact);
  if (pinyin <= 1) return 2;
  if (titleLower.includes(q)) return 3;
  if (pinyin === 2) return 4;
  if (q.length >= 2 && (doc.summary ?? "").toLowerCase().includes(q)) return 5;
  return Infinity;
}

export type ParsedLeadingSlash =
  | { kind: "builtin"; command: ComposerSlashCommand; body: string }
  | { kind: "skill"; skill: ComposerSkillItem; body: string };

/**
 * Parses a manually typed leading `/command [optional body]` on submit so typing
 * `/new`, `/plan 重构路由`, or `/data-charts 画柱状图` directly works identically to picking from the menu.
 */
export function parseLeadingSlashInput(
  rawText: string,
  skills: readonly ComposerSkillItem[] = [],
  commands: readonly ComposerSlashCommand[] = BUILTIN_SLASH_COMMANDS,
): ParsedLeadingSlash | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = trimmed.match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/u);
  if (!match) return null;

  const token = (match[1] ?? "").trim().toLowerCase();
  const body = (match[2] ?? "").trim();
  if (!token) return null;

  const builtin = commands.find(
    (cmd) => cmd.name.toLowerCase() === token || cmd.aliases.some((a) => a.toLowerCase() === token),
  );
  if (builtin) {
    return { kind: "builtin", command: builtin, body };
  }

  const skill = matchComposerSkill(skills, token);
  if (skill) {
    return { kind: "skill", skill, body };
  }

  return null;
}

export function composeComposerPrompt(input: {
  text: string;
  command?: Pick<ComposerSlashCommand, "id" | "label" | "title"> | null;
  skills?: readonly Pick<ComposerSkillItem, "id" | "name">[];
  contextRefs?: readonly ComposerContextRefInput[];
  browserSources?: readonly (string | undefined)[];
}): string {
  const body = input.text.trim();
  const headers: string[] = [];

  if (input.command) {
    switch (input.command.id) {
      case "plan":
        headers.push("[指令 /plan：请先调研分析并输出清晰的分步实施计划，待我确认后再执行修改或操作]");
        break;
      case "review":
        headers.push("[指令 /review：请调用 `independent_verify` 在新会话中对照原始要求和所给材料检查当前成果，优先核实用户指定的重点，按影响列出问题、依据和建议。只做检查，不修改成果或转派修改任务。]");
        break;
      case "summarize":
        if (!body) {
          headers.push("请总结本轮对话的关键结论、已达成决策与后续待办事项。");
        } else {
          headers.push("[指令 /summarize：请围绕以下重点提炼本轮对话的关键结论、决策与待办]");
        }
        break;
      default:
        break;
    }
  }

  const uniqueSkills = (input.skills ?? []).filter(
    (item, idx, arr) => arr.findIndex((other) => other.id === item.id) === idx,
  );
  if (uniqueSkills.length > 0) {
    const skillList = uniqueSkills.map((s) => `${s.name} (skillId: ${s.id})`).join("、");
    headers.push(`[调用技能：${skillList} — 请按对应技能规范执行]`);
  }

  const refLines: string[] = [];
  for (const source of input.browserSources ?? []) {
    if (source) refLines.push("[网页引用 · " + source + "]");
  }
  for (const ref of input.contextRefs ?? []) {
    if (ref.kind === "browser") {
      refLines.push(formatBrowserReference(ref));
    } else if (ref.kind === "doc") {
      const tag = ref.docKind === "plan" ? "参考计划" : "参考文档";
      refLines.push(`[${tag}：${ref.label}${ref.docId ? ` (docId: ${ref.docId})` : ""}]`);
    } else if (ref.path) {
      const inlineToken = `@${ref.path}`;
      if (!body.includes(inlineToken)) {
        const tag = ref.kind === "dir" ? "参考目录" : "参考文件";
        refLines.push(`[${tag}：${ref.path}]`);
      }
    }
  }

  if (headers.length === 0 && refLines.length === 0) {
    return body;
  }

  const parts: string[] = [];
  if (headers.length > 0) parts.push(headers.join("\n"));
  if (body) parts.push(body);
  if (refLines.length > 0) parts.push(refLines.join("\n"));
  return parts.join("\n\n");
}

const COMPOSED_REVIEW_HEADER_RE = /^\[指令\s+\/review[：:][^\]]*\]\s*/u;

/**
 * Detects whether a Matter follow-up instruction was sent as a `/review` command
 * (either via `composeComposerPrompt` or raw `/review ...` / `/复核 ...` / `/审查 ...`)
 * and extracts the remaining user focus text.
 */
export function parseMatterReviewInstruction(rawText: string): { isReview: boolean; focusText: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { isReview: false, focusText: "" };
  if (COMPOSED_REVIEW_HEADER_RE.test(trimmed)) {
    return {
      isReview: true,
      focusText: trimmed.replace(COMPOSED_REVIEW_HEADER_RE, "").trim(),
    };
  }
  const leading = parseLeadingSlashInput(trimmed, [], BUILTIN_SLASH_COMMANDS);
  if (leading?.kind === "builtin" && leading.command.id === "review") {
    return {
      isReview: true,
      focusText: leading.body.trim(),
    };
  }
  return { isReview: false, focusText: trimmed };
}

/* ============================================================================
   Reusable Playbooks (/command templates with {{variable}} slots)
   ============================================================================ */

export interface PlaybookLike {
  id: string;
  title: string;
  description?: string;
  slashSlug?: string;
  defaultMode?: "chat" | "task";
  promptTemplate?: string;
  agentId?: string;
}

const PLAYBOOK_VAR_RE = /\{\{\s*([^{}\n\r]{1,40}?)\s*\}\}/g;

export function extractPlaybookVariables(template: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of template.matchAll(PLAYBOOK_VAR_RE)) {
    const raw = (match[1] ?? "").trim();
    if (!raw || seen.has(raw)) continue;
    // Ignore built-in clipboard/selection placeholders used by quick actions if empty
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

export function applyPlaybookVariables(
  template: string,
  values: Record<string, string>,
  trailingBody = "",
): string {
  const trimmedBody = trailingBody.trim();
  const vars = extractPlaybookVariables(template);
  let rendered = template.replace(PLAYBOOK_VAR_RE, (_full, rawKey: string) => {
    const key = rawKey.trim();
    const val = values[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (vars.length === 1 && trimmedBody) return trimmedBody;
    return "";
  });
  rendered = rendered.replace(/\n{3,}/g, "\n\n").trim();
  const bodyUsedAsSoleVar = vars.length === 1 && trimmedBody && !(values[vars[0]!]?.trim());
  if (trimmedBody && !bodyUsedAsSoleVar && !rendered.includes(trimmedBody)) {
    return rendered ? `${rendered}\n\n${trimmedBody}` : trimmedBody;
  }
  return rendered;
}

export function playbookSlashLabel(playbook: Pick<PlaybookLike, "slashSlug" | "title">): string {
  const slug = playbook.slashSlug?.trim().replace(/^\/+/, "");
  if (slug) return `/${slug}`;
  const compact = playbook.title.trim().replace(/\s+/g, "-").slice(0, 20);
  return compact ? `/${compact}` : "/flow";
}

export function matchPlaybookQuery(playbook: PlaybookLike, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) return 12;
  const compact = normalizeCompact(q);
  const slug = (playbook.slashSlug ?? "").trim().toLowerCase();
  const titleLower = playbook.title.trim().toLowerCase();

  if (slug && slug === q) return 0;
  if (slug && slug.startsWith(q)) return 1;
  if (titleLower === q || titleLower.startsWith(q)) return 2;

  const titlePinyin = matchPinyinScore(playbook.title, compact);
  if (titlePinyin <= 1) return 3;

  if ((slug && slug.includes(q)) || titleLower.includes(q)) return 4;
  if (titlePinyin === 2) return 5;
  if (q.length >= 2 && (playbook.description ?? "").toLowerCase().includes(q)) return 6;
  if (slug && compact.length >= 2 && isSubsequence(compact, normalizeCompact(slug))) return 7;
  return Infinity;
}
