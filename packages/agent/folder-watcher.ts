import { lstatSync, opendirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { FolderWatcher } from "./protocol.ts";
import { SharedTriggerRuntime } from "./triggers/runtime.ts";

const FOLDER_WATCHER_FILE_PREFIX = "folder-watcher";

export interface DetectedWatcherFile {
  watcher: FolderWatcher;
  filePath: string;
  fileName: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
  signature: string;
}

const IGNORED_PREFIXES = [".", "~$"];
const IGNORED_SUFFIXES = [".tmp", ".part", ".crdownload", ".download", ".partial"];
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "target", ".worktrees", ".next", "__pycache__"]);
const MAX_RECURSIVE_DEPTH = 6;
const MAX_SCAN_FILES = 2_000;
const DEBOUNCE_MS = 1_400;
const POLL_INTERVAL_MS = 12_000;

export function expandWatchFolderPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

export function shouldIgnoreWatchFileName(name: string): boolean {
  if (!name || name === ".DS_Store") return true;
  const base = basename(name);
  if (!base || base === ".DS_Store") return true;
  if (IGNORED_PREFIXES.some((p) => base.startsWith(p))) return true;
  const lower = base.toLowerCase();
  return IGNORED_SUFFIXES.some((s) => lower.endsWith(s));
}

export function matchesWatcherExtensions(fileName: string, extensions: readonly string[]): boolean {
  if (!extensions || extensions.length === 0) return true;
  const ext = extname(fileName).toLowerCase();
  if (!ext) return false;
  return extensions.some((item) => {
    const clean = item.trim().toLowerCase();
    if (!clean) return false;
    return (clean.startsWith(".") ? clean : `.${clean}`) === ext;
  });
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

export function matchesWatcherGlob(relativePath: string, fileName: string, globPattern?: string): boolean {
  const raw = globPattern?.trim();
  if (!raw) return true;
  const normalizedRel = relativePath.replace(/\\/g, "/");
  const patterns = raw.split(/[,，\n]+/).map((p) => p.trim()).filter(Boolean);
  let included = false;
  let hasPositive = false;
  for (const item of patterns) {
    // Keep literal !names working. Only the reserved prefix denotes an exclusion.
    const exclude = item.startsWith("!exclude:") && item.length > "!exclude:".length;
    const pattern = (exclude ? item.slice("!exclude:".length) : item).replace(/\\/g, "/");
    if (!exclude) hasPositive = true;
    const re = globToRegExp(pattern);
    if (re.test(normalizedRel) || (!pattern.includes("/") && re.test(fileName))) {
      if (exclude) return false;
      included = true;
    }
  }
  return !hasPositive || included;
}

type WatchFilter = Pick<FolderWatcher, "extensions" | "recursive" | "globPattern">;
type WatchSource = WatchFilter & Pick<FolderWatcher, "folderPath">;
type Candidate = Omit<DetectedWatcherFile, "watcher"> & { ctimeMs: number };

/** Shared by native events, polling, and the read-only editor preview. */
export function matchesWatcherFile(rule: WatchFilter, relativePath: string): boolean {
  const rel = relativePath.replace(/\\/g, "/");
  const segments = rel.split("/");
  if ((!rule.recursive && segments.length > 1) || segments.length > MAX_RECURSIVE_DEPTH + 1) return false;
  if (segments.some(s => !s || s.startsWith(".") || IGNORED_DIRS.has(s))) return false;
  const fileName = segments.at(-1)!;
  return !shouldIgnoreWatchFileName(fileName) && matchesWatcherExtensions(fileName, rule.extensions)
    && matchesWatcherGlob(rel, fileName, rule.globPattern);
}

function candidate(rule: WatchFilter, dir: string, relativePath: string): Candidate | undefined {
  if (!matchesWatcherFile(rule, relativePath)) return;
  const filePath = join(dir, relativePath);
  // A path returned by fs.watch can be delayed. Recheck all components so a
  // directory replaced by a symlink during the debounce cannot escape the root.
  let parent = dir;
  for (const part of relativePath.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) return;
  }
  const st = lstatSync(filePath);
  if (!st.isFile() || !st.size) return;
  return {
    filePath, fileName: basename(relativePath), relativePath, size: st.size, mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs, signature: relativePath + ":" + st.size + ":" + st.mtimeMs,
  };
}

function visitCandidates(rule: WatchFilter, root: string, visit: (file: Candidate) => void) {
  let scanned = 0, limited = false;
  function walk(dir: string, prefix: string, depth: number) {
    const entries = opendirSync(dir);
    try {
      for (let entry; (entry = entries.readSync());) {
        if (scanned >= MAX_SCAN_FILES) { limited = true; break; }
        const name = entry.name;
        if (entry.isSymbolicLink() || name.startsWith(".") || IGNORED_DIRS.has(name)) continue;
        const rel = prefix + name;
        if (entry.isDirectory()) {
          if (!rule.recursive || depth >= MAX_RECURSIVE_DEPTH) continue;
          try { walk(join(dir, name), rel + "/", depth + 1); }
          catch { limited = true; }
        } else if (entry.isFile() && !shouldIgnoreWatchFileName(name)) {
          scanned++;
          let file: Candidate | undefined;
          try { file = candidate(rule, root, rel); }
          catch { limited = true; }
          if (file) visit(file);
        }
      }
    } finally {
      entries.closeSync();
    }
  }
  walk(root, "", 0);
  return { scanned, limited };
}

/** Reads names and metadata only. No processed markers, tools, or tasks. */
export function previewWatcherFiles(rule: WatchSource, limit = 6, previous?: WatchFilter) {
  const examples: string[] = [];
  let matched = 0;
  try {
    const excluded: string[] = [];
    const scanRule = previous ? {extensions:[],recursive:!!(rule.recursive || previous.recursive)} : rule;
    const scan = visitCandidates(scanRule, expandWatchFolderPath(rule.folderPath), file => {
      if (previous && !matchesWatcherFile(rule,file.relativePath)) {
        if (excluded.length < Math.min(limit,20) && matchesWatcherFile(previous,file.relativePath))
          excluded.push(file.relativePath);
        return;
      }
      matched++;
      if (examples.length < Math.min(limit, 20)) examples.push(file.relativePath);
    });
    return { ...scan, matched, examples, ...(excluded.length ? {excluded} : {}) };
  } catch {
    throw new Error("无法读取监听目录，请确认文件夹存在且有访问权限。");
  }
}

interface Binding {
  key: string;
  dir: string;
  attached: boolean;
  pending: Map<string, NodeJS.Timeout>;
  // The SQLite deduplication ring contains only the last 300 signatures.
  // Keep a full baseline for the active scan window, rebuilt on every rebind.
  seen: Map<string, string>;
  startedAt: number;
  partial: boolean;
}

interface WatcherCallbacks {
  triggerRuntime?: SharedTriggerRuntime;
  listEnabled: () => FolderWatcher[];
  isProcessed: (watcherId: string, signature: string) => boolean;
  markProcessed: (watcherId: string, signature: string, fileName: string, countIncrement: boolean) => void;
  isIgnored?: (event: DetectedWatcherFile) => boolean;
  onNewFile: (event: DetectedWatcherFile) => void;
}

export class FolderWatcherService {
  private readonly callbacks: WatcherCallbacks;
  private readonly triggerRuntime: SharedTriggerRuntime;
  private readonly ownsTriggerRuntime: boolean;
  private readonly bindings = new Map<string, Binding>();
  private unsubscribePeriodicTick?: () => void;
  private closed = false;

  constructor(callbacks: WatcherCallbacks) {
    this.callbacks = callbacks;
    this.ownsTriggerRuntime = !callbacks.triggerRuntime;
    this.triggerRuntime = callbacks.triggerRuntime ?? new SharedTriggerRuntime();
  }

  start() {
    if (this.closed) return;
    this.sync();
    if (!this.unsubscribePeriodicTick) {
      this.unsubscribePeriodicTick = this.triggerRuntime.registerPeriodicJob({
        id: "folder_watchers",
        intervalMs: POLL_INTERVAL_MS,
        onTick: () => {
          if (!this.closed) this.reconcile(true);
        },
      });
    }
  }

  sync() {
    if (!this.closed) this.reconcile(false);
  }

  private reconcile(scan: boolean) {
    const enabled = this.callbacks.listEnabled();
    const active = new Set(enabled.map(w => w.id));
    for (const id of [...this.bindings.keys()]) {
      if (!active.has(id)) this.detach(id);
    }
    for (const rule of enabled) {
      const binding = this.bind(rule);
      if (binding && scan) this.scan(rule, binding);
    }
  }

  private detach(id: string) {
    const binding = this.bindings.get(id);
    if (!binding) return;
    this.bindings.delete(id);
    for (const timer of binding.pending.values()) clearTimeout(timer);
    binding.pending.clear();
    binding.attached = false;
    this.triggerRuntime.unsubscribeFile(FOLDER_WATCHER_FILE_PREFIX, id);
  }

  private bind(rule: FolderWatcher) {
    const dir = expandWatchFolderPath(rule.folderPath);
    let key: string;
    try {
      const st = statSync(dir, { bigint: true });
      if (!st.isDirectory()) { this.detach(rule.id); return; }
      key = JSON.stringify([dir, String(st.dev), String(st.ino), rule.createdAt, rule.orgId, rule.projectId,
        !!rule.recursive, rule.globPattern?.trim(), [...rule.extensions].sort()]);
    } catch {
      this.detach(rule.id);
      return;
    }
    let binding = this.bindings.get(rule.id);
    if (binding?.key !== key) {
      this.detach(rule.id);
      const fresh: Binding = { key, dir, attached: false, pending: new Map(), seen: new Map(), startedAt: Date.now(), partial: false };
      // Rebinding (including resume and filter widening) always starts from
      // what exists now. Reading the baseline never increments trigger counts.
      try {
        const { limited } = visitCandidates(rule, dir, file => fresh.seen.set(file.relativePath, file.signature));
        fresh.partial = limited;
      } catch { return; } // Retry the baseline on the next poll when the folder is readable.
      this.bindings.set(rule.id, fresh);
      binding = fresh;
    }
    if (!binding.attached) this.attach(rule, binding);
    return binding;
  }

  private attach(rule: FolderWatcher, binding: Binding) {
    const id = rule.id;
    binding.attached = this.triggerRuntime.subscribeFile(FOLDER_WATCHER_FILE_PREFIX, {
      id,
      targetPath: binding.dir,
      recursive: Boolean(rule.recursive),
      onRawEvent: (_eventType, name) => {
        if (this.closed || this.bindings.get(id) !== binding) return;
        const rel = name?.replace(/\\/g, "/") || "";
        if (rel && !matchesWatcherFile(rule, rel)) return;
        clearTimeout(binding.pending.get(rel));
        const timer = setTimeout(() => {
          binding.pending.delete(rel);
          if (this.closed || this.bindings.get(id) !== binding) return;
          const current = this.callbacks.listEnabled().find(w => w.id === id);
          if (!current) { this.detach(id); return; }
          if (this.bind(current) !== binding) return;
          if (!rel) { this.scan(current, binding); return; }
          try {
            const file = candidate(current, binding.dir, rel);
            if (file) this.inspect(current, binding, file);
          } catch { /* a transient file can disappear before the timer fires */ }
        }, DEBOUNCE_MS);
        timer.unref?.();
        binding.pending.set(rel, timer);
      },
      onError: () => {
        if (this.bindings.get(id) === binding) {
          binding.attached = false;
        }
      },
    });
  }

  scanWatcherNow(watcherId: string): number {
    if (this.closed) return 0;
    const rule = this.callbacks.listEnabled().find(w => w.id === watcherId);
    if (!rule) { this.detach(watcherId); return 0; }
    const binding = this.bind(rule);
    return binding ? this.scan(rule, binding) : 0;
  }

  private scan(rule: FolderWatcher, binding: Binding): number {
    let triggered = 0;
    const seen = new Map<string, string>();
    try {
      const { limited } = visitCandidates(rule, binding.dir, file => {
        try {
          if (this.inspect(rule, binding, file)) triggered++;
          seen.set(file.relativePath, file.signature);
        } catch { /* a single callback must not block the remaining files */ }
      });
      binding.partial ||= limited;
      // A busy downloads folder can cycle through many thousands of paths.
      // Keep the live scan window instead of all names seen since startup.
      binding.seen = seen;
    } catch { this.detach(rule.id); }
    return triggered;
  }

  private inspect(rule: FolderWatcher, binding: Binding, file: Candidate): boolean {
    const { relativePath, signature, ctimeMs, ...metadata } = file;
    if (this.bindings.get(rule.id) !== binding || binding.seen.get(relativePath) === signature) return false;
    // An older file just outside a truncated initial scan is not a new arrival.
    const preexisting = binding.partial && !binding.seen.has(relativePath)
      && Math.max(ctimeMs, file.mtimeMs) < binding.startedAt;
    const known = preexisting || this.callbacks.isProcessed(rule.id, signature);
    const event = { watcher: rule, ...metadata, signature, relativePath };
    const ignored = !known && !!this.callbacks.isIgnored?.(event);
    if (!known) this.callbacks.markProcessed(rule.id, signature, relativePath, !ignored);
    binding.seen.set(relativePath, signature);
    if (known || ignored) return false;
    this.callbacks.onNewFile(event);
    return true;
  }

  close() {
    this.closed = true;
    this.unsubscribePeriodicTick?.();
    this.unsubscribePeriodicTick = undefined;
    for (const id of [...this.bindings.keys()]) this.detach(id);
    this.triggerRuntime.unsubscribeFilePrefix(FOLDER_WATCHER_FILE_PREFIX);
    if (this.ownsTriggerRuntime) {
      this.triggerRuntime.stop();
    }
  }
}
