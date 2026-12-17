import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import { getIntlLocale, tr } from "./i18n.ts";

export type QuickSitePreset = "github" | "feishu" | "google" | "bing" | "notion";

export type BrowserSearchEngine = "bing" | "google" | "baidu" | "duckduckgo";

export interface BrowserSearchEngineOption {
  id: BrowserSearchEngine;
  label: string;
  description: string;
  buildUrl: (query: string) => string;
}

export const BROWSER_SEARCH_ENGINES: readonly BrowserSearchEngineOption[] = [
  {
    id: "bing",
    label: "Bing",
    get description() { return tr("微软必应搜索，国内与海外网络均可直连", "Microsoft Bing search, accessible globally"); },
    buildUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "google",
    label: "Google",
    get description() { return tr("Google 网页搜索", "Google web search"); },
    buildUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "baidu",
    get label() { return tr("百度", "Baidu"); },
    get description() { return tr("中文关键词与国内站点检索", "Chinese keyword and China site search"); },
    buildUrl: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    get description() { return tr("隐私优先搜索引擎", "Privacy-focused search engine"); },
    buildUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
  },
];

export function normalizeBrowserSearchEngine(raw?: unknown): BrowserSearchEngine {
  if (raw === "google" || raw === "baidu" || raw === "duckduckgo" || raw === "bing") {
    return raw;
  }
  return "bing";
}

export interface BrowserConversationScope {
  kind: "matter" | "agent";
  taskId?: string;
  channelId?: string;
  agentId?: string;
}

export type BrowserConversationTarget =
  | { kind: "matter"; taskId: string }
  | { kind: "agent"; channelId?: string; agentId?: string };

export interface QuickSiteItem {
  id: string;
  label: string;
  url: string;
  preset?: QuickSitePreset;
}

export type BrowserBookmarkBucket = "bookmark_bar" | "other" | "synced" | "keyline";

export interface BrowserBookmarkItem {
  id: string;
  title: string;
  url: string;
  bucket: BrowserBookmarkBucket;
  folderPath: string[];
  addedAt: number;
  source: "chrome" | "manual";
}

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  visitCount: number;
  lastVisitAt: number;
  source: "chrome" | "keyline";
}

export interface BrowserLibraryPrefs {
  showBookmarksBar: boolean;
  bookmarksBarTouched?: boolean;
  searchEngine?: BrowserSearchEngine;
  isolateTabsByConversation?: boolean;
}

export interface BrowserLibraryState {
  quickSites: QuickSiteItem[];
  quickSitesCustomized: boolean;
  bookmarks: BrowserBookmarkItem[];
  history: BrowserHistoryEntry[];
  prefs: BrowserLibraryPrefs;
}

export interface ChromeProfileSummary {
  browserId: string;
  browserName: string;
  profileDir: string;
  displayName: string;
  email?: string;
  isDefault: boolean;
  hasBookmarks: boolean;
  bookmarkCount: number;
  hasHistory: boolean;
  hasTopSites: boolean;
  hasCookies: boolean;
}

export interface ChromeImportRequest {
  browserId: string;
  profileDir: string;
  importBookmarks: boolean;
  importTopSites: boolean;
  importHistory: boolean;
  importCookies: boolean;
  cookieScope: "all" | "domains";
  cookieDomains: string[];
  historyLimit: number;
}

export interface ChromeImportedBookmark {
  title: string;
  url: string;
  bucket: string;
  folderPath: string[];
  addedAtMs?: number;
}

export interface ChromeImportedTopSite {
  title: string;
  url: string;
  rank: number;
}

export interface ChromeImportedHistoryItem {
  title: string;
  url: string;
  visitCount: number;
  lastVisitMs: number;
}

export interface ChromeImportResult {
  browserName: string;
  profileName: string;
  bookmarks: ChromeImportedBookmark[];
  topSites: ChromeImportedTopSite[];
  history: ChromeImportedHistoryItem[];
  cookiesStatus: "imported" | "skipped" | "keychain_denied" | "not_found" | "empty" | "error" | string;
  cookiesImported: number;
  cookiesSkipped: number;
  cookiesDomains: number;
  cookiesMessage?: string;
  warnings: string[];
}

export interface ChromeImportMergeSummary {
  bookmarksAdded: number;
  bookmarksTotal: number;
  quickSitesAdded: number;
  historyAdded: number;
  historyTotal: number;
}

export interface BrowserOmniboxTabCandidate {
  tabId: string;
  url: string;
  title: string;
  ownerLabel?: string;
}

export interface BrowserOmniboxSuggestion {
  id: string;
  kind: "tab" | "bookmark" | "quick_site" | "history";
  title: string;
  url: string;
  host: string;
  tabId?: string;
  subtitle?: string;
  score: number;
}

export interface BookmarkFolderGroup {
  key: string;
  label: string;
  bucket: BrowserBookmarkBucket;
  items: BrowserBookmarkItem[];
}

export interface BookmarkTreeNode {
  id: string;
  name: string;
  path: string[];
  bucket: BrowserBookmarkBucket;
  folders: BookmarkTreeNode[];
  bookmarks: BrowserBookmarkItem[];
  totalCount: number;
}

export type BookmarkBarEntry =
  | {
      kind: "bookmark";
      id: string;
      bookmark: BrowserBookmarkItem;
    }
  | {
      kind: "folder";
      id: string;
      name: string;
      path: string[];
      node: BookmarkTreeNode;
    };

export const QUICK_SITES_STORAGE_KEY = "keyline.embeddedBrowser.quickSites.v1";
export const BOOKMARKS_STORAGE_KEY = "keyline.embeddedBrowser.bookmarks.v1";
export const HISTORY_STORAGE_KEY = "keyline.embeddedBrowser.history.v1";
export const PREFS_STORAGE_KEY = "keyline.embeddedBrowser.prefs.v1";

export const MAX_QUICK_SITES = 17;
export const MAX_BOOKMARKS = 2000;
export const MAX_HISTORY_ENTRIES = 3000;

export const DEFAULT_QUICK_SITES: QuickSiteItem[] = [
  { id: "preset:github", label: "GitHub", url: "https://github.com", preset: "github" },
  { id: "preset:feishu", get label() { return tr("飞书", "Feishu"); }, url: "https://www.feishu.cn", preset: "feishu" },
  { id: "preset:google", label: "Google", url: "https://www.google.com", preset: "google" },
  { id: "preset:bing", label: "Bing", url: "https://www.bing.com", preset: "bing" },
  { id: "preset:notion", label: "Notion", url: "https://www.notion.so", preset: "notion" },
];

const LOCAL_HOST_PORT_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/;
const DOMAIN_HOST_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?(?:\/|$)/;

export function isBlankBrowserUrl(url?: string): boolean {
  const trimmed = (url ?? "").trim();
  return !trimmed || trimmed === "about:blank";
}

export function resolveBrowserAddressInput(
  rawInput: string,
  searchEngine: BrowserSearchEngine = "bing",
): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed === "about:blank") return "about:blank";
  if (LOCAL_HOST_PORT_RE.test(trimmed)) {
    return normalizeBrowserUrl(trimmed) ?? `http://${trimmed}`;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  if (!/\s/.test(trimmed) && (IPV4_HOST_RE.test(trimmed) || DOMAIN_HOST_RE.test(trimmed))) {
    return normalizeBrowserUrl(trimmed) ?? `https://${trimmed}`;
  }
  const engine = BROWSER_SEARCH_ENGINES.find((item) => item.id === searchEngine) ?? BROWSER_SEARCH_ENGINES[0]!;
  return engine.buildUrl(trimmed);
}

export function browserTabMatchesScope(
  tab: Pick<BrowserTabSnapshot, "owner">,
  scope?: BrowserConversationScope,
): boolean {
  if (!scope) return true;
  if (scope.kind === "matter") {
    const targetTaskId = scope.taskId?.trim();
    if (!targetTaskId) return false;
    return (
      tab.owner.rootTaskId === targetTaskId
      || tab.owner.taskId === targetTaskId
      || tab.owner.scopeKey === targetTaskId
    );
  }
  // Partner conversation: exclude tabs owned by a specific background task/matter.
  if (tab.owner.rootTaskId || tab.owner.taskId) {
    return false;
  }
  const targetChannelId = scope.channelId?.trim();
  const targetAgentId = scope.agentId?.trim();
  if (targetChannelId && (tab.owner.channelId === targetChannelId || tab.owner.scopeKey === targetChannelId)) {
    return true;
  }
  if (targetAgentId && !tab.owner.channelId && tab.owner.agentId === targetAgentId) {
    return true;
  }
  return false;
}

export function resolveBrowserTabConversationTarget(
  opts: {
    tabId?: string;
    taskId?: string;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  },
  tabs: readonly Pick<BrowserTabSnapshot, "tabId" | "owner">[],
): BrowserConversationTarget | null {
  const matchedTab = opts.tabId ? tabs.find((t) => t.tabId === opts.tabId) : undefined;
  const resolvedTaskId = (
    opts.rootTaskId
    || opts.taskId
    || matchedTab?.owner.rootTaskId
    || matchedTab?.owner.taskId
    || ""
  ).trim();
  if (resolvedTaskId) {
    return { kind: "matter", taskId: resolvedTaskId };
  }
  const resolvedChannelId = (opts.channelId || matchedTab?.owner.channelId || "").trim() || undefined;
  const resolvedAgentId = (opts.agentId || matchedTab?.owner.agentId || "").trim() || undefined;
  if (resolvedChannelId || resolvedAgentId) {
    return {
      kind: "agent",
      ...(resolvedChannelId ? { channelId: resolvedChannelId } : {}),
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
    };
  }
  return null;
}

export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = LOCAL_HOST_PORT_RE.test(trimmed)
    ? `http://${trimmed}`
    : /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function canonicalUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : "";
    let pathname = parsed.pathname || "/";
    if (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    return `${parsed.protocol}//${host}${port}${pathname}${parsed.search}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

export function displayBrowserHost(url?: string): string {
  if (isBlankBrowserUrl(url)) return "";
  try {
    return new URL(url!).hostname.replace(/^www\./, "");
  } catch {
    return url ?? "";
  }
}

export function deriveLabelFromUrl(url: string): string {
  const host = displayBrowserHost(url);
  if (!host) return tr("网页", "Webpage");
  const first = host.split(".")[0] || host;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

export function inferPresetFromUrl(url: string): QuickSitePreset | undefined {
  const host = displayBrowserHost(url).toLowerCase();
  if (host === "github.com" || host.endsWith(".github.com")) return "github";
  if (host === "feishu.cn" || host.endsWith(".feishu.cn") || host === "larkoffice.com" || host.endsWith(".larkoffice.com")) return "feishu";
  if (host === "google.com" || host.endsWith(".google.com")) return "google";
  if (host === "bing.com" || host.endsWith(".bing.com")) return "bing";
  if (host === "notion.so" || host.endsWith(".notion.so") || host === "notion.site") return "notion";
  return undefined;
}

export function hashBrowserColorIndex(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 8;
}

function normalizeBucket(raw?: string): BrowserBookmarkBucket {
  if (raw === "bookmark_bar" || raw === "other" || raw === "synced" || raw === "keyline") {
    return raw;
  }
  return "other";
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted environments
  }
  return null;
}

export function loadQuickSitesFromStorage(): { items: QuickSiteItem[]; customized: boolean } {
  const storage = getStorage();
  if (!storage) return { items: DEFAULT_QUICK_SITES, customized: false };
  try {
    const raw = storage.getItem(QUICK_SITES_STORAGE_KEY);
    if (!raw) return { items: DEFAULT_QUICK_SITES, customized: false };
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { items: DEFAULT_QUICK_SITES, customized: false };
    const clean: QuickSiteItem[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const url = typeof entry.url === "string" ? normalizeBrowserUrl(entry.url) : null;
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
      if (!url || !id) continue;
      const preset = inferPresetFromUrl(url);
      clean.push({
        id,
        label: label || deriveLabelFromUrl(url),
        url,
        ...(preset ? { preset } : {}),
      });
    }
    return { items: clean.slice(0, MAX_QUICK_SITES), customized: true };
  } catch {
    return { items: DEFAULT_QUICK_SITES, customized: false };
  }
}

function loadBookmarksFromStorage(): BrowserBookmarkItem[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const clean: BrowserBookmarkItem[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const url = typeof entry.url === "string" ? normalizeBrowserUrl(entry.url) : null;
      if (!url) continue;
      const key = canonicalUrlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      const title = typeof entry.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : deriveLabelFromUrl(url);
      const id = typeof entry.id === "string" && entry.id.trim()
        ? entry.id.trim()
        : `bm:${key}`;
      const folderPath = Array.isArray(entry.folderPath)
        ? entry.folderPath.filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0).map((s: string) => s.trim())
        : [];
      clean.push({
        id,
        title,
        url,
        bucket: normalizeBucket(typeof entry.bucket === "string" ? entry.bucket : undefined),
        folderPath,
        addedAt: typeof entry.addedAt === "number" && Number.isFinite(entry.addedAt) ? entry.addedAt : Date.now(),
        source: entry.source === "chrome" ? "chrome" : "manual",
      });
      if (clean.length >= MAX_BOOKMARKS) break;
    }
    return clean;
  } catch {
    return [];
  }
}

function loadHistoryFromStorage(): BrowserHistoryEntry[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const clean: BrowserHistoryEntry[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const url = typeof entry.url === "string" ? normalizeBrowserUrl(entry.url) : null;
      if (!url) continue;
      const key = canonicalUrlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      const title = typeof entry.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : displayBrowserHost(url) || url;
      const visitCount = typeof entry.visitCount === "number" && entry.visitCount > 0 ? Math.floor(entry.visitCount) : 1;
      const lastVisitAt = typeof entry.lastVisitAt === "number" && Number.isFinite(entry.lastVisitAt) ? entry.lastVisitAt : 0;
      clean.push({
        url,
        title,
        visitCount,
        lastVisitAt,
        source: entry.source === "chrome" ? "chrome" : "keyline",
      });
      if (clean.length >= MAX_HISTORY_ENTRIES) break;
    }
    return clean;
  } catch {
    return [];
  }
}

function loadPrefsFromStorage(): BrowserLibraryPrefs {
  const defaults: BrowserLibraryPrefs = {
    showBookmarksBar: false,
    searchEngine: "bing",
    isolateTabsByConversation: true,
  };
  const storage = getStorage();
  if (!storage) return defaults;
  try {
    const raw = storage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return defaults;
    return {
      showBookmarksBar: Boolean(parsed.showBookmarksBar),
      ...(parsed.bookmarksBarTouched ? { bookmarksBarTouched: true } : {}),
      searchEngine: normalizeBrowserSearchEngine(parsed.searchEngine),
      isolateTabsByConversation: parsed.isolateTabsByConversation !== false,
    };
  } catch {
    return defaults;
  }
}

export function loadBrowserLibrary(): BrowserLibraryState {
  const quick = loadQuickSitesFromStorage();
  return {
    quickSites: quick.items,
    quickSitesCustomized: quick.customized,
    bookmarks: loadBookmarksFromStorage(),
    history: loadHistoryFromStorage(),
    prefs: loadPrefsFromStorage(),
  };
}

type LibraryListener = (state: BrowserLibraryState) => void;
const listeners = new Set<LibraryListener>();
let cachedState: BrowserLibraryState | null = null;

function ensureCachedState(): BrowserLibraryState {
  if (!cachedState) {
    cachedState = loadBrowserLibrary();
  }
  return cachedState;
}

function persistState(next: BrowserLibraryState) {
  cachedState = next;
  const storage = getStorage();
  if (storage) {
    try {
      if (next.quickSitesCustomized) {
        storage.setItem(QUICK_SITES_STORAGE_KEY, JSON.stringify(next.quickSites));
      } else {
        storage.removeItem(QUICK_SITES_STORAGE_KEY);
      }
    } catch { /* ignore quota */ }
    try {
      storage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(next.bookmarks));
    } catch { /* ignore quota */ }
    try {
      storage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next.history));
    } catch { /* ignore quota */ }
    try {
      storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next.prefs));
    } catch { /* ignore quota */ }
  }
  for (const listener of listeners) {
    try {
      listener(next);
    } catch { /* non-fatal */ }
  }
}

export function getBrowserLibrarySnapshot(): BrowserLibraryState {
  return ensureCachedState();
}

export function subscribeBrowserLibrary(listener: LibraryListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function updateQuickSites(updater: (prev: QuickSiteItem[]) => QuickSiteItem[]) {
  const cur = ensureCachedState();
  const nextItems = updater(cur.quickSites).slice(0, MAX_QUICK_SITES);
  persistState({
    ...cur,
    quickSites: nextItems,
    quickSitesCustomized: true,
  });
}

export function addQuickSiteItem(rawUrl: string, rawLabel?: string): { ok: boolean; error?: string } {
  const normalized = normalizeBrowserUrl(rawUrl);
  if (!normalized) {
    return { ok: false, error: tr("请输入有效的网址（如 linear.app 或 https://...）", "Please enter a valid URL (e.g., linear.app or https://...)") };
  }
  const cur = ensureCachedState();
  const targetKey = canonicalUrlKey(normalized);
  if (cur.quickSites.some((site) => canonicalUrlKey(site.url) === targetKey)) {
    return { ok: true };
  }
  const label = (rawLabel ?? "").trim() || deriveLabelFromUrl(normalized);
  const preset = inferPresetFromUrl(normalized);
  const newItem: QuickSiteItem = {
    id: `custom:${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    label,
    url: normalized,
    ...(preset ? { preset } : {}),
  };
  persistState({
    ...cur,
    quickSites: [...cur.quickSites, newItem].slice(0, MAX_QUICK_SITES),
    quickSitesCustomized: true,
  });
  return { ok: true };
}

export function removeQuickSiteItem(id: string) {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    quickSites: cur.quickSites.filter((item) => item.id !== id),
    quickSitesCustomized: true,
  });
}

export function resetQuickSitesToDefault() {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    quickSites: DEFAULT_QUICK_SITES,
    quickSitesCustomized: false,
  });
}

export function isUrlBookmarked(bookmarks: readonly BrowserBookmarkItem[], url?: string): boolean {
  if (!url || isBlankBrowserUrl(url)) return false;
  const normalized = normalizeBrowserUrl(url);
  if (!normalized) return false;
  const key = canonicalUrlKey(normalized);
  return bookmarks.some((item) => canonicalUrlKey(item.url) === key);
}

export function toggleBookmarkInList(
  bookmarks: readonly BrowserBookmarkItem[],
  rawUrl: string,
  rawTitle?: string,
  now = Date.now(),
): { items: BrowserBookmarkItem[]; added: boolean } {
  const normalized = normalizeBrowserUrl(rawUrl);
  if (!normalized) return { items: [...bookmarks], added: false };
  const key = canonicalUrlKey(normalized);
  const existingIdx = bookmarks.findIndex((item) => canonicalUrlKey(item.url) === key);
  if (existingIdx >= 0) {
    return {
      items: bookmarks.filter((_, i) => i !== existingIdx),
      added: false,
    };
  }
  const title = (rawTitle ?? "").trim() || deriveLabelFromUrl(normalized);
  const entry: BrowserBookmarkItem = {
    id: `bm:${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    url: normalized,
    bucket: "bookmark_bar",
    folderPath: [tr("书签栏", "Bookmarks Bar")],
    addedAt: now,
    source: "manual",
  };
  return {
    items: [entry, ...bookmarks].slice(0, MAX_BOOKMARKS),
    added: true,
  };
}

export function toggleCurrentPageBookmark(rawUrl: string, rawTitle?: string): boolean {
  const cur = ensureCachedState();
  const { items, added } = toggleBookmarkInList(cur.bookmarks, rawUrl, rawTitle);
  const shouldAutoShowBar = added && !cur.prefs.bookmarksBarTouched && !cur.prefs.showBookmarksBar;
  persistState({
    ...cur,
    bookmarks: items,
    prefs: shouldAutoShowBar
      ? { ...cur.prefs, showBookmarksBar: true }
      : cur.prefs,
  });
  return added;
}

export function removeBookmarkById(id: string) {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    bookmarks: cur.bookmarks.filter((item) => item.id !== id),
  });
}

export function setShowBookmarksBar(visible: boolean) {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    prefs: {
      ...cur.prefs,
      showBookmarksBar: visible,
      bookmarksBarTouched: true,
    },
  });
}

export function setBrowserSearchEngine(searchEngine: BrowserSearchEngine) {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    prefs: {
      ...cur.prefs,
      searchEngine: normalizeBrowserSearchEngine(searchEngine),
    },
  });
}

export function setIsolateTabsByConversation(isolateTabsByConversation: boolean) {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    prefs: {
      ...cur.prefs,
      isolateTabsByConversation,
    },
  });
}

export function clearAllBookmarks() {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    bookmarks: [],
  });
}

export function recordVisitedPageInList(
  history: readonly BrowserHistoryEntry[],
  rawUrl: string,
  rawTitle?: string,
  now = Date.now(),
): BrowserHistoryEntry[] {
  if (isBlankBrowserUrl(rawUrl)) return [...history];
  const normalized = normalizeBrowserUrl(rawUrl);
  if (!normalized) return [...history];
  const key = canonicalUrlKey(normalized);
  const cleanTitle = (rawTitle ?? "").trim();

  const existingIdx = history.findIndex((item) => canonicalUrlKey(item.url) === key);
  let nextEntry: BrowserHistoryEntry;
  let rest: BrowserHistoryEntry[];

  if (existingIdx >= 0) {
    const existing = history[existingIdx]!;
    // Avoid inflating visitCount on rapid KVO title updates for the same load (within 8s)
    const isSameLoad = now - existing.lastVisitAt < 8_000;
    nextEntry = {
      url: normalized,
      title: cleanTitle || existing.title || displayBrowserHost(normalized) || normalized,
      visitCount: isSameLoad ? existing.visitCount : existing.visitCount + 1,
      lastVisitAt: Math.max(existing.lastVisitAt, now),
      source: existing.source === "chrome" && isSameLoad ? "chrome" : "keyline",
    };
    rest = history.filter((_, i) => i !== existingIdx);
  } else {
    nextEntry = {
      url: normalized,
      title: cleanTitle || displayBrowserHost(normalized) || normalized,
      visitCount: 1,
      lastVisitAt: now,
      source: "keyline",
    };
    rest = [...history];
  }

  return [nextEntry, ...rest].slice(0, MAX_HISTORY_ENTRIES);
}

export function recordBrowserVisit(rawUrl: string, rawTitle?: string) {
  if (isBlankBrowserUrl(rawUrl)) return;
  const cur = ensureCachedState();
  const nextHistory = recordVisitedPageInList(cur.history, rawUrl, rawTitle);
  persistState({
    ...cur,
    history: nextHistory,
  });
}

export function removeHistoryEntryByUrl(url: string) {
  const cur = ensureCachedState();
  const key = canonicalUrlKey(url);
  persistState({
    ...cur,
    history: cur.history.filter((entry) => canonicalUrlKey(entry.url) !== key),
  });
}

export function clearBrowserHistory() {
  const cur = ensureCachedState();
  persistState({
    ...cur,
    history: [],
  });
}

function compactSiteLabel(title: string, url: string): string {
  const trimmed = title.trim();
  if (!trimmed) return deriveLabelFromUrl(url);
  // Strip common long page suffixes like " - Google Search" / " · GitHub"
  const split = trimmed.split(/\s[—–\-|·]\s/)[0]?.trim() || trimmed;
  if (split.length <= 14) return split;
  return deriveLabelFromUrl(url);
}

export function mergeChromeImportIntoLibrary(
  current: BrowserLibraryState,
  imported: ChromeImportResult,
  options: {
    mergeBookmarks?: boolean;
    addToQuickSites?: boolean;
    mergeHistory?: boolean;
    maxAddedQuickSites?: number;
    now?: number;
  } = {},
): { nextState: BrowserLibraryState; summary: ChromeImportMergeSummary } {
  const now = options.now ?? Date.now();
  const mergeBookmarks = options.mergeBookmarks ?? true;
  const addToQuickSites = options.addToQuickSites ?? true;
  const mergeHistory = options.mergeHistory ?? true;
  const maxAddedQuickSites = options.maxAddedQuickSites ?? 6;

  // 1. Merge bookmarks (preserving manual items, deduplicating by canonical URL)
  let nextBookmarks = [...current.bookmarks];
  let bookmarksAdded = 0;
  let importedBookmarkBarCount = 0;

  if (mergeBookmarks && imported.bookmarks.length > 0) {
    const existingKeys = new Set(nextBookmarks.map((b) => canonicalUrlKey(b.url)));
    const additions: BrowserBookmarkItem[] = [];
    for (let i = 0; i < imported.bookmarks.length; i += 1) {
      const bm = imported.bookmarks[i]!;
      const normalized = normalizeBrowserUrl(bm.url);
      if (!normalized) continue;
      const key = canonicalUrlKey(normalized);
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      const bucket = normalizeBucket(bm.bucket);
      if (bucket === "bookmark_bar") importedBookmarkBarCount += 1;
      const folderPath = bm.folderPath.length > 0
        ? bm.folderPath
        : [
          bucket === "bookmark_bar"
            ? tr("书签栏", "Bookmarks Bar")
            : bucket === "synced"
              ? tr("移动书签", "Mobile Bookmarks")
              : tr("其他书签", "Other Bookmarks"),
        ];
      additions.push({
        id: `chrome:${now.toString(36)}_${i}`,
        title: bm.title.trim() || deriveLabelFromUrl(normalized),
        url: normalized,
        bucket,
        folderPath,
        addedAt: bm.addedAtMs && bm.addedAtMs > 0 ? bm.addedAtMs : now,
        source: "chrome",
      });
    }
    bookmarksAdded = additions.length;
    nextBookmarks = [...nextBookmarks, ...additions].slice(0, MAX_BOOKMARKS);
  }

  // 2. Fill Quick Sites with Chrome Top Sites (fallback to bookmark_bar root entries)
  let nextQuickSites = [...current.quickSites];
  let quickSitesAdded = 0;
  let quickSitesCustomized = current.quickSitesCustomized;

  if (addToQuickSites) {
    const existingHosts = new Set(
      nextQuickSites.map((s) => displayBrowserHost(s.url).toLowerCase()).filter(Boolean),
    );
    const existingUrls = new Set(nextQuickSites.map((s) => canonicalUrlKey(s.url)));

    const candidates: Array<{ url: string; title: string }> = [];
    for (const site of imported.topSites) {
      candidates.push({ url: site.url, title: site.title });
    }
    for (const bm of imported.bookmarks) {
      if (bm.bucket === "bookmark_bar") {
        candidates.push({ url: bm.url, title: bm.title });
      }
    }

    for (const cand of candidates) {
      if (quickSitesAdded >= maxAddedQuickSites || nextQuickSites.length >= MAX_QUICK_SITES) {
        break;
      }
      const normalized = normalizeBrowserUrl(cand.url);
      if (!normalized) continue;
      const urlKey = canonicalUrlKey(normalized);
      const host = displayBrowserHost(normalized).toLowerCase();
      if (!host || existingUrls.has(urlKey) || existingHosts.has(host)) {
        continue;
      }
      existingUrls.add(urlKey);
      existingHosts.add(host);
      const preset = inferPresetFromUrl(normalized);
      nextQuickSites.push({
        id: `chrome-site:${now.toString(36)}_${quickSitesAdded}`,
        label: compactSiteLabel(cand.title, normalized),
        url: normalized,
        ...(preset ? { preset } : {}),
      });
      quickSitesAdded += 1;
      quickSitesCustomized = true;
    }
  }

  // 3. Merge History
  let nextHistory = [...current.history];
  let historyAdded = 0;

  if (mergeHistory && imported.history.length > 0) {
    const byKey = new Map<string, BrowserHistoryEntry>();
    for (const item of nextHistory) {
      byKey.set(canonicalUrlKey(item.url), item);
    }
    for (const item of imported.history) {
      const normalized = normalizeBrowserUrl(item.url);
      if (!normalized) continue;
      const key = canonicalUrlKey(normalized);
      const existing = byKey.get(key);
      const title = item.title.trim() || displayBrowserHost(normalized) || normalized;
      const visitCount = Math.max(1, Math.floor(item.visitCount || 1));
      const lastVisitAt = Math.max(0, Math.floor(item.lastVisitMs || 0));
      if (existing) {
        byKey.set(key, {
          url: existing.url,
          title: existing.title || title,
          visitCount: Math.max(existing.visitCount, visitCount),
          lastVisitAt: Math.max(existing.lastVisitAt, lastVisitAt),
          source: existing.source,
        });
      } else {
        byKey.set(key, {
          url: normalized,
          title,
          visitCount,
          lastVisitAt,
          source: "chrome",
        });
        historyAdded += 1;
      }
    }
    nextHistory = Array.from(byKey.values())
      .sort((a, b) => b.lastVisitAt - a.lastVisitAt || b.visitCount - a.visitCount)
      .slice(0, MAX_HISTORY_ENTRIES);
  }

  // Auto-enable slim Bookmarks Bar if bookmarks bar items were imported and user never disabled it
  const nextPrefs: BrowserLibraryPrefs =
    importedBookmarkBarCount > 0 && !current.prefs.bookmarksBarTouched
      ? { ...current.prefs, showBookmarksBar: true }
      : current.prefs;

  return {
    nextState: {
      quickSites: nextQuickSites,
      quickSitesCustomized,
      bookmarks: nextBookmarks,
      history: nextHistory,
      prefs: nextPrefs,
    },
    summary: {
      bookmarksAdded,
      bookmarksTotal: nextBookmarks.length,
      quickSitesAdded,
      historyAdded,
      historyTotal: nextHistory.length,
    },
  };
}

export function applyChromeImportResult(
  imported: ChromeImportResult,
  options?: {
    mergeBookmarks?: boolean;
    addToQuickSites?: boolean;
    mergeHistory?: boolean;
  },
): ChromeImportMergeSummary {
  const cur = ensureCachedState();
  const { nextState, summary } = mergeChromeImportIntoLibrary(cur, imported, options);
  persistState(nextState);
  return summary;
}

export function groupBookmarksByFolder(
  bookmarks: readonly BrowserBookmarkItem[],
  query = "",
): BookmarkFolderGroup[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const map = new Map<string, BookmarkFolderGroup>();
  for (const item of bookmarks) {
    if (tokens.length > 0) {
      const haystack = `${item.title} ${item.url} ${item.folderPath.join(" ")}`.toLowerCase();
      if (!tokens.every((t) => haystack.includes(t))) {
        continue;
      }
    }
    const label = item.folderPath.length > 0
      ? item.folderPath.join(" / ")
      : item.bucket === "bookmark_bar"
        ? tr("书签栏", "Bookmarks Bar")
        : item.bucket === "synced"
          ? tr("移动书签", "Mobile Bookmarks")
          : tr("其他书签", "Other Bookmarks");
    const key = `${item.bucket}::${label}`;
    const existing = map.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      map.set(key, {
        key,
        label,
        bucket: item.bucket,
        items: [item],
      });
    }
  }

  const bucketRank: Record<BrowserBookmarkBucket, number> = {
    bookmark_bar: 0,
    keyline: 1,
    other: 2,
    synced: 3,
  };

  return Array.from(map.values()).sort((a, b) => {
    const rankDiff = bucketRank[a.bucket] - bucketRank[b.bucket];
    if (rankDiff !== 0) return rankDiff;
    const depthDiff = a.label.split(" / ").length - b.label.split(" / ").length;
    if (depthDiff !== 0) return depthDiff;
    return a.label.localeCompare(b.label, getIntlLocale());
  });
}

function defaultBucketName(bucket: BrowserBookmarkBucket): string {
  switch (bucket) {
    case "bookmark_bar":
      return tr("书签栏", "Bookmarks Bar");
    case "synced":
      return tr("移动书签", "Mobile Bookmarks");
    case "keyline":
      return tr("Keyline 收藏", "Keyline Bookmarks");
    default:
      return tr("其他书签", "Other Bookmarks");
  }
}

function normalizedBookmarkPath(item: BrowserBookmarkItem): string[] {
  const clean = item.folderPath.map((s) => s.trim()).filter(Boolean);
  if (clean.length > 0) return clean;
  return [defaultBucketName(item.bucket)];
}

function finalizeTreeCounts(node: BookmarkTreeNode): number {
  let total = node.bookmarks.length;
  for (const child of node.folders) {
    total += finalizeTreeCounts(child);
  }
  node.totalCount = total;
  return total;
}

export function buildBookmarkTree(
  bookmarks: readonly BrowserBookmarkItem[],
  query = "",
): BookmarkTreeNode[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const roots = new Map<string, BookmarkTreeNode>();

  for (const item of bookmarks) {
    const path = normalizedBookmarkPath(item);
    if (tokens.length > 0) {
      const hay = `${item.title} ${item.url} ${path.join(" ")}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) {
        continue;
      }
    }

    const rootName = path[0]!;
    const rootKey = `${item.bucket}::${rootName}`;
    let rootNode = roots.get(rootKey);
    if (!rootNode) {
      rootNode = {
        id: rootKey,
        name: rootName,
        path: [rootName],
        bucket: item.bucket,
        folders: [],
        bookmarks: [],
        totalCount: 0,
      };
      roots.set(rootKey, rootNode);
    }
    let current: BookmarkTreeNode = rootNode;

    for (let depth = 1; depth < path.length; depth += 1) {
      const seg = path[depth]!;
      let child: BookmarkTreeNode | undefined = current.folders.find((f) => f.name === seg);
      if (!child) {
        const nextPath = path.slice(0, depth + 1);
        child = {
          id: `${item.bucket}::${nextPath.join("/")}`,
          name: seg,
          path: nextPath,
          bucket: item.bucket,
          folders: [],
          bookmarks: [],
          totalCount: 0,
        };
        current.folders.push(child);
      }
      current = child;
    }

    current.bookmarks.push(item);
  }

  const bucketRank: Record<BrowserBookmarkBucket, number> = {
    bookmark_bar: 0,
    keyline: 1,
    other: 2,
    synced: 3,
  };

  const result = Array.from(roots.values()).sort((a, b) => {
    const rankDiff = bucketRank[a.bucket] - bucketRank[b.bucket];
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name, getIntlLocale());
  });

  for (const root of result) {
    finalizeTreeCounts(root);
  }

  return result;
}

export function buildBookmarkBarEntries(
  bookmarks: readonly BrowserBookmarkItem[],
): BookmarkBarEntry[] {
  const barBookmarks = bookmarks.filter((b) => b.bucket === "bookmark_bar");
  const source = barBookmarks.length > 0 ? barBookmarks : bookmarks;
  if (source.length === 0) return [];

  const entries: BookmarkBarEntry[] = [];
  const folderNodes = new Map<string, BookmarkTreeNode>();

  for (const item of source) {
    const path = normalizedBookmarkPath(item);
    if (path.length <= 1) {
      entries.push({
        kind: "bookmark",
        id: item.id,
        bookmark: item,
      });
      continue;
    }

    const topFolderName = path[1]!;
    const topFolderKey = `${item.bucket}::${path[0]}/${topFolderName}`;
    let topNode = folderNodes.get(topFolderKey);
    if (!topNode) {
      topNode = {
        id: topFolderKey,
        name: topFolderName,
        path: [path[0]!, topFolderName],
        bucket: item.bucket,
        folders: [],
        bookmarks: [],
        totalCount: 0,
      };
      folderNodes.set(topFolderKey, topNode);
      entries.push({
        kind: "folder",
        id: topFolderKey,
        name: topFolderName,
        path: topNode.path,
        node: topNode,
      });
    }

    let current: BookmarkTreeNode = topNode;
    for (let depth = 2; depth < path.length; depth += 1) {
      const seg = path[depth]!;
      let child: BookmarkTreeNode | undefined = current.folders.find((f) => f.name === seg);
      if (!child) {
        const nextPath = path.slice(0, depth + 1);
        child = {
          id: `${item.bucket}::${nextPath.join("/")}`,
          name: seg,
          path: nextPath,
          bucket: item.bucket,
          folders: [],
          bookmarks: [],
          totalCount: 0,
        };
        current.folders.push(child);
      }
      current = child;
    }
    current.bookmarks.push(item);
  }

  for (const node of folderNodes.values()) {
    finalizeTreeCounts(node);
  }

  return entries;
}

export function findBookmarkFolderNode(
  roots: readonly BookmarkTreeNode[],
  id: string,
): BookmarkTreeNode | null {
  for (const node of roots) {
    if (node.id === id) return node;
    const found = findBookmarkFolderNode(node.folders, id);
    if (found) return found;
  }
  return null;
}

function scoreMatch(tokens: string[], title: string, url: string, host: string): number {
  const titleLow = title.toLowerCase();
  const urlLow = url.toLowerCase();
  const hostLow = host.toLowerCase();
  const combined = `${titleLow} ${hostLow} ${urlLow}`;

  for (const token of tokens) {
    if (!combined.includes(token)) {
      return -1;
    }
  }

  let score = 0;
  const fullQuery = tokens.join(" ");
  if (hostLow === fullQuery) score += 140;
  else if (hostLow.startsWith(fullQuery)) score += 110;
  else if (titleLow.startsWith(fullQuery)) score += 95;
  else if (urlLow.startsWith(fullQuery)) score += 85;
  else {
    for (const token of tokens) {
      if (hostLow.startsWith(token)) score += 45;
      else if (hostLow.includes(token)) score += 30;
      if (titleLow.startsWith(token)) score += 35;
      else if (titleLow.includes(token)) score += 20;
      else if (urlLow.includes(token)) score += 10;
    }
  }
  return score;
}

export function queryOmniboxSuggestions(
  rawQuery: string,
  sources: {
    tabs?: readonly BrowserOmniboxTabCandidate[];
    bookmarks?: readonly BrowserBookmarkItem[];
    quickSites?: readonly QuickSiteItem[];
    history?: readonly BrowserHistoryEntry[];
    limit?: number;
  },
): BrowserOmniboxSuggestion[] {
  const trimmed = rawQuery.trim();
  const limit = sources.limit ?? 6;
  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) {
    return [];
  }

  const bestByUrl = new Map<string, BrowserOmniboxSuggestion>();
  const consider = (cand: BrowserOmniboxSuggestion) => {
    const key = canonicalUrlKey(cand.url);
    const prev = bestByUrl.get(key);
    if (!prev || cand.score > prev.score) {
      bestByUrl.set(key, cand);
    }
  };

  for (const tab of sources.tabs ?? []) {
    if (isBlankBrowserUrl(tab.url)) continue;
    const host = displayBrowserHost(tab.url);
    const title = tab.title.trim() || host || tab.url;
    const base = scoreMatch(tokens, title, tab.url, host);
    if (base < 0) continue;
    consider({
      id: `tab:${tab.tabId}`,
      kind: "tab",
      title,
      url: tab.url,
      host,
      tabId: tab.tabId,
      subtitle: tab.ownerLabel
        ? tr("已打开 · {owner}", "Open · {owner}", { owner: tab.ownerLabel })
        : tr("已打开的页签", "Open tab"),
      score: base + 55,
    });
  }

  for (const bm of sources.bookmarks ?? []) {
    const host = displayBrowserHost(bm.url);
    const base = scoreMatch(tokens, bm.title, bm.url, host);
    if (base < 0) continue;
    consider({
      id: `bm:${bm.id}`,
      kind: "bookmark",
      title: bm.title,
      url: bm.url,
      host,
      subtitle: bm.folderPath.length > 0
        ? tr("书签 · {path}", "Bookmark · {path}", { path: bm.folderPath.join(" / ") })
        : tr("书签", "Bookmark"),
      score: base + 40,
    });
  }

  for (const site of sources.quickSites ?? []) {
    const host = displayBrowserHost(site.url);
    const base = scoreMatch(tokens, site.label, site.url, host);
    if (base < 0) continue;
    consider({
      id: `qs:${site.id}`,
      kind: "quick_site",
      title: site.label,
      url: site.url,
      host,
      subtitle: tr("常用网站", "Quick Site"),
      score: base + 35,
    });
  }

  const now = Date.now();
  for (const h of sources.history ?? []) {
    const host = displayBrowserHost(h.url);
    const base = scoreMatch(tokens, h.title, h.url, host);
    if (base < 0) continue;
    const freqBoost = Math.min(25, Math.log2(Math.max(1, h.visitCount)) * 6);
    const ageDays = h.lastVisitAt > 0 ? Math.max(0, (now - h.lastVisitAt) / 86_400_000) : 365;
    const recencyBoost = Math.max(0, 15 - Math.min(15, ageDays * 0.5));
    consider({
      id: `his:${canonicalUrlKey(h.url)}`,
      kind: "history",
      title: h.title,
      url: h.url,
      host,
      subtitle: h.source === "chrome"
        ? tr("Chrome 历史", "Chrome History")
        : tr("浏览历史", "Browsing History"),
      score: base + freqBoost + recencyBoost,
    });
  }

  return Array.from(bestByUrl.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function collectPreferredCookieDomains(state: BrowserLibraryState): string[] {
  const domains = new Set<string>();
  for (const site of state.quickSites) {
    const host = displayBrowserHost(site.url).toLowerCase();
    if (host) domains.add(host);
  }
  for (const bm of state.bookmarks) {
    const host = displayBrowserHost(bm.url).toLowerCase();
    if (host) domains.add(host);
  }
  return Array.from(domains);
}
