import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { FolderWatcher } from "./protocol.ts";

export interface DetectedWatcherFile {
  watcher: FolderWatcher;
  filePath: string;
  fileName: string;
  size: number;
  mtimeMs: number;
  signature: string;
}

const IGNORED_PREFIXES = [".", "~$"];
const IGNORED_SUFFIXES = [".tmp", ".part", ".crdownload", ".download", ".partial"];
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
  if (IGNORED_PREFIXES.some((p) => name.startsWith(p))) return true;
  const lower = name.toLowerCase();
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
        try {
          const handle = watch(dir, { persistent: false }, (_eventType, fileName) => {
            if (this.closed) return;
            if (typeof fileName === "string" && fileName) {
              this.scheduleInspect(watcher.id, dir, fileName);
            } else {
              this.scanSingle(watcher, false);
            }
          });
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
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || shouldIgnoreWatchFileName(entry.name)) continue;
        if (!matchesWatcherExtensions(entry.name, watcher.extensions)) continue;
        const full = join(dir, entry.name);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const sig = `${entry.name}:${st.size}:${Math.floor(st.mtimeMs)}`;
          if (!this.isProcessed(watcher.id, sig)) {
            this.markProcessed(watcher.id, sig, entry.name, false);
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  private scheduleInspect(watcherId: string, dir: string, fileName: string) {
    if (shouldIgnoreWatchFileName(fileName)) return;
    const key = `${watcherId}:${fileName}`;
    const existing = this.pendingTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(key);
      if (this.closed) return;
      const watcher = this.listEnabled().find((w) => w.id === watcherId);
      if (!watcher) return;
      this.inspectFile(watcher, dir, fileName);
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
    let triggered = 0;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || shouldIgnoreWatchFileName(entry.name)) continue;
        if (seedOnly) {
          this.seedDirectory(watcher, dir);
          return 0;
        }
        if (this.inspectFile(watcher, dir, entry.name)) {
          triggered += 1;
        }
      }
    } catch { /* ignore */ }
    return triggered;
  }

  private inspectFile(watcher: FolderWatcher, dir: string, fileName: string): boolean {
    if (shouldIgnoreWatchFileName(fileName)) return false;
    if (!matchesWatcherExtensions(fileName, watcher.extensions)) return false;
    const filePath = join(dir, fileName);
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
      const signature = `${fileName}:${st.size}:${Math.floor(st.mtimeMs)}`;
      if (this.isProcessed(watcher.id, signature)) return false;
      this.markProcessed(watcher.id, signature, fileName, true);
      this.onNewFile({
        watcher,
        filePath,
        fileName,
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
