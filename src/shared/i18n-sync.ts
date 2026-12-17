import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  applyLocaleSnapshot,
  detectBrowserSystemLocale,
  normalizeLocalePreference,
  refreshSystemLocale,
  registerLocaleBackend,
  resolveLocaleTag,
  type LocalePreference,
  type LocaleSnapshot,
} from "./i18n";

const STORAGE_KEY = "keyline.locale.preference";

let initialized = false;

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

  // Sync authoritative locale from Tauri host (or web shim) on boot.
  void invoke<RawLocaleSnapshot>("locale_settings")
    .then((raw) => {
      const parsed = parseSnapshot(raw);
      if (parsed) applyLocaleSnapshot(parsed);
    })
    .catch(() => {
      // Fallback to browser/localStorage locale when host command isn't available.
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
