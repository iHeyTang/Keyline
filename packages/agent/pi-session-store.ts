import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import { boundText } from "./protocol.ts";

export interface PersistedPiTurn {
  user: UserMessage;
  assistant: AssistantMessage;
  bytes: number;
  outputs: [string, string][];
  /** Compact 1-line sanitized tool action takeaways for cross-turn continuity. */
  toolTakeaways?: string[];
}

export interface PersistedPiSessionData {
  turns: PersistedPiTurn[];
  /** Deterministic rolling summary folded from evicted older turns. */
  summary?: string;
  /** Monotonically ordered non-base tools discovered/activated in this session. */
  discoveredTools?: string[];
}

interface PersistedSessionFile {
  version: 1 | 2;
  sessionId: string;
  scope: string;
  updatedAt: number;
  turns: PersistedPiTurn[];
  summary?: string;
  discoveredTools?: string[];
}

const MAX_DISK_SESSIONS = 32;
const MAX_DISK_FILE_BYTES = 256 * 1024;
export const MAX_SESSION_SUMMARY_BYTES = 6_000;
export const ROLLING_SUMMARY_HEADER = "[较早对话摘要（已自动折叠更早轮次，保留关键意图、结论与操作线索）]";
const FILE_PATH_RE = /(?:^|[\s`'("“‘])((?:[\w@.-]+\/)+[\w.-]+\.[a-zA-Z0-9]{1,8})\b/g;

function sessionFileName(sessionId: string): string {
  return `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`;
}

function collapseOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractAssistantText(assistant: AssistantMessage): string {
  return assistant.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function extractPathHints(text: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  FILE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_PATH_RE.exec(text)) !== null) {
    const candidate = match[1]?.trim();
    if (!candidate || candidate.length > 120 || /^https?:\/\//i.test(candidate)) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    paths.push(candidate);
    if (paths.length >= 4) break;
  }
  return paths;
}

function summarizeEvictedTurn(turn: PersistedPiTurn): string | undefined {
  const rawUser = typeof turn.user.content === "string" ? turn.user.content : "";
  const rawAnswer = extractAssistantText(turn.assistant);
  if (CREDENTIAL_IN_MEMORY.test(rawUser) || CREDENTIAL_IN_MEMORY.test(rawAnswer)) return undefined;

  const userSummary = boundText(collapseOneLine(rawUser), 140);
  const answerSummary = boundText(collapseOneLine(rawAnswer), 180);
  const artifacts: string[] = [];
  const seen = new Set<string>();
  const pushItem = (value: string) => {
    const clean = collapseOneLine(value);
    if (!clean || CREDENTIAL_IN_MEMORY.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    artifacts.push(boundText(clean, 80));
  };

  for (const item of (turn.toolTakeaways ?? []).slice(0, 4)) pushItem(item);
  for (const [, fileName] of (turn.outputs ?? []).slice(0, 4)) pushItem(`产出:${fileName}`);
  for (const p of extractPathHints(`${rawUser}\n${rawAnswer}`)) {
    if (artifacts.length >= 6) break;
    pushItem(p);
  }

  const parts: string[] = [];
  if (userSummary) parts.push(`用户：${userSummary}`);
  if (answerSummary) parts.push(`结论：${answerSummary}`);
  if (artifacts.length > 0) parts.push(`操作/文件：${artifacts.join("，")}`);
  if (parts.length === 0) return undefined;
  const line = `- ${parts.join("｜")}`;
  return CREDENTIAL_IN_MEMORY.test(line) ? undefined : line;
}

/**
 * Deterministically folds evicted older turns into a compact rolling summary
 * without making an extra LLM call. Preserves user intents, conclusions, and
 * touched files/tools within `maxBytes`, dropping the oldest summary entries first.
 */
export function foldEvictedTurnsIntoSummary(
  existingSummary: string | undefined,
  evictedTurns: readonly PersistedPiTurn[],
  maxBytes = MAX_SESSION_SUMMARY_BYTES,
): string | undefined {
  const entries: string[] = [];
  if (existingSummary) {
    for (const line of existingSummary.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- ") && !CREDENTIAL_IN_MEMORY.test(trimmed)) {
        entries.push(trimmed);
      }
    }
  }
  for (const turn of evictedTurns) {
    const entry = summarizeEvictedTurn(turn);
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return undefined;

  const headerBytes = Buffer.byteLength(`${ROLLING_SUMMARY_HEADER}\n`);
  const budget = Math.max(256, maxBytes - headerBytes);
  const kept: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const entryBytes = Buffer.byteLength(entry) + (kept.length > 0 ? 1 : 0);
    if (used + entryBytes > budget) {
      if (kept.length === 0) {
        kept.push(boundText(entry, budget));
      }
      break;
    }
    kept.push(entry);
    used += entryBytes;
  }
  kept.reverse();
  return `${ROLLING_SUMMARY_HEADER}\n${kept.join("\n")}`;
}

function sanitizeToolTakeaways(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = collapseOneLine(item);
    if (!clean || clean.length > 200 || CREDENTIAL_IN_MEMORY.test(clean)) continue;
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeDiscoveredTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : undefined;
}

function isValidTurn(raw: unknown): raw is PersistedPiTurn {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const turn = raw as Record<string, unknown>;
  const user = turn.user as Record<string, unknown> | undefined;
  const assistant = turn.assistant as Record<string, unknown> | undefined;
  if (!user || user.role !== "user" || typeof user.content !== "string") return false;
  if (!assistant || assistant.role !== "assistant" || !Array.isArray(assistant.content)) return false;
  if (typeof turn.bytes !== "number" || !Number.isFinite(turn.bytes) || turn.bytes < 0) return false;
  if (!Array.isArray(turn.outputs)) return false;
  const assistantText = assistant.content
    .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
    .map((b) => b.text)
    .join("");
  if (CREDENTIAL_IN_MEMORY.test(user.content) || CREDENTIAL_IN_MEMORY.test(assistantText)) return false;
  return true;
}

export function loadPersistedPiSession(
  dir: string | undefined,
  sessionId: string,
  expectedScope: string,
): PersistedPiSessionData | undefined {
  if (!dir || !sessionId) return undefined;
  const filePath = join(dir, sessionFileName(sessionId));
  try {
    if (!existsSync(filePath)) return undefined;
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DISK_FILE_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedSessionFile>;
    if (
      (parsed.version !== 1 && parsed.version !== 2)
      || parsed.sessionId !== sessionId
      || parsed.scope !== expectedScope
      || !Array.isArray(parsed.turns)
    ) {
      return undefined;
    }
    const turns = parsed.turns
      .filter(isValidTurn)
      .map((turn) => {
        const takeaways = sanitizeToolTakeaways(turn.toolTakeaways);
        return takeaways ? { ...turn, toolTakeaways: takeaways } : { user: turn.user, assistant: turn.assistant, bytes: turn.bytes, outputs: turn.outputs };
      });
    const summary = typeof parsed.summary === "string"
      && parsed.summary.trim().length > 0
      && Buffer.byteLength(parsed.summary) <= MAX_SESSION_SUMMARY_BYTES + 256
      && !CREDENTIAL_IN_MEMORY.test(parsed.summary)
      ? parsed.summary
      : undefined;
    const discoveredTools = sanitizeDiscoveredTools(parsed.discoveredTools);
    if (turns.length === 0 && !summary) return undefined;
    return {
      turns,
      ...(summary ? { summary } : {}),
      ...(discoveredTools ? { discoveredTools } : {}),
    };
  } catch {
    return undefined;
  }
}

export function savePersistedPiSession(
  dir: string | undefined,
  sessionId: string,
  scope: string,
  data: readonly PersistedPiTurn[] | PersistedPiSessionData,
): void {
  const normalized: PersistedPiSessionData = Array.isArray(data)
    ? { turns: [...data] }
    : (data as PersistedPiSessionData);
  if (!dir || !sessionId || (normalized.turns.length === 0 && !normalized.summary)) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeSummary = normalized.summary && !CREDENTIAL_IN_MEMORY.test(normalized.summary)
      ? boundText(normalized.summary, MAX_SESSION_SUMMARY_BYTES + 256)
      : undefined;
    const safeDiscovered = sanitizeDiscoveredTools(normalized.discoveredTools);
    const payload: PersistedSessionFile = {
      version: 2,
      sessionId,
      scope,
      updatedAt: Date.now(),
      turns: [...normalized.turns],
      ...(safeSummary ? { summary: safeSummary } : {}),
      ...(safeDiscovered ? { discoveredTools: safeDiscovered } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized) > MAX_DISK_FILE_BYTES) return;
    const target = join(dir, sessionFileName(sessionId));
    const tmp = join(dir, `.tmp-${randomUUID().slice(0, 12)}.json`);
    writeFileSync(tmp, serialized, { flag: "wx", mode: 0o600 });
    try {
      renameSync(tmp, target);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
    pruneOldSessions(dir);
  } catch {
    // Session disk persistence is best-effort and must never fail a completed turn.
  }
}

function pruneOldSessions(dir: string): void {
  try {
    const entries = readdirSync(dir)
      .filter((name) => /^[a-f0-9]{32}\.json$/.test(name))
      .map((name) => {
        const full = join(dir, name);
        try {
          return { full, mtimeMs: statSync(full).mtimeMs };
        } catch {
          return { full, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(MAX_DISK_SESSIONS)) {
      try { rmSync(stale.full, { force: true }); } catch { /* ignore */ }
    }
  } catch {
    // Ignore pruning errors
  }
}

export function clearPersistedPiSessions(dir: string | undefined): void {
  if (!dir) return;
  try {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (/^(?:[a-f0-9]{32}|\.tmp-[a-f0-9-]+)\.json$/.test(name)) {
        try { rmSync(join(dir, name), { force: true }); } catch { /* ignore */ }
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}
