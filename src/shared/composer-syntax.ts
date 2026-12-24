import { withoutWorkbenchReference } from "../../packages/agent/workbench-reference.ts";
import { parseBrowserReference, type BrowserReference } from "../../packages/agent/browser/references.ts";
import { agentNamePinyinKeys, type MentionableAgent } from "../../packages/agent/agent-mention.ts";
import {
  BUILTIN_SLASH_COMMANDS,
  playbookSlashLabel,
  type ComposerSkillItem,
  type ComposerSlashCommand,
  type PlaybookLike,
} from "../../packages/agent/composer-commands.ts";
import { tr } from "./i18n.ts";
import { matchComposerSkill, skillAliases } from "../../packages/agent/skill-names.ts";

export type ComposerSyntaxKind = "partner" | "file" | "command" | "skill";

export interface ComposerSyntaxSegment {
  kind: "text" | ComposerSyntaxKind;
  text: string;
  start: number;
  end: number;
  agentId?: string;
  agentName?: string;
  commandId?: string;
  commandTitle?: string;
  skillId?: string;
  skillName?: string;
  filePath?: string;
}

export interface ComposerSyntaxContext {
  agents?: readonly MentionableAgent[];
  commands?: readonly Pick<ComposerSlashCommand, "id" | "name" | "label" | "title" | "aliases">[];
  playbooks?: readonly Pick<PlaybookLike, "id" | "title" | "slashSlug">[];
  skills?: readonly Pick<ComposerSkillItem, "id" | "name">[];
  contextPaths?: readonly string[];
  allowLeadingSlash?: boolean;
}

export interface UserBubbleDirective {
  kind: "command" | "skill" | "doc" | "file" | "dir" | "browser";
  token?: string;
  label: string;
  raw: string;
}

export interface ParsedUserBubbleContent {
  directives: UserBubbleDirective[];
  body: string;
}

const SLASH_TOKEN_RE = /^(plugin:[a-z0-9_.-]+:[a-z0-9_.-]+|[^\s/,，。！？!?:：;；()（）[\]【】]+)/u;
const AT_SINGLE_TOKEN_RE = /^([^\s@,，。！？!?:：;；()（）[\]【】]{1,120})/u;
const KNOWN_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|jsonc?|md|mdx|css|scss|less|html?|xml|svg|ya?ml|toml|ini|env|lock|rs|py|go|java|kt|swift|rb|php|sh|zsh|bash|sql|sqlite|db|txt|log|csv|tsv|pdf|png|jpe?g|webp|gif|mp4|mp3|wav|zip|tar|gz|docx?|xlsx?|pptx?|vue|svelte|astro|proto|graphql)$/i;

function isAtLeftBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !/[a-zA-Z0-9._%+\-@]/.test(text[index - 1]!);
}

function isDollarLeftBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !/[a-zA-Z0-9_$]/.test(text[index - 1]!);
}

function isSlashLineStart(text: string, index: number, allowLeadingSlash = true): boolean {
  for (let p = index - 1; p >= 0; p -= 1) {
    const ch = text[p]!;
    if (ch === "\n") return true;
    if (ch !== " " && ch !== "\t") return false;
  }
  return allowLeadingSlash;
}

function isEntityRightBoundary(
  text: string,
  endIndex: number,
  matched: string,
  options?: { blockPathContinuation?: boolean },
): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  if (options?.blockPathContinuation) {
    if (next === "/") return false;
    if (next === "." && /[a-zA-Z0-9]/.test(text[endIndex + 1] ?? "")) return false;
  }
  if (/[a-zA-Z0-9_-]$/.test(matched) && /[a-zA-Z0-9_-]/.test(next)) {
    return false;
  }
  return true;
}

function looksLikeWorkspacePath(token: string): boolean {
  if (!token || token.startsWith("//") || token.includes("://")) return false;
  if (token.includes("/")) {
    // Require at least one path segment character (avoid bare `@/`)
    return /[a-zA-Z0-9_\u4e00-\u9fff]/.test(token);
  }
  return KNOWN_FILE_EXT_RE.test(token);
}

function normalizeCompact(text: string): string {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

function resolveExactPartnerToken(
  agents: readonly MentionableAgent[],
  rawToken: string,
): MentionableAgent | undefined {
  const token = rawToken.trim().toLowerCase();
  if (!token) return undefined;
  const compact = normalizeCompact(token);
  const active = agents.filter((a) => !a.archived);
  const pool = active.length > 0 ? active : agents;

  const exactName = pool.find((a) => {
    const n = (a.name ?? "").trim().toLowerCase();
    return n === token || (compact && normalizeCompact(n) === compact);
  });
  if (exactName) return exactName;

  if (compact) {
    const exactFull = pool.find((a) => agentNamePinyinKeys(a.name ?? "").full.includes(compact));
    if (exactFull) return exactFull;
    const exactInitials = pool.find((a) => agentNamePinyinKeys(a.name ?? "").initials.includes(compact));
    if (exactInitials) return exactInitials;
  }

  return pool.find((a) => (a.slug ?? "").trim().toLowerCase() === token);
}

interface PartnerCandidate {
  key: string;
  keyLower: string;
  agent: MentionableAgent;
  isActive: boolean;
}

interface SkillCandidate {
  key: string;
  keyLower: string;
  skill: Pick<ComposerSkillItem, "id" | "name">;
}

/**
 * Tokenizes composer input or user chat text into plain text and typed inline syntax segments:
 * - `@伙伴` (supports multi-word names with spaces, slugs, and exact pinyin/initials)
 * - `@文件` (explicit context paths or workspace file/dir paths)
 * - `/指令` (start-of-line slash commands, playbooks, or slash-invoked skills)
 * - `$技能` (known skills by id or display name; never highlights currency like `$100`)
 */
export function tokenizeComposerSyntax(
  text: string,
  context: ComposerSyntaxContext = {},
): ComposerSyntaxSegment[] {
  if (!text) return [];

  const agents = context.agents ?? [];
  const commands = context.commands ?? BUILTIN_SLASH_COMMANDS;
  const playbooks = context.playbooks ?? [];
  const skills = context.skills ?? [];
  const contextPaths = [...new Set((context.contextPaths ?? []).map((p) => p.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);

  // Build longest-first partner candidates (active agents preferred on equal length)
  const partnerCandidates: PartnerCandidate[] = [];
  const seenPartnerKeys = new Set<string>();
  const orderedAgents = [...agents].sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)));
  for (const agent of orderedAgents) {
    const name = (agent.name ?? "").trim();
    if (name && !seenPartnerKeys.has(`n:${name.toLowerCase()}`)) {
      seenPartnerKeys.add(`n:${name.toLowerCase()}`);
      partnerCandidates.push({ key: name, keyLower: name.toLowerCase(), agent, isActive: !agent.archived });
    }
    const slug = (agent.slug ?? "").trim();
    if (slug && slug.toLowerCase() !== name.toLowerCase() && !seenPartnerKeys.has(`s:${slug.toLowerCase()}`)) {
      seenPartnerKeys.add(`s:${slug.toLowerCase()}`);
      partnerCandidates.push({ key: slug, keyLower: slug.toLowerCase(), agent, isActive: !agent.archived });
    }
  }
  partnerCandidates.sort((a, b) => (b.key.length - a.key.length) || (Number(b.isActive) - Number(a.isActive)));

  // Build longest-first skill candidates
  const skillCandidates: SkillCandidate[] = [];
  const seenSkillKeys = new Set<string>();
  const aliases = skillAliases(skills);
  const byId = new Map(skills.map(skill => [skill.id.toLowerCase(),skill]));
  const uniqueNames = new Map<string,typeof skills[number] | null>();
  for (const skill of skills) {
    const key = skill.name.trim().toLowerCase();
    uniqueNames.set(key, uniqueNames.has(key) ? null : skill);
  }
  for (const skill of skills) {
    const alias = aliases.get(skill.id);
    if (alias) byId.set(alias, skill);
  }
  for (const skill of skills) {
    for (const raw of [skill.name.trim(), skill.id.trim(), aliases.get(skill.id)]) {
      if (!raw) continue;
      const lower = raw.toLowerCase();
      if (seenSkillKeys.has(lower) || (byId.get(lower) ?? uniqueNames.get(lower)) !== skill) continue;
      seenSkillKeys.add(lower);
      skillCandidates.push({ key: raw, keyLower: lower, skill });
    }
  }
  skillCandidates.sort((a, b) => b.key.length - a.key.length);

  const segments: ComposerSyntaxSegment[] = [];
  let plainStart = 0;

  const flushPlain = (upTo: number) => {
    if (upTo > plainStart) {
      segments.push({
        kind: "text",
        text: text.slice(plainStart, upTo),
        start: plainStart,
        end: upTo,
      });
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // 1. Start-of-line `/command`, `/playbook`, or `/skill`
    if (ch === "/" && isSlashLineStart(text, i, context.allowLeadingSlash ?? true)) {
      const m = text.slice(i + 1).match(SLASH_TOKEN_RE);
      const token = m?.[1] ?? "";
      if (token) {
        const lower = token.toLowerCase();
        const end = i + 1 + token.length;
        const cmd = commands.find(
          (c) => c.name.toLowerCase() === lower || c.aliases.some((a) => a.toLowerCase() === lower),
        );
        if (cmd) {
          flushPlain(i);
          segments.push({
            kind: "command",
            text: text.slice(i, end),
            start: i,
            end,
            commandId: cmd.id,
            commandTitle: resolveCommandDisplayTitle(cmd),
          });
          i = end;
          plainStart = end;
          continue;
        }
        const pb = playbooks.find((item) => {
          const slug = (item.slashSlug ?? "").trim().replace(/^\/+/, "").toLowerCase();
          const labelSlug = playbookSlashLabel(item).slice(1).toLowerCase();
          return (slug && slug === lower) || labelSlug === lower;
        });
        if (pb) {
          flushPlain(i);
          segments.push({
            kind: "command",
            text: text.slice(i, end),
            start: i,
            end,
            commandId: pb.id,
            commandTitle: pb.title,
          });
          i = end;
          plainStart = end;
          continue;
        }
        const skill = matchComposerSkill(skills, lower);
        if (skill) {
          flushPlain(i);
          segments.push({
            kind: "skill",
            text: text.slice(i, end),
            start: i,
            end,
            skillId: skill.id,
            skillName: skill.name,
          });
          i = end;
          plainStart = end;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // 2. `@partner` or `@file`
    if (ch === "@" && isAtLeftBoundary(text, i)) {
      let matched = false;

      // 2a. Known partner names / slugs (longest-first, supports spaces in partner names!)
      for (const cand of partnerCandidates) {
        const end = i + 1 + cand.key.length;
        if (end > text.length) continue;
        const slice = text.slice(i + 1, end);
        if (
          slice.toLowerCase() === cand.keyLower
          && isEntityRightBoundary(text, end, slice, { blockPathContinuation: true })
        ) {
          flushPlain(i);
          segments.push({
            kind: "partner",
            text: text.slice(i, end),
            start: i,
            end,
            agentId: cand.agent.id,
            agentName: cand.agent.name,
          });
          i = end;
          plainStart = end;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      // 2b. Known context file/dir paths (longest-first)
      for (const path of contextPaths) {
        const end = i + 1 + path.length;
        if (end > text.length) continue;
        const slice = text.slice(i + 1, end);
        if (slice === path && (end === text.length || /[\s,，。！？!?:：;；()（）[\]【】]/.test(text[end]!))) {
          flushPlain(i);
          segments.push({
            kind: "file",
            text: text.slice(i, end),
            start: i,
            end,
            filePath: path,
          });
          i = end;
          plainStart = end;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      // 2c. Single-token fallback: workspace file path OR exact pinyin/initials partner mention
      const single = text.slice(i + 1).match(AT_SINGLE_TOKEN_RE);
      const token = single?.[1] ?? "";
      if (token) {
        const end = i + 1 + token.length;
        if (looksLikeWorkspacePath(token)) {
          flushPlain(i);
          segments.push({
            kind: "file",
            text: text.slice(i, end),
            start: i,
            end,
            filePath: token,
          });
          i = end;
          plainStart = end;
          continue;
        }
        if (agents.length > 0) {
          const resolved = resolveExactPartnerToken(agents, token);
          if (resolved) {
            flushPlain(i);
            segments.push({
              kind: "partner",
              text: text.slice(i, end),
              start: i,
              end,
              agentId: resolved.id,
              agentName: resolved.name,
            });
            i = end;
            plainStart = end;
            continue;
          }
        }
      }

      i += 1;
      continue;
    }

    // 3. `$skill` (known skills, never `$100`)
    if (ch === "$" && isDollarLeftBoundary(text, i)) {
      const next = text[i + 1];
      if (next && !/\s|\d/.test(next)) {
        let matched = false;
        for (const cand of skillCandidates) {
          const end = i + 1 + cand.key.length;
          if (end > text.length) continue;
          const slice = text.slice(i + 1, end);
          if (slice.toLowerCase() === cand.keyLower && isEntityRightBoundary(text, end, slice)) {
            flushPlain(i);
            segments.push({
              kind: "skill",
              text: text.slice(i, end),
              start: i,
              end,
              skillId: cand.skill.id,
              skillName: cand.skill.name,
            });
            i = end;
            plainStart = end;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(text.length);
  return segments;
}

const DIRECTIVE_CMD_RE = /^\[指令\s+(\/[a-z0-9_-]+)：([\s\S]+)\]$/iu;
const DIRECTIVE_SKILL_RE = /^\[调用技能：([\s\S]+?)(?:\s*—\s*请按对应技能规范执行)?\]$/u;
const DIRECTIVE_REF_RE = /^\[(参考计划|参考文档|参考文件|参考目录)：([\s\S]+)\]$/u;

const BUILTIN_CMD_TITLES: Record<string, string> = Object.fromEntries(
  BUILTIN_SLASH_COMMANDS.map((cmd) => [cmd.label.toLowerCase(), cmd.title]),
);

function localizeBuiltinCommandTitle(tokenOrId: string, fallback?: string): string {
  switch (tokenOrId.trim().toLowerCase().replace(/^\/+/, "")) {
    case "plan":
      return tr("制定方案", "Create Plan");
    case "review":
      return tr("独立复核", "Independent Review");
    case "summarize":
      return tr("总结对话", "Summarize Chat");
    case "new":
      return tr("开启新会话", "New Session");
    case "task":
      return tr("派发后台任务", "Dispatch Background Task");
    case "schedule":
      return tr("创建定时任务", "Create Scheduled Task");
    case "files":
      return tr("工作区文件", "Workspace Files");
    case "config":
      return tr("伙伴配置", "Partner Settings");
    default:
      return fallback ?? tokenOrId.replace(/^\/+/, "");
  }
}

function resolveCommandDisplayTitle(
  cmd: Pick<ComposerSlashCommand, "id" | "label" | "title">,
): string {
  const defaultTitle = BUILTIN_CMD_TITLES[cmd.label.toLowerCase()];
  if (defaultTitle && cmd.title === defaultTitle) {
    return localizeBuiltinCommandTitle(cmd.id, cmd.title);
  }
  return cmd.title;
}

export function browserReferenceName(ref: BrowserReference) {
  const name = ref.source === "element" ? tr("元素", "Element")
    : ref.source === "selection" ? tr("选文", "Selection") : tr("网页", "Page");
  return name + " · " + ref.label;
}

export function splitBrowserReferences(text: string) {
  text = withoutWorkbenchReference(text);
  const refs: BrowserReference[] = [];
  if (!text.includes("bref_")) return { body: text, refs };
  const body = text.split("\n").filter((line) => {
    const ref = parseBrowserReference(line.trim());
    if (ref) refs.push(ref);
    return !ref;
  }).join("\n").trimEnd();
  return { body, refs };
}

export function copyableBrowserText(text: string) {
  text = withoutWorkbenchReference(text);
  const { body, refs } = splitBrowserReferences(text);
  if (!refs.length) return text;
  return [body, ...refs.map((ref) => "@" + browserReferenceName(ref) + " (" + ref.host + ")")].filter(Boolean).join("\n");
}

function parseDirectiveLine(line: string): UserBubbleDirective[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;

  const browser = parseBrowserReference(trimmed);
  if (browser) {
    const label = browserReferenceName(browser);
    return [{ kind: "browser", label, raw: browser.host + " · " + label }];
  }

  const cmdMatch = trimmed.match(DIRECTIVE_CMD_RE);
  if (cmdMatch) {
    const token = cmdMatch[1]!;
    const fallbackTitle = BUILTIN_CMD_TITLES[token.toLowerCase()] ?? token.slice(1);
    const title = localizeBuiltinCommandTitle(token, fallbackTitle);
    return [{ kind: "command", token, label: title, raw: trimmed }];
  }

  const skillMatch = trimmed.match(DIRECTIVE_SKILL_RE);
  if (skillMatch) {
    const rawList = skillMatch[1]!.trim();
    const parts = rawList.split("、").map((item) => item.trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts.map((item) => ({
        kind: "skill" as const,
        label: item.replace(/\s*\(skillId:\s*[^)]+\)\s*$/i, "").trim() || item,
        raw: trimmed,
      }));
    }
  }

  const refMatch = trimmed.match(DIRECTIVE_REF_RE);
  if (refMatch) {
    const tag = refMatch[1]!;
    const cleanLabel = refMatch[2]!.replace(/\s*\(docId:\s*[^)]+\)\s*$/i, "").trim();
    const kind = tag === "参考目录" ? "dir" : tag === "参考文件" ? "file" : "doc";
    return [{ kind, label: cleanLabel || refMatch[2]!.trim(), raw: trimmed }];
  }

  return null;
}

/**
 * Separates structured composer directive lines (`[指令 /plan：…]`, `[调用技能：…]`, `[参考文档：…]`)
 * generated by `composeComposerPrompt` from the user's message body so sent bubbles can render
 * crisp chips alongside syntax-highlighted body prose.
 */
export function parseUserBubbleContent(text: string): ParsedUserBubbleContent {
  text = withoutWorkbenchReference(text);
  if (!text) return { directives: [], body: "" };
  const lines = text.split("\n");
  const directives: UserBubbleDirective[] = [];
  const bodyLines: string[] = [];

  for (const line of lines) {
    const parsed = parseDirectiveLine(line);
    if (parsed) {
      directives.push(...parsed);
    } else {
      bodyLines.push(line);
    }
  }

  if (directives.length === 0) {
    return { directives: [], body: text };
  }

  const body = bodyLines.join("\n").replace(/^\n+|\n+$/g, "");
  return { directives, body };
}
