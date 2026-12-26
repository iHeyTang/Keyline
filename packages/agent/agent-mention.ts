import { PINYIN_PACKED, POLYPHONE_READINGS } from "./pinyin-data.ts";

export interface MentionableAgent {
  id: string;
  name: string;
  slug: string;
  roleTitle?: string;
  description?: string;
  archived?: boolean;
}

export interface AgentPinyinKeys {
  full: string[];
  initials: string[];
  primaryFull: string;
}

const CJK_CHAR_RE = /^[\u4e00-\u9fff]$/;
const MENTION_SINGLE_TOKEN_RE = /^([^\s@,，。！？!?:：;；()（）[\]【】]{1,40})/u;
const TRAILING_MENTION_RE = /(?:^|[\s(（[【,，。！？!?:：;；])@([^\s@,，。！？!?:：;；()（）[\]【】]*)$/u;

function isMentionLeftBoundary(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  return !/[a-zA-Z0-9._%+\-@]/.test(text[atIndex - 1]!);
}

function isMentionRightBoundary(text: string, endIndex: number, matched: string): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  if (next === "/") return false;
  if (next === "." && /[a-zA-Z0-9]/.test(text[endIndex + 1] ?? "")) return false;
  if (/[a-zA-Z0-9_-]$/.test(matched) && /[a-zA-Z0-9_-]/.test(next)) return false;
  return true;
}

// Standard pinyin initial boundaries for rare CJK characters outside the 6,773-char table.
const INITIAL_BOUNDARIES: readonly [string, string][] = [
  ["a", "阿"], ["b", "八"], ["c", "擦"], ["d", "搭"], ["e", "蛾"],
  ["f", "发"], ["g", "噶"], ["h", "哈"], ["j", "击"], ["k", "喀"],
  ["l", "垃"], ["m", "妈"], ["n", "拿"], ["o", "哦"], ["p", "啪"],
  ["q", "期"], ["r", "然"], ["s", "撒"], ["t", "塌"], ["w", "挖"],
  ["x", "昔"], ["y", "压"], ["z", "匝"],
];

let pinyinMap: Map<string, string> | null = null;
let pinyinCollator: Intl.Collator | null | undefined = undefined;

function getPinyinMap(): Map<string, string> {
  if (pinyinMap) return pinyinMap;
  const map = new Map<string, string>();
  for (const group of PINYIN_PACKED.split("|")) {
    const sep = group.indexOf(":");
    if (sep <= 0) continue;
    const syllable = group.slice(0, sep);
    const chars = group.slice(sep + 1);
    for (const ch of chars) {
      if (!map.has(ch)) map.set(ch, syllable);
    }
  }
  pinyinMap = map;
  return map;
}

function getFallbackInitial(ch: string): string {
  if (pinyinCollator === undefined) {
    try {
      pinyinCollator = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
    } catch {
      pinyinCollator = null;
    }
  }
  if (!pinyinCollator) return "";
  let matched = "";
  for (const [letter, boundary] of INITIAL_BOUNDARIES) {
    if (pinyinCollator.compare(ch, boundary) >= 0) {
      matched = letter;
    } else {
      break;
    }
  }
  return matched;
}

function expandUmlautVariants(readings: readonly string[]): string[] {
  const out: string[] = [];
  for (const reading of readings) {
    if (!reading) continue;
    if (!out.includes(reading)) out.push(reading);
    if (reading.includes("v")) {
      const alt = reading.replace(/v/g, "u");
      if (!out.includes(alt)) out.push(alt);
    }
  }
  return out;
}

export function charPinyinReadings(ch: string): string[] {
  const poly = POLYPHONE_READINGS[ch];
  if (poly && poly.length > 0) return expandUmlautVariants(poly);
  const direct = getPinyinMap().get(ch);
  if (direct) return expandUmlautVariants([direct]);
  if (CJK_CHAR_RE.test(ch)) {
    const initial = getFallbackInitial(ch);
    return initial ? [initial] : [];
  }
  return [];
}

function combineReadings(parts: readonly (readonly string[])[], limit = 16): string[] {
  let acc = [""];
  for (const choices of parts) {
    if (choices.length === 0) continue;
    const next: string[] = [];
    for (const prefix of acc) {
      for (const choice of choices) {
        const merged = prefix + choice;
        if (!next.includes(merged)) next.push(merged);
        if (next.length >= limit) break;
      }
      if (next.length >= limit) break;
    }
    acc = next;
  }
  return acc.filter(Boolean);
}

const keysCache = new Map<string, AgentPinyinKeys>();

export function agentNamePinyinKeys(text: string): AgentPinyinKeys {
  const clean = text.trim();
  if (!clean) return { full: [], initials: [], primaryFull: "" };
  const cached = keysCache.get(clean);
  if (cached) return cached;

  const fullParts: string[][] = [];
  const initialParts: string[][] = [];
  let asciiBuf = "";

  const flushAscii = () => {
    if (!asciiBuf) return;
    const lower = asciiBuf.toLowerCase();
    fullParts.push([lower]);
    initialParts.push(lower.length <= 3 ? [lower[0]!, lower] : [lower[0]!]);
    asciiBuf = "";
  };

  for (const ch of clean) {
    if (/^[a-z0-9]$/i.test(ch)) {
      asciiBuf += ch;
      continue;
    }
    flushAscii();
    if (CJK_CHAR_RE.test(ch)) {
      const readings = charPinyinReadings(ch);
      if (readings.length > 0) {
        fullParts.push(readings);
        const initials = [...new Set(readings.map((r) => r[0]!).filter(Boolean))];
        if (initials.length > 0) initialParts.push(initials);
      }
    }
  }
  flushAscii();

  const full = combineReadings(fullParts, 16);
  const initials = combineReadings(initialParts, 16);
  const result: AgentPinyinKeys = {
    full,
    initials,
    primaryFull: full[0] ?? "",
  };
  if (keysCache.size > 512) keysCache.clear();
  keysCache.set(clean, result);
  return result;
}

export function deriveInternalAgentSlug(name: string, takenSlugs?: ReadonlySet<string>): string {
  const clean = name.trim();
  let base = "";

  // If the name is primarily ASCII words, preserve hyphenated readable slug.
  const asciiOnly = clean
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 26);

  if (clean && !/[\u4e00-\u9fff]/.test(clean) && asciiOnly && /^[a-z0-9]/.test(asciiOnly)) {
    base = asciiOnly;
  } else {
    const primary = agentNamePinyinKeys(clean).primaryFull.replace(/[^a-z0-9]/g, "").slice(0, 26);
    if (primary && /^[a-z0-9]/.test(primary)) {
      base = primary;
    } else if (asciiOnly && /^[a-z0-9]/.test(asciiOnly)) {
      base = asciiOnly;
    }
  }

  if (!base) base = "agent";
  if (!takenSlugs || !takenSlugs.has(base)) return base;

  for (let i = 2; i < 999; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!takenSlugs.has(candidate)) return candidate;
  }
  return `${base.slice(0, 24)}-${Math.random().toString(36).slice(2, 8)}`;
}

const LEADING_COMMAND_ENVELOPE_RE = /^\[指令\s+\/[^\]]+\]\s*/u;
const LEADING_SLASH_COMMAND_RE = /^\/[a-z0-9_-]+(?:\s+|$)/i;
const LEADING_ADDRESS_INTRO_RE = /^(?:请|麻烦|让|叫|辛苦|please|ask)\s*(?=@)/iu;
const LEADING_MENTION_SEP_RE = /^(?:[\s、,，&+]+|\s*(?:和|与|及|and)\s+)+/iu;

/**
 * Extracts ONLY `@partner` mentions that directly address recipients at the very start
 * of a message (optionally after a leading slash command like `/review` or a single
 * polite addressing word immediately before `@`, e.g. `请 @A 和 @B ...`).
 *
 * Mentions appearing mid-sentence (e.g. "如果遇到 UI 问题可以找 @设计帮手") are
 * treated strictly as contextual references for the current speaker and are NOT
 * returned here, preventing unintended hijacking or parallel fan-out.
 */
export function extractLeadingMentionTokens(
  text: string,
  knownAgents?: readonly MentionableAgent[],
): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const sortedNames = knownAgents && knownAgents.length > 0
    ? [...knownAgents]
        .filter((a) => !a.archived && a.name.trim().length > 0)
        .map((a) => a.name.trim())
        .sort((a, b) => b.length - a.length)
    : [];

  const pushToken = (raw: string) => {
    const token = raw.trim();
    if (!token) return;
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(token);
    }
  };

  let i = 0;
  const skipWs = () => {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
  };

  skipWs();
  const envMatch = text.slice(i).match(LEADING_COMMAND_ENVELOPE_RE);
  if (envMatch) {
    i += envMatch[0].length;
    skipWs();
  } else {
    const slashMatch = text.slice(i).match(LEADING_SLASH_COMMAND_RE);
    if (slashMatch) {
      i += slashMatch[0].length;
      skipWs();
    }
  }

  const introMatch = text.slice(i).match(LEADING_ADDRESS_INTRO_RE);
  if (introMatch) {
    i += introMatch[0].length;
  }

  while (i < text.length) {
    if (tokens.length > 0) {
      const sepMatch = text.slice(i).match(LEADING_MENTION_SEP_RE);
      if (sepMatch) {
        i += sepMatch[0].length;
      } else {
        break;
      }
    } else {
      skipWs();
    }

    if (i >= text.length || text[i] !== "@") break;

    let matchedLength = 0;
    for (const name of sortedNames) {
      const end = i + 1 + name.length;
      if (end > text.length) continue;
      const slice = text.slice(i + 1, end);
      if (slice.toLowerCase() === name.toLowerCase() && isMentionRightBoundary(text, end, slice)) {
        pushToken(slice);
        matchedLength = name.length;
        break;
      }
    }
    if (matchedLength > 0) {
      i += 1 + matchedLength;
      continue;
    }

    const singleMatch = text.slice(i + 1).match(MENTION_SINGLE_TOKEN_RE);
    if (singleMatch?.[1]) {
      pushToken(singleMatch[1]);
      i += 1 + singleMatch[1].length;
      continue;
    }
    break;
  }

  return tokens;
}

export function extractMentionTokens(
  text: string,
  knownAgents?: readonly MentionableAgent[],
): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const sortedNames = knownAgents && knownAgents.length > 0
    ? [...knownAgents]
        .filter((a) => !a.archived && a.name.trim().length > 0)
        .map((a) => a.name.trim())
        .sort((a, b) => b.length - a.length)
    : [];

  const pushToken = (raw: string) => {
    const token = raw.trim();
    if (!token) return;
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(token);
    }
  };

  let i = 0;
  while (i < text.length) {
    const atIndex = text.indexOf("@", i);
    if (atIndex < 0) break;
    if (!isMentionLeftBoundary(text, atIndex)) {
      i = atIndex + 1;
      continue;
    }

    let matchedLength = 0;
    for (const name of sortedNames) {
      const end = atIndex + 1 + name.length;
      if (end > text.length) continue;
      const slice = text.slice(atIndex + 1, end);
      if (slice.toLowerCase() === name.toLowerCase() && isMentionRightBoundary(text, end, slice)) {
        pushToken(slice);
        matchedLength = name.length;
        break;
      }
    }
    if (matchedLength > 0) {
      i = atIndex + 1 + matchedLength;
      continue;
    }

    const singleMatch = text.slice(atIndex + 1).match(MENTION_SINGLE_TOKEN_RE);
    if (singleMatch?.[1]) {
      pushToken(singleMatch[1]);
      i = atIndex + 1 + singleMatch[1].length;
    } else {
      i = atIndex + 1;
    }
  }
  return tokens;
}

export function findTrailingMentionQuery(
  text: string,
  caretIndex: number = text.length,
): { query: string; start: number; end: number } | null {
  const before = text.slice(0, caretIndex);
  const match = before.match(TRAILING_MENTION_RE);
  if (!match) return null;
  const query = match[1] ?? "";
  const atIndex = before.length - query.length - 1;
  if (atIndex < 0 || before[atIndex] !== "@") return null;
  return { query, start: atIndex, end: caretIndex };
}

function normalizeCompact(text: string): string {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

export function matchAgentMentionQuery(agent: MentionableAgent, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 10;
  const compact = normalizeCompact(q);

  const nameLower = agent.name.trim().toLowerCase();
  const nameCompact = normalizeCompact(agent.name);
  const keys = agentNamePinyinKeys(agent.name);
  const slugLower = agent.slug.trim().toLowerCase();

  if (nameLower === q || nameCompact === compact) return 0;
  if (compact && (keys.full.includes(compact) || keys.initials.includes(compact))) return 1;
  if (nameLower.startsWith(q) || (compact && nameCompact.startsWith(compact))) return 2;
  if (compact && (keys.full.some((f) => f.startsWith(compact)) || keys.initials.some((i) => i.startsWith(compact)))) return 3;
  if (nameLower.includes(q) || (compact && nameCompact.includes(compact))) return 4;
  if (compact && (keys.full.some((f) => f.includes(compact)) || keys.initials.some((i) => i.includes(compact)))) return 5;

  const roleLower = (agent.roleTitle ?? "").trim().toLowerCase();
  if (roleLower) {
    if (roleLower.includes(q)) return 6;
    if (compact) {
      const roleKeys = agentNamePinyinKeys(roleLower);
      if (roleKeys.full.some((f) => f.startsWith(compact)) || roleKeys.initials.some((i) => i.startsWith(compact))) {
        return 6;
      }
    }
  }

  // Silent backward-compatible fallback on internal slug
  if (slugLower && (slugLower === q || slugLower.startsWith(q))) return 7;

  const descLower = (agent.description ?? "").trim().toLowerCase();
  if (q.length >= 2 && descLower.includes(q)) return 8;

  return Infinity;
}

export function resolveMentionToken<T extends MentionableAgent>(
  agents: readonly T[],
  rawToken: string,
): T | undefined {
  const token = rawToken.trim().toLowerCase();
  if (!token) return undefined;
  const compact = normalizeCompact(token);
  const active = agents.filter((a) => !a.archived);

  // 1. Exact display name
  const exactName = active.find((a) => {
    const n = a.name.trim().toLowerCase();
    return n === token || normalizeCompact(n) === compact;
  });
  if (exactName) return exactName;

  // 2. Exact full pinyin (e.g. muliaozhang, daguanjia, falvguwen)
  if (compact) {
    const exactFull = active.find((a) => agentNamePinyinKeys(a.name).full.includes(compact));
    if (exactFull) return exactFull;

    // 3. Exact pinyin initials (e.g. mlz, dgj, sxjgs)
    const exactInitials = active.find((a) => agentNamePinyinKeys(a.name).initials.includes(compact));
    if (exactInitials) return exactInitials;
  }

  // 4. Exact legacy/internal slug (backward compatibility)
  const exactSlug = active.find((a) => a.slug.trim().toLowerCase() === token);
  if (exactSlug) return exactSlug;

  // 5. Unambiguous prefix match on name or full pinyin (>= 2 chars)
  if (compact.length >= 2) {
    const prefixMatches = active.filter((a) => {
      const nameCompact = normalizeCompact(a.name);
      if (nameCompact.startsWith(compact)) return true;
      return agentNamePinyinKeys(a.name).full.some((f) => f.startsWith(compact));
    });
    if (prefixMatches.length === 1) return prefixMatches[0];
  }

  return undefined;
}

export function matchMentionTextInBody(agent: MentionableAgent, text: string): string | undefined {
  const tokens = extractMentionTokens(text, [agent]);
  for (const raw of tokens) {
    const token = raw.toLowerCase();
    const compact = normalizeCompact(token);
    const nameLower = agent.name.trim().toLowerCase();
    const keys = agentNamePinyinKeys(agent.name);
    if (
      nameLower === token
      || (compact && normalizeCompact(nameLower) === compact)
      || (compact && keys.full.includes(compact))
      || (compact && keys.initials.includes(compact))
      || agent.slug.trim().toLowerCase() === token
    ) {
      return `@${raw}`;
    }
  }
  return undefined;
}

export function agentMonogram(name: string): string {
  const clean = name.trim();
  if (!clean) return "AI";
  const words = clean.split(/[\s/_-]+/).filter(Boolean);
  const significant = words.filter((w) => !/^(?:of|the|and|for|to|in|on|at)$/i.test(w));
  const picked = significant.length >= 2 ? significant : words;
  if (picked.length >= 2 && /^[a-z0-9]/i.test(picked[0]!) && /^[a-z0-9]/i.test(picked[1]!)) {
    return `${picked[0]![0]}${picked[1]![0]}`.toUpperCase();
  }
  const first = [...clean][0] ?? "A";
  if (/^[a-z0-9]$/i.test(first)) {
    const letters = clean.replace(/[^a-z0-9]/gi, "").slice(0, 2);
    return (letters || first).toUpperCase();
  }
  return first;
}
