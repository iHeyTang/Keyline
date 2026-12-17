import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  applyLocaleSnapshot,
  detectBrowserSystemLocale,
  getLocale,
  normalizeLocalePreference,
  refreshSystemLocale,
  registerLocaleBackend,
  resolveLocaleTag,
  subscribeLocale,
  type LocalePreference,
  type LocaleSnapshot,
  type ResolvedLocale,
} from "./i18n";

const STORAGE_KEY = "keyline.locale.preference";

let initialized = false;
let lastSyncedDaemonLocale: ResolvedLocale | null = null;

function syncDaemonLocale(locale: ResolvedLocale, force = false): void {
  if (!force && lastSyncedDaemonLocale === locale) return;
  lastSyncedDaemonLocale = locale;
  void invoke("agent_workspace_rpc", {
    method: "host_locale_set",
    args: { locale },
  }).catch(() => {
    // Daemon may not be running in lightweight utility windows; reset so next change retries.
    if (lastSyncedDaemonLocale === locale) {
      lastSyncedDaemonLocale = null;
    }
  });
}

interface RawLocaleSnapshot {
  preference?: unknown;
  resolved?: unknown;
  systemLocale?: unknown;
}

function parseSnapshot(raw: RawLocaleSnapshot | null | undefined): LocaleSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const preference = normalizeLocalePreference(raw.preference);
  const systemLocale = typeof raw.systemLocale === "string"
    ? resolveLocaleTag(raw.systemLocale)
    : detectBrowserSystemLocale();
  const resolved = typeof raw.resolved === "string"
    ? resolveLocaleTag(raw.resolved)
    : (preference === "system" ? systemLocale : preference);
  return { preference, resolved, systemLocale };
}

export function initI18nSync(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  registerLocaleBackend(async (preference: LocalePreference) => {
    const raw = await invoke<RawLocaleSnapshot>("set_locale_preference", { preference });
    return parseSnapshot(raw) ?? undefined;
  });

  // Keep plugin daemon / subprocess hosts synchronized whenever resolved locale changes.
  subscribeLocale(() => {
    syncDaemonLocale(getLocale());
  });

  // Sync authoritative locale from Tauri host (or web shim) on boot.
  void invoke<RawLocaleSnapshot>("locale_settings")
    .then((raw) => {
      const parsed = parseSnapshot(raw);
      if (parsed) {
        applyLocaleSnapshot(parsed);
        syncDaemonLocale(parsed.resolved, true);
      } else {
        syncDaemonLocale(getLocale(), true);
      }
    })
    .catch(() => {
      // Fallback to browser/localStorage locale when host command isn't available.
      syncDaemonLocale(getLocale(), true);
    });

  // Listen for cross-window locale updates from Rust host or Web bridge.
  void listen<RawLocaleSnapshot>("locale-changed", ({ payload }) => {
    const parsed = parseSnapshot(payload);
    if (parsed) applyLocaleSnapshot(parsed);
  }).catch(() => {});

  // Cross-tab sync in Web Workbench mode.
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    const preference = normalizeLocalePreference(event.newValue);
    const systemLocale = detectBrowserSystemLocale();
    applyLocaleSnapshot({
      preference,
      systemLocale,
      resolved: preference === "system" ? systemLocale : preference,
    });
  });

  // Track OS / browser language changes when following system locale.
  window.addEventListener("languagechange", () => {
    if (isTauri()) {
      void invoke<RawLocaleSnapshot>("locale_settings")
        .then((raw) => {
          const parsed = parseSnapshot(raw);
          if (parsed) applyLocaleSnapshot(parsed);
        })
        .catch(() => refreshSystemLocale());
    } else {
      refreshSystemLocale();
    }
  });
}
