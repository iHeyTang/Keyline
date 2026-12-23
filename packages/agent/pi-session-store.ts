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

export interface PersistedPiTurn {
  user: UserMessage;
  assistant: AssistantMessage;
  bytes: number;
  outputs: [string, string][];
}

interface PersistedSessionFile {
  version: 1;
  sessionId: string;
  scope: string;
  updatedAt: number;
  turns: PersistedPiTurn[];
}

const MAX_DISK_SESSIONS = 32;
const MAX_DISK_FILE_BYTES = 128 * 1024;

function sessionFileName(sessionId: string): string {
  return `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`;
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
): PersistedPiTurn[] | undefined {
  if (!dir || !sessionId) return undefined;
  const filePath = join(dir, sessionFileName(sessionId));
  try {
    if (!existsSync(filePath)) return undefined;
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DISK_FILE_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedSessionFile>;
    if (
      parsed.version !== 1
      || parsed.sessionId !== sessionId
      || parsed.scope !== expectedScope
      || !Array.isArray(parsed.turns)
    ) {
      return undefined;
    }
    const turns = parsed.turns.filter(isValidTurn);
    return turns.length > 0 ? turns : undefined;
  } catch {
    return undefined;
  }
}

export function savePersistedPiSession(
  dir: string | undefined,
  sessionId: string,
  scope: string,
  turns: readonly PersistedPiTurn[],
): void {
  if (!dir || !sessionId || turns.length === 0) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedSessionFile = {
      version: 1,
      sessionId,
      scope,
      updatedAt: Date.now(),
      turns: [...turns],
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
