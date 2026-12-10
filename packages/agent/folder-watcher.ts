import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { FolderWatcher } from "./protocol.ts";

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
  if (patterns.length === 0) return true;
  return patterns.some((pat) => {
    const re = globToRegExp(pat.replace(/\\/g, "/"));
    return re.test(normalizedRel) || (!pat.includes("/") && re.test(fileName));
  });
}

function collectWatchCandidateRelPaths(rootDir: string, recursive: boolean): string[] {
  const results: string[] = [];
  const walk = (currentDir: string, prefix: string, depth: number) => {
    if (results.length >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) return;
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!recursive || depth >= MAX_RECURSIVE_DEPTH) continue;
        if (name.startsWith(".") || IGNORED_DIRS.has(name)) continue;
        const nextPrefix = prefix ? `${prefix}/${name}` : name;
        walk(join(currentDir, name), nextPrefix, depth + 1);
      } else if (entry.isFile()) {
        if (shouldIgnoreWatchFileName(name)) continue;
        results.push(prefix ? `${prefix}/${name}` : name);
      }
    }
  };
  walk(rootDir, "", 0);
  return results;
}

export class FolderWatcherService {
  private readonly listEnabled: () => FolderWatcher[];
  private readonly isProcessed: (watcherId: string, signature: string) => boolean;
  private readonly markProcessed: (watcherId: string, signature: string, fileName: string, countIncrement: boolean) => void;
  private readonly onNewFile: (event: DetectedWatcherFile) => void;

  private readonly fsWatchers = new Map<string, FSWatcher>();
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  private readonly seededWatchers = new Set<string>();
  private pollTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: {
    listEnabled: () => FolderWatcher[];
    isProcessed: (watcherId: string, signature: string) => boolean;
    markProcessed: (watcherId: string, signature: string, fileName: string, countIncrement: boolean) => void;
    onNewFile: (event: DetectedWatcherFile) => void;
  }) {
    this.listEnabled = options.listEnabled;
    this.isProcessed = options.isProcessed;
    this.markProcessed = options.markProcessed;
    this.onNewFile = options.onNewFile;
  }

  start() {
    if (this.closed) return;
    this.sync();
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (!this.closed) this.scanAll(false);
      }, POLL_INTERVAL_MS);
      this.pollTimer.unref?.();
    }
  }

  sync() {
    if (this.closed) return;
    const enabled = this.listEnabled();
    const activeIds = new Set(enabled.map((w) => w.id));

    for (const [id, handle] of this.fsWatchers) {
      if (!activeIds.has(id)) {
        try { handle.close(); } catch { /* ignore */ }
        this.fsWatchers.delete(id);
      }
    }

    for (const watcher of enabled) {
      const dir = expandWatchFolderPath(watcher.folderPath);
      if (!dir || !existsSync(dir)) continue;

      if (!this.seededWatchers.has(watcher.id)) {
        // Seed currently present files on first boot/enable so turning on a watcher never blasts old files
        this.seedDirectory(watcher, dir);
        this.seededWatchers.add(watcher.id);
      }

      if (!this.fsWatchers.has(watcher.id)) {
        const attachWatch = (useRecursive: boolean) => watch(
          dir,
          { persistent: false, ...(useRecursive ? { recursive: true } : {}) },
          (_eventType, fileName) => {
            if (this.closed) return;
            if (typeof fileName === "string" && fileName) {
              const normalizedRel = fileName.replace(/\\/g, "/");
              if (!watcher.recursive && normalizedRel.includes("/")) return;
              this.scheduleInspect(watcher.id, dir, normalizedRel);
            } else {
              this.scanSingle(watcher, false);
            }
          },
        );
        try {
          let handle: FSWatcher;
          try {
            handle = attachWatch(Boolean(watcher.recursive));
          } catch {
            handle = attachWatch(false);
          }
          handle.on("error", () => {
            try { handle.close(); } catch { /* ignore */ }
            this.fsWatchers.delete(watcher.id);
          });
          this.fsWatchers.set(watcher.id, handle);
        } catch {
          // Fallback polling continues to cover this watcher safely
        }
      }
    }
  }

  scanWatcherNow(watcherId: string): number {
    if (this.closed) return 0;
    const watcher = this.listEnabled().find((w) => w.id === watcherId);
    if (!watcher) return 0;
    return this.scanSingle(watcher, false);
  }

  private seedDirectory(watcher: FolderWatcher, dir: string) {
    try {
      const relPaths = collectWatchCandidateRelPaths(dir, Boolean(watcher.recursive));
      for (const relPath of relPaths) {
        const fileName = basename(relPath);
        if (!matchesWatcherExtensions(fileName, watcher.extensions)) continue;
        if (!matchesWatcherGlob(relPath, fileName, watcher.globPattern)) continue;
        const full = join(dir, relPath);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const sig = `${relPath}:${st.size}:${Math.floor(st.mtimeMs)}`;
          if (!this.isProcessed(watcher.id, sig)) {
            this.markProcessed(watcher.id, sig, relPath, false);
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  private scheduleInspect(watcherId: string, dir: string, relPath: string) {
    if (shouldIgnoreWatchFileName(relPath)) return;
    const key = `${watcherId}:${relPath}`;
    const existing = this.pendingTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(key);
      if (this.closed) return;
      const watcher = this.listEnabled().find((w) => w.id === watcherId);
      if (!watcher) return;
      this.inspectFile(watcher, dir, relPath);
    }, DEBOUNCE_MS);
    timer.unref?.();
    this.pendingTimers.set(key, timer);
  }

  private scanAll(seedOnly: boolean) {
    for (const watcher of this.listEnabled()) {
      this.scanSingle(watcher, seedOnly);
    }
  }

  private scanSingle(watcher: FolderWatcher, seedOnly: boolean): number {
    const dir = expandWatchFolderPath(watcher.folderPath);
    if (!dir || !existsSync(dir)) return 0;
    if (seedOnly) {
      this.seedDirectory(watcher, dir);
      return 0;
    }
    let triggered = 0;
    try {
      const relPaths = collectWatchCandidateRelPaths(dir, Boolean(watcher.recursive));
      for (const relPath of relPaths) {
        if (this.inspectFile(watcher, dir, relPath)) {
          triggered += 1;
        }
      }
    } catch { /* ignore */ }
    return triggered;
  }

  private inspectFile(watcher: FolderWatcher, dir: string, relPath: string): boolean {
    const normalizedRel = relPath.replace(/\\/g, "/");
    const segments = normalizedRel.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === ".." || IGNORED_DIRS.has(seg) || seg.startsWith("."))) {
      return false;
    }
    const fileName = basename(normalizedRel);
    if (shouldIgnoreWatchFileName(fileName)) return false;
    if (!matchesWatcherExtensions(fileName, watcher.extensions)) return false;
    if (!matchesWatcherGlob(normalizedRel, fileName, watcher.globPattern)) return false;
    const filePath = join(dir, normalizedRel);
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
      const signature = `${normalizedRel}:${st.size}:${Math.floor(st.mtimeMs)}`;
      if (this.isProcessed(watcher.id, signature)) return false;
      this.markProcessed(watcher.id, signature, normalizedRel, true);
      this.onNewFile({
        watcher,
        filePath,
        fileName,
        relativePath: normalizedRel,
        size: st.size,
        mtimeMs: st.mtimeMs,
        signature,
      });
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.pendingTimers.values()) clearTimeout(timer);
    this.pendingTimers.clear();
    for (const handle of this.fsWatchers.values()) {
      try { handle.close(); } catch { /* ignore */ }
    }
    this.fsWatchers.clear();
  }
}
