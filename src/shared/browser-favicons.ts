import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { canonicalUrlKey, isBlankBrowserUrl } from "./browser-library.ts";

export interface BrowserFaviconBatch {
  blobs: Record<string, string>;
  origins: Record<string, string>;
  pages: Record<string, string>;
}

const blobDataUrls = new Map<string, string>();
const originToBlobHash = new Map<string, string>();
const pageToBlobHash = new Map<string, string>();
const requestedKeys = new Set<string>();
const pendingUrls = new Set<string>();
const pendingForceUrls = new Set<string>();
const listeners = new Set<() => void>();

let storeVersion = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let listenerInitialized = false;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function isIpOrLocalhost(host: string): boolean {
  if (host === "localhost" || host.startsWith("[")) return true;
  return /^[0-9.]+$/.test(host);
}

export function originFaviconKey(rawUrl?: string): string | null {
  if (!rawUrl || isBlankBrowserUrl(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (!host) return null;
    const port = parsed.port ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${host}${port}`;
  } catch {
    return null;
  }
}

export function originVariantKeys(origin: string): string[] {
  const variants = [origin];
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : "";
    let altHost: string | null = null;

    if (!isIpOrLocalhost(host) && host.includes(".")) {
      if (host.startsWith("www.")) {
        const bare = host.slice(4);
        if (bare.includes(".")) altHost = bare;
      } else {
        altHost = `www.${host}`;
      }
    }

    if (altHost) {
      variants.push(`${parsed.protocol}//${altHost}${port}`);
    }

    if (!parsed.port) {
      const altScheme = parsed.protocol === "https:" ? "http:" : "https:";
      variants.push(`${altScheme}//${host}`);
      if (altHost) {
        variants.push(`${altScheme}//${altHost}`);
      }
    }
  } catch {
    // Keep base origin only
  }
  return variants;
}

function notifyListeners() {
  storeVersion += 1;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Non-fatal
    }
  }
}

export function applyBrowserFaviconBatch(batch?: BrowserFaviconBatch | null): boolean {
  if (!batch || typeof batch !== "object") return false;
  let changed = false;

  if (batch.blobs && typeof batch.blobs === "object") {
    for (const [hash, dataUrl] of Object.entries(batch.blobs)) {
      if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/")) {
        if (blobDataUrls.get(hash) !== dataUrl) {
          blobDataUrls.set(hash, dataUrl);
          changed = true;
        }
      }
    }
  }

  if (batch.origins && typeof batch.origins === "object") {
    for (const [origin, hash] of Object.entries(batch.origins)) {
      if (typeof hash === "string" && blobDataUrls.has(hash)) {
        if (originToBlobHash.get(origin) !== hash) {
          originToBlobHash.set(origin, hash);
          changed = true;
        }
      }
    }
  }

  if (batch.pages && typeof batch.pages === "object") {
    for (const [page, hash] of Object.entries(batch.pages)) {
      if (typeof hash === "string" && blobDataUrls.has(hash)) {
        if (pageToBlobHash.get(page) !== hash) {
          pageToBlobHash.set(page, hash);
          changed = true;
        }
      }
    }
  }

  if (changed) {
    notifyListeners();
  }
  return changed;
}

export function getCachedBrowserFavicon(rawUrl?: string): string | null {
  if (!rawUrl || isBlankBrowserUrl(rawUrl)) return null;
  const origin = originFaviconKey(rawUrl);
  if (!origin) return null;

  const canonical = canonicalUrlKey(rawUrl);
  const pageHash = pageToBlobHash.get(canonical);
  if (pageHash) {
    const src = blobDataUrls.get(pageHash);
    if (src) return src;
  }

  for (const variant of originVariantKeys(origin)) {
    const originHash = originToBlobHash.get(variant);
    if (originHash) {
      const src = blobDataUrls.get(originHash);
      if (src) return src;
    }
  }

  return null;
}

function ensureFaviconEventListener() {
  if (listenerInitialized || !isTauriRuntime()) return;
  listenerInitialized = true;
  void listen<BrowserFaviconBatch>("browser-favicons-updated", ({ payload }) => {
    applyBrowserFaviconBatch(payload);
  }).catch(() => {
    listenerInitialized = false;
  });
}

function flushPendingFaviconRequests() {
  flushTimer = null;
  if (!isTauriRuntime()) {
    pendingUrls.clear();
    pendingForceUrls.clear();
    return;
  }

  const normalBatch = Array.from(pendingUrls);
  pendingUrls.clear();
  const forceBatch = Array.from(pendingForceUrls);
  pendingForceUrls.clear();

  if (normalBatch.length > 0) {
    void invoke<BrowserFaviconBatch>("browser_favicons_resolve", {
      urls: normalBatch,
      forceRefresh: false,
    })
      .then((res) => {
        applyBrowserFaviconBatch(res);
      })
      .catch(() => {
        // Non-fatal
      });
  }

  if (forceBatch.length > 0) {
    void invoke<BrowserFaviconBatch>("browser_favicons_resolve", {
      urls: forceBatch,
      forceRefresh: true,
    })
      .then((res) => {
        applyBrowserFaviconBatch(res);
      })
      .catch(() => {
        // Non-fatal
      });
  }
}

export function requestBrowserFavicons(
  urls: readonly string[],
  options: { forceRefresh?: boolean } = {},
): void {
  if (!urls || urls.length === 0) return;
  ensureFaviconEventListener();
  const forceRefresh = Boolean(options.forceRefresh);
  let queuedAny = false;

  for (const raw of urls) {
    if (!raw || isBlankBrowserUrl(raw)) continue;
    const origin = originFaviconKey(raw);
    if (!origin) continue;
    const canonical = canonicalUrlKey(raw);
    if (!forceRefresh) {
      if (getCachedBrowserFavicon(raw)) continue;
      if (requestedKeys.has(canonical)) continue;
      requestedKeys.add(canonical);
      pendingUrls.add(raw.trim());
    } else {
      requestedKeys.add(canonical);
      pendingForceUrls.add(raw.trim());
    }
    queuedAny = true;
  }

  if (queuedAny && flushTimer === null) {
    flushTimer = setTimeout(flushPendingFaviconRequests, 35);
  }
}

export function subscribeBrowserFavicons(listener: () => void): () => void {
  ensureFaviconEventListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBrowserFaviconVersion(): number {
  return storeVersion;
}

export function resetBrowserFaviconCacheForTest(): void {
  blobDataUrls.clear();
  originToBlobHash.clear();
  pageToBlobHash.clear();
  requestedKeys.clear();
  pendingUrls.clear();
  pendingForceUrls.clear();
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  storeVersion = 0;
}
