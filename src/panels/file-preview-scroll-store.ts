/**
 * Bounded, zero-re-render in-memory LRU cache for file preview scroll offsets
 * and lightweight scalar reading sub-state (e.g. active spreadsheet tab, EPUB
 * chapter, archive entry, raw/rendered view toggle).
 *
 * Memory model:
 * - Stores ONLY primitive scalar coordinates and tiny string/number flags (~200 B/entry).
 * - Holds ZERO DOM node references, React refs, file contents, Uint8Arrays, or Blob URLs.
 * - Strictly capped via LRU eviction (160 scroll entries + 128 sub-state entries ≈ < 50 KB max).
 * - Immediately pruned when a sidebar tab closes or when switching organizations.
 */

export const FILE_SCROLL_STATE_MAX_ENTRIES = 160;
export const FILE_VIEW_STATE_MAX_ENTRIES = 128;

export interface FileScrollPosition {
  scrollTop: number;
  scrollLeft: number;
}

export interface FileViewerSubState {
  sheetIndex?: number;
  chapterIndex?: number;
  archiveEntryName?: string;
  archiveListCollapsed?: boolean;
  htmlViewMode?: "render" | "source";
  csvViewMode?: "table" | "raw";
  jsonViewMode?: "formatted" | "raw";
  diffViewMode?: "diff" | "raw";
  rtfViewMode?: "render" | "raw";
  showDocRevisions?: boolean;
  showSlideNotes?: boolean;
  emailMode?: "html" | "text";
  docMode?: "read" | "history";
}

export interface ScrollContainerMetrics {
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface ClampedScrollTarget {
  targetTop: number;
  targetLeft: number;
  topReachable: boolean;
  leftReachable: boolean;
  maxTop: number;
  maxLeft: number;
}

export class BoundedLruStore<T> {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, T>();

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  get capacity(): number {
    return this.maxEntries;
  }

  get(key: string): T | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    // Promote accessed entry to most-recently-used position.
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  peek(key: string): T | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: T): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  pruneWhere(predicate: (key: string) => boolean): number {
    let removed = 0;
    for (const key of this.entries.keys()) {
      if (predicate(key)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }
}

const scrollPositionStore = new BoundedLruStore<FileScrollPosition>(FILE_SCROLL_STATE_MAX_ENTRIES);
const viewerSubStateStore = new BoundedLruStore<FileViewerSubState>(FILE_VIEW_STATE_MAX_ENTRIES);

/**
 * Builds the scope key for a single `files` sidebar tab instance so multiple
 * open `files` tabs in the same or different conversations never collide and
 * can be pruned cleanly when closed.
 */
export function buildFilesTabScrollScopeKey(targetIdentity: string, tabId: string | null): string {
  return `${targetIdentity}|tab:${tabId ?? "default"}`;
}

export function saveFileScrollPosition(key: string, position: FileScrollPosition): void {
  if (!key) return;
  if (!Number.isFinite(position.scrollTop) || !Number.isFinite(position.scrollLeft)) return;
  const scrollTop = Math.max(0, Math.round(position.scrollTop));
  const scrollLeft = Math.max(0, Math.round(position.scrollLeft));
  if (scrollTop === 0 && scrollLeft === 0) {
    scrollPositionStore.delete(key);
    return;
  }
  scrollPositionStore.set(key, { scrollTop, scrollLeft });
}

export function getFileScrollPosition(key: string): FileScrollPosition | null {
  if (!key) return null;
  const saved = scrollPositionStore.get(key);
  return saved ? { scrollTop: saved.scrollTop, scrollLeft: saved.scrollLeft } : null;
}

export function deleteFileScrollPosition(key: string): boolean {
  return key ? scrollPositionStore.delete(key) : false;
}

export function getFileViewerSubState(key: string): FileViewerSubState | null {
  if (!key) return null;
  const saved = viewerSubStateStore.get(key);
  return saved ? { ...saved } : null;
}

export function patchFileViewerSubState(key: string, patch: Partial<FileViewerSubState>): void {
  if (!key) return;
  const current = viewerSubStateStore.peek(key) ?? {};
  const merged: Record<string, unknown> = { ...current };
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete merged[field];
    } else {
      merged[field] = value;
    }
  }
  if (Object.keys(merged).length === 0) {
    viewerSubStateStore.delete(key);
    return;
  }
  viewerSubStateStore.set(key, merged as FileViewerSubState);
}

export function pruneFilePreviewStateByPrefix(prefix: string): number {
  if (!prefix) return 0;
  const match = (key: string) => key.startsWith(prefix);
  return scrollPositionStore.pruneWhere(match) + viewerSubStateStore.pruneWhere(match);
}

export function pruneFilePreviewStateByTabId(tabId: string): number {
  if (!tabId) return 0;
  const marker = `|tab:${tabId}::`;
  const match = (key: string) => key.includes(marker);
  return scrollPositionStore.pruneWhere(match) + viewerSubStateStore.pruneWhere(match);
}

export function clearFilePreviewState(): void {
  scrollPositionStore.clear();
  viewerSubStateStore.clear();
}

export function getFilePreviewStateStats(): {
  scrollEntries: number;
  viewEntries: number;
  maxScrollEntries: number;
  maxViewEntries: number;
} {
  return {
    scrollEntries: scrollPositionStore.size,
    viewEntries: viewerSubStateStore.size,
    maxScrollEntries: scrollPositionStore.capacity,
    maxViewEntries: viewerSubStateStore.capacity,
  };
}

export function clampScrollTarget(
  saved: FileScrollPosition,
  metrics: ScrollContainerMetrics,
): ClampedScrollTarget {
  const desiredTop = Math.max(0, Math.round(saved.scrollTop));
  const desiredLeft = Math.max(0, Math.round(saved.scrollLeft));
  const maxTop = Math.max(0, Math.round(metrics.scrollHeight - metrics.clientHeight));
  const maxLeft = Math.max(0, Math.round(metrics.scrollWidth - metrics.clientWidth));
  return {
    targetTop: Math.min(desiredTop, maxTop),
    targetLeft: Math.min(desiredLeft, maxLeft),
    topReachable: maxTop >= desiredTop - 1,
    leftReachable: maxLeft >= desiredLeft - 1,
    maxTop,
    maxLeft,
  };
}
