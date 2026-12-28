import { isBrowserReference } from "../../packages/agent/browser/references.ts";
import type { ExecutionSafetyMode, MessageReference } from "../../packages/agent/protocol.ts";
import { isExecutionSafetyMode } from "../shared/execution-safety-modes.ts";
import { tr } from "../shared/i18n.ts";
import {
  emptyAgentDraft,
  type AgentDraft,
  type AgentDraftAttachment,
  type AgentDraftCommand,
  type AgentDraftContextRef,
  type AgentDraftQuote,
  type AgentDraftSkillRef,
} from "./agent-draft.ts";
import {
  extractNormalizedSelectionText,
  MAX_DRAFT_QUOTES,
} from "../shared/conversation-selection-quote.ts";

export interface DraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedNewTaskMeta {
  assigneeId?: string;
  projectId?: string;
  safetyOverride?: ExecutionSafetyMode | null;
  updatedAt: number;
}

interface SerializedDraftAttachment {
  id: string;
  name: string;
  type?: string;
  size?: number;
  artifactId: string;
}

interface SerializedAgentDraft {
  text: string;
  attachments?: SerializedDraftAttachment[];
  replyTo?: MessageReference;
  task?: { id: string; title: string };
  command?: AgentDraftCommand;
  skills?: AgentDraftSkillRef[];
  contextRefs?: AgentDraftContextRef[];
  quotes?: AgentDraftQuote[];
}

interface PersistedDraftRecord {
  draft: SerializedAgentDraft;
  updatedAt: number;
}

interface PersistedDraftEnvelope {
  version: 1;
  entries: Record<string, PersistedDraftRecord>;
}

export interface ComposerDraftCacheOptions {
  storage?: DraftStorageLike | null;
  storageKey?: string;
  metaStorageKey?: string;
  debounceMs?: number;
  maxEntries?: number;
  maxAgeMs?: number;
  now?: () => number;
}

export interface ComposerDraftCache {
  get(key: string): AgentDraft;
  hasNonEmpty(key: string): boolean;
  set(key: string, draft: AgentDraft, options?: { immediate?: boolean }): AgentDraft;
  update(
    key: string,
    updater: AgentDraft | ((prev: AgentDraft) => AgentDraft),
    options?: { immediate?: boolean },
  ): AgentDraft;
  clear(key: string): void;
  clearIfRequestMatches(key: string, requestId: string): boolean;
  subscribe(key: string, listener: () => void): () => void;
  flush(): void;
  loadNewTaskMeta(): PersistedNewTaskMeta | null;
  saveNewTaskMeta(meta: Omit<PersistedNewTaskMeta, "updatedAt">): void;
  clearNewTaskMeta(): void;
}

const DEFAULT_STORAGE_KEY = "keyline.composer.drafts.v1";
const DEFAULT_META_STORAGE_KEY = "keyline.composer.newTaskMeta.v1";
const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_ENTRIES = 80;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_DRAFT_TEXT_LENGTH = 200_000;
const PROTECTED_KEYS = new Set(["new-task", "new-micro-tool"]);

export function partnerDraftKey(channelId: string): string {
  return `partner:${channelId.trim()}`;
}

export function matterDraftKey(matterId: string): string {
  return `matter:${matterId.trim()}`;
}

export function newTaskDraftKey(intent: "task" | "micro_tool" = "task"): string {
  return intent === "micro_tool" ? "new-micro-tool" : "new-task";
}

export function isAgentDraftEmpty(draft: AgentDraft | null | undefined): boolean {
  if (!draft) return true;
  if (draft.text.trim().length > 0) return false;
  if (draft.attachments.length > 0) return false;
  if (draft.command) return false;
  if (draft.replyTo) return false;
  if (draft.task) return false;
  if (draft.skills && draft.skills.length > 0) return false;
  if (draft.contextRefs && draft.contextRefs.length > 0) return false;
  if (draft.quotes && draft.quotes.length > 0) return false;
  return true;
}

function defaultStorage(): DraftStorageLike | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function sanitizeSerializedAttachments(
  attachments: readonly AgentDraftAttachment[],
): SerializedDraftAttachment[] {
  const result: SerializedDraftAttachment[] = [];
  for (const item of attachments) {
    // Only artifactId-backed attachments survive an app restart; local File and
    // ephemeral Rust contextId grants stay in the in-memory session cache only.
    if (typeof item.artifactId !== "string" || !item.artifactId.trim()) continue;
    result.push({
      id: item.id,
      name: item.name,
      ...(item.type ? { type: item.type } : {}),
      ...(typeof item.size === "number" && Number.isFinite(item.size) ? { size: item.size } : {}),
      artifactId: item.artifactId,
    });
  }
  return result;
}

function serializeDraftForStorage(draft: AgentDraft): SerializedAgentDraft | null {
  const text = draft.text.length > MAX_DRAFT_TEXT_LENGTH
    ? draft.text.slice(0, MAX_DRAFT_TEXT_LENGTH)
    : draft.text;
  const attachments = sanitizeSerializedAttachments(draft.attachments);
  const skills = draft.skills?.length ? draft.skills : undefined;
  const contextRefs = draft.contextRefs?.length ? draft.contextRefs : undefined;
  const quotes = draft.quotes?.length ? draft.quotes.slice(-MAX_DRAFT_QUOTES) : undefined;

  const hasPersistedContent =
    text.trim().length > 0
    || attachments.length > 0
    || Boolean(draft.command)
    || Boolean(draft.replyTo)
    || Boolean(draft.task)
    || Boolean(skills)
    || Boolean(contextRefs)
    || Boolean(quotes);

  if (!hasPersistedContent) return null;

  return {
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
    ...(draft.task ? { task: draft.task } : {}),
    ...(draft.command ? { command: draft.command } : {}),
    ...(skills ? { skills } : {}),
    ...(contextRefs ? { contextRefs } : {}),
    ...(quotes ? { quotes } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deserializeDraftFromStorage(raw: unknown): AgentDraft | null {
  if (!isPlainObject(raw)) return null;
  const text = typeof raw.text === "string"
    ? raw.text.slice(0, MAX_DRAFT_TEXT_LENGTH)
    : "";

  const attachments: AgentDraftAttachment[] = [];
  if (Array.isArray(raw.attachments)) {
    for (const item of raw.attachments) {
      if (!isPlainObject(item)) continue;
      if (typeof item.artifactId !== "string" || !item.artifactId.trim()) continue;
      const id = typeof item.id === "string" && item.id.trim() ? item.id : item.artifactId;
      const name = typeof item.name === "string" && item.name.trim() ? item.name : tr("附件", "Attachment");
      attachments.push({
        id,
        name,
        ...(typeof item.type === "string" && item.type ? { type: item.type } : {}),
        ...(typeof item.size === "number" && Number.isFinite(item.size) ? { size: item.size } : {}),
        artifactId: item.artifactId,
      });
    }
  }

  let command: AgentDraftCommand | undefined;
  if (isPlainObject(raw.command) && typeof raw.command.id === "string" && typeof raw.command.label === "string" && typeof raw.command.title === "string") {
    command = {
      id: raw.command.id as AgentDraftCommand["id"],
      label: raw.command.label,
      title: raw.command.title,
      ...(typeof raw.command.placeholderHint === "string" ? { placeholderHint: raw.command.placeholderHint } : {}),
      ...(typeof raw.command.allowEmptyBody === "boolean" ? { allowEmptyBody: raw.command.allowEmptyBody } : {}),
    };
  }

  let skills: AgentDraftSkillRef[] | undefined;
  if (Array.isArray(raw.skills)) {
    const parsed: AgentDraftSkillRef[] = [];
    for (const s of raw.skills) {
      if (!isPlainObject(s) || typeof s.id !== "string" || typeof s.name !== "string") continue;
      parsed.push({
        id: s.id,
        name: s.name,
        ...(typeof s.description === "string" ? { description: s.description } : {}),
      });
    }
    if (parsed.length > 0) skills = parsed;
  }

  let contextRefs: AgentDraftContextRef[] | undefined;
  if (Array.isArray(raw.contextRefs)) {
    const parsed: AgentDraftContextRef[] = [];
    for (const ref of raw.contextRefs) {
      if (!isPlainObject(ref) || typeof ref.id !== "string" || typeof ref.label !== "string") continue;
      if (isBrowserReference(ref)) {
        const { id, label, source, host } = ref;
        parsed.push({ id, label, source, host, kind: "browser" });
        continue;
      }
      if (ref.kind !== "file" && ref.kind !== "dir" && ref.kind !== "doc") continue;
      parsed.push({
        id: ref.id,
        kind: ref.kind,
        label: ref.label,
        ...(typeof ref.path === "string" ? { path: ref.path } : {}),
        ...(typeof ref.docId === "string" ? { docId: ref.docId } : {}),
        ...(typeof ref.docKind === "string" ? { docKind: ref.docKind } : {}),
      });
    }
    if (parsed.length > 0) contextRefs = parsed;
  }

  let replyTo: MessageReference | undefined;
  if (isPlainObject(raw.replyTo) && typeof raw.replyTo.id === "string") {
    replyTo = raw.replyTo as unknown as MessageReference;
  }

  let task: { id: string; title: string } | undefined;
  if (isPlainObject(raw.task) && typeof raw.task.id === "string" && typeof raw.task.title === "string") {
    task = { id: raw.task.id, title: raw.task.title };
  }

  let quotes: AgentDraftQuote[] | undefined;
  if (Array.isArray(raw.quotes)) {
    const parsed: AgentDraftQuote[] = [];
    for (const item of raw.quotes) {
      if (!isPlainObject(item) || typeof item.text !== "string") continue;
      const cleanText = extractNormalizedSelectionText(item.text);
      if (!cleanText) continue;
      const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : crypto.randomUUID();
      const sourceLabel = typeof item.sourceLabel === "string" && item.sourceLabel.trim()
        ? item.sourceLabel.trim().slice(0, 80)
        : undefined;
      parsed.push({
        id,
        text: cleanText,
        ...(sourceLabel ? { sourceLabel } : {}),
        ...(item.includeSourceInPrompt === true ? { includeSourceInPrompt: true } : {}),
      });
      if (parsed.length >= MAX_DRAFT_QUOTES) break;
    }
    if (parsed.length > 0) quotes = parsed;
  }

  const restored: AgentDraft = {
    requestId: crypto.randomUUID(),
    text,
    attachments,
    ...(replyTo ? { replyTo } : {}),
    ...(task ? { task } : {}),
    ...(command ? { command } : {}),
    ...(skills ? { skills } : {}),
    ...(contextRefs ? { contextRefs } : {}),
    ...(quotes ? { quotes } : {}),
  };

  return isAgentDraftEmpty(restored) ? null : restored;
}

export function createComposerDraftCache(options?: ComposerDraftCacheOptions): ComposerDraftCache {
  const storage = options?.storage === undefined ? defaultStorage() : options.storage;
  const storageKey = options?.storageKey ?? DEFAULT_STORAGE_KEY;
  const metaStorageKey = options?.metaStorageKey ?? DEFAULT_META_STORAGE_KEY;
  const debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options?.now ?? (() => Date.now());

  const memoryDrafts = new Map<string, AgentDraft>();
  const stableEmptyByKey = new Map<string, AgentDraft>();
  const listenersByKey = new Map<string, Set<() => void>>();

  let persistedEntries: Record<string, PersistedDraftRecord> = {};
  let hydrated = false;
  let dirty = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const hydrate = () => {
    if (hydrated) return;
    hydrated = true;
    if (!storage) return;
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedDraftEnvelope>;
      if (!parsed || parsed.version !== 1 || !isPlainObject(parsed.entries)) return;
      const cutoff = now() - maxAgeMs;
      let prunedAny = false;
      for (const [key, rec] of Object.entries(parsed.entries)) {
        if (!key.trim() || !isPlainObject(rec)) {
          prunedAny = true;
          continue;
        }
        const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)
          ? rec.updatedAt
          : 0;
        if (updatedAt < cutoff) {
          prunedAny = true;
          continue;
        }
        const restored = deserializeDraftFromStorage(rec.draft);
        if (!restored) {
          prunedAny = true;
          continue;
        }
        const normalized = serializeDraftForStorage(restored);
        if (normalized) {
          persistedEntries[key] = { draft: normalized, updatedAt };
        }
      }
      if (prunedAny) {
        dirty = true;
        flush();
      }
    } catch {
      persistedEntries = {};
    }
  };

  const pruneEntries = (limit: number) => {
    const cutoff = now() - maxAgeMs;
    const kept: Array<[string, PersistedDraftRecord]> = [];
    for (const [key, rec] of Object.entries(persistedEntries)) {
      if (rec.updatedAt >= cutoff) {
        kept.push([key, rec]);
      }
    }
    if (kept.length > limit) {
      kept.sort((a, b) => {
        const aProt = PROTECTED_KEYS.has(a[0]) ? 1 : 0;
        const bProt = PROTECTED_KEYS.has(b[0]) ? 1 : 0;
        if (aProt !== bProt) return bProt - aProt;
        return b[1].updatedAt - a[1].updatedAt;
      });
      kept.length = limit;
    }
    const next: Record<string, PersistedDraftRecord> = {};
    for (const [key, rec] of kept) {
      next[key] = rec;
    }
    persistedEntries = next;
  };

  const flush = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!dirty || !storage) return;
    dirty = false;
    pruneEntries(maxEntries);
    const keys = Object.keys(persistedEntries);
    if (keys.length === 0) {
      try {
        storage.removeItem(storageKey);
      } catch { /* ignore */ }
      return;
    }
    const writeEnvelope = () => {
      const payload: PersistedDraftEnvelope = {
        version: 1,
        entries: persistedEntries,
      };
      storage.setItem(storageKey, JSON.stringify(payload));
    };
    try {
      writeEnvelope();
    } catch {
      // QuotaExceededError fallback: evict oldest half and retry once.
      pruneEntries(Math.max(4, Math.floor(keys.length / 2)));
      try {
        writeEnvelope();
      } catch { /* ignore */ }
    }
  };

  const scheduleFlush = (immediate = false) => {
    if (!storage) return;
    dirty = true;
    if (immediate || debounceMs <= 0) {
      flush();
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, debounceMs);
  };

  const notify = (key: string) => {
    const set = listenersByKey.get(key);
    if (!set) return;
    set.forEach((listener) => listener());
  };

  const get = (key: string): AgentDraft => {
    const normalizedKey = key.trim();
    if (!normalizedKey) return emptyAgentDraft();
    hydrate();
    const inMemory = memoryDrafts.get(normalizedKey);
    if (inMemory) return inMemory;

    const stored = persistedEntries[normalizedKey];
    if (stored) {
      const restored = deserializeDraftFromStorage(stored.draft);
      if (restored) {
        memoryDrafts.set(normalizedKey, restored);
        stableEmptyByKey.delete(normalizedKey);
        return restored;
      }
      delete persistedEntries[normalizedKey];
      scheduleFlush(true);
    }

    let empty = stableEmptyByKey.get(normalizedKey);
    if (!empty) {
      empty = emptyAgentDraft();
      stableEmptyByKey.set(normalizedKey, empty);
    }
    return empty;
  };

  const hasNonEmpty = (key: string): boolean => {
    const normalizedKey = key.trim();
    if (!normalizedKey) return false;
    return !isAgentDraftEmpty(get(normalizedKey));
  };

  const set = (
    key: string,
    draft: AgentDraft,
    setOptions?: { immediate?: boolean },
  ): AgentDraft => {
    const normalizedKey = key.trim();
    if (!normalizedKey) return draft;
    hydrate();

    if (isAgentDraftEmpty(draft)) {
      const hadMemory = memoryDrafts.delete(normalizedKey);
      const hadPersisted = normalizedKey in persistedEntries;
      if (hadPersisted) {
        delete persistedEntries[normalizedKey];
        scheduleFlush(true);
      }
      const nextEmpty = draft.text === "" && draft.attachments.length === 0 ? draft : emptyAgentDraft();
      const prevEmpty = stableEmptyByKey.get(normalizedKey);
      stableEmptyByKey.set(normalizedKey, nextEmpty);
      if (hadMemory || hadPersisted || prevEmpty !== nextEmpty) {
        notify(normalizedKey);
      }
      return nextEmpty;
    }

    const prev = memoryDrafts.get(normalizedKey);
    if (prev === draft) return draft;

    memoryDrafts.set(normalizedKey, draft);
    stableEmptyByKey.delete(normalizedKey);

    const serialized = serializeDraftForStorage(draft);
    if (serialized) {
      persistedEntries[normalizedKey] = {
        draft: serialized,
        updatedAt: now(),
      };
      scheduleFlush(Boolean(setOptions?.immediate));
    } else if (normalizedKey in persistedEntries) {
      delete persistedEntries[normalizedKey];
      scheduleFlush(true);
    }

    notify(normalizedKey);
    return draft;
  };

  const update = (
    key: string,
    updater: AgentDraft | ((prev: AgentDraft) => AgentDraft),
    updateOptions?: { immediate?: boolean },
  ): AgentDraft => {
    const prev = get(key);
    const resolved = typeof updater === "function" ? updater(prev) : updater;
    if (resolved === prev) return prev;
    return set(key, resolved, updateOptions);
  };

  const clear = (key: string) => {
    const normalizedKey = key.trim();
    if (!normalizedKey) return;
    hydrate();
    const hadMemory = memoryDrafts.delete(normalizedKey);
    const hadPersisted = normalizedKey in persistedEntries;
    if (hadPersisted) {
      delete persistedEntries[normalizedKey];
      scheduleFlush(true);
    }
    stableEmptyByKey.set(normalizedKey, emptyAgentDraft());
    if (hadMemory || hadPersisted) {
      notify(normalizedKey);
    }
  };

  const clearIfRequestMatches = (key: string, requestId: string): boolean => {
    const normalizedKey = key.trim();
    if (!normalizedKey || !requestId) return false;
    hydrate();
    const current = memoryDrafts.get(normalizedKey);
    if (!current || current.requestId !== requestId) return false;
    clear(normalizedKey);
    return true;
  };

  const subscribe = (key: string, listener: () => void): (() => void) => {
    const normalizedKey = key.trim();
    if (!normalizedKey) return () => {};
    let setForKey = listenersByKey.get(normalizedKey);
    if (!setForKey) {
      setForKey = new Set();
      listenersByKey.set(normalizedKey, setForKey);
    }
    setForKey.add(listener);
    return () => {
      const current = listenersByKey.get(normalizedKey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) listenersByKey.delete(normalizedKey);
    };
  };

  const loadNewTaskMeta = (): PersistedNewTaskMeta | null => {
    if (!storage) return null;
    try {
      const raw = storage.getItem(metaStorageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return null;
      const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : 0;
      if (updatedAt < now() - maxAgeMs) {
        storage.removeItem(metaStorageKey);
        return null;
      }
      const assigneeId = typeof parsed.assigneeId === "string" ? parsed.assigneeId : undefined;
      const projectId = typeof parsed.projectId === "string" ? parsed.projectId : undefined;
      const safetyOverride = parsed.safetyOverride === null
        ? null
        : isExecutionSafetyMode(parsed.safetyOverride)
          ? parsed.safetyOverride
          : undefined;
      return {
        ...(assigneeId !== undefined ? { assigneeId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(safetyOverride !== undefined ? { safetyOverride } : {}),
        updatedAt,
      };
    } catch {
      return null;
    }
  };

  const saveNewTaskMeta = (meta: Omit<PersistedNewTaskMeta, "updatedAt">) => {
    if (!storage) return;
    try {
      const payload: PersistedNewTaskMeta = {
        ...(meta.assigneeId !== undefined ? { assigneeId: meta.assigneeId } : {}),
        ...(meta.projectId !== undefined ? { projectId: meta.projectId } : {}),
        ...(meta.safetyOverride !== undefined ? { safetyOverride: meta.safetyOverride } : {}),
        updatedAt: now(),
      };
      storage.setItem(metaStorageKey, JSON.stringify(payload));
    } catch { /* ignore */ }
  };

  const clearNewTaskMeta = () => {
    if (!storage) return;
    try {
      storage.removeItem(metaStorageKey);
    } catch { /* ignore */ }
  };

  return {
    get,
    hasNonEmpty,
    set,
    update,
    clear,
    clearIfRequestMatches,
    subscribe,
    flush,
    loadNewTaskMeta,
    saveNewTaskMeta,
    clearNewTaskMeta,
  };
}

export let composerDraftCache = createComposerDraftCache();
let webDraftScope: string | undefined;

// Desktop web shares the native editor but can switch computers (including restored
// copies with identical task IDs). Never read another host's draft or assignment.
export function workspaceStorageKey(key: string): string {
  return webDraftScope ? key + ":" + webDraftScope : key;
}

export function selectWebDraftScope(userId: string, deviceId?: string): void {
  const scope = JSON.stringify([userId, deviceId]);
  if (scope === webDraftScope) return;
  composerDraftCache.flush();
  webDraftScope = scope;
  composerDraftCache = createComposerDraftCache({
    storageKey: workspaceStorageKey(DEFAULT_STORAGE_KEY),
    metaStorageKey: workspaceStorageKey(DEFAULT_META_STORAGE_KEY),
  });
}

if (typeof window !== "undefined") {
  const flushOnExit = () => {
    composerDraftCache.flush();
  };
  window.addEventListener("pagehide", flushOnExit);
  window.addEventListener("beforeunload", flushOnExit);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        composerDraftCache.flush();
      }
    });
  }
}
