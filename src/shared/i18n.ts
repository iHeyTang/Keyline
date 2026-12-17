import { useCallback, useSyncExternalStore } from "react";

export type LocalePreference = "system" | "zh-CN" | "en-US";
export type ResolvedLocale = "zh-CN" | "en-US";

export interface LocaleSnapshot {
  preference: LocalePreference;
  resolved: ResolvedLocale;
  systemLocale: ResolvedLocale;
}

export type TranslationVars = Record<string, string | number | boolean | null | undefined>;

const STORAGE_KEY = "keyline.locale.preference";

export function normalizeLocalePreference(raw: unknown): LocalePreference {
  if (typeof raw !== "string") return "system";
  const value = raw.trim().toLowerCase();
  if (value === "zh" || value === "zh-cn" || value === "zh_cn" || value === "zh-hans") {
    return "zh-CN";
  }
  if (value === "en" || value === "en-us" || value === "en_us" || value.startsWith("en-")) {
    return "en-US";
  }
  if (value === "system" || value === "auto" || value === "") {
    return "system";
  }
  return "system";
}

export function resolveLocaleTag(tag: string | null | undefined): ResolvedLocale {
  if (!tag) return "zh-CN";
  const normalized = tag.trim().toLowerCase();
  if (!normalized) return "zh-CN";
  if (normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh-CN";
  }
  return "en-US";
}

export function detectBrowserSystemLocale(): ResolvedLocale {
  if (typeof window !== "undefined" && typeof navigator !== "undefined") {
    const candidates: string[] = [];
    if (Array.isArray(navigator.languages)) {
      for (const lang of navigator.languages) {
        if (typeof lang === "string" && lang.trim()) candidates.push(lang);
      }
    }
    if (typeof navigator.language === "string" && navigator.language.trim()) {
      candidates.push(navigator.language);
    }
    if (candidates.length > 0) {
      return resolveLocaleTag(candidates[0]);
    }
  }
  // In pure Node test environments without a DOM window, keep zh-CN as deterministic default
  // unless overridden via KEYLINE_LOCALE or setLocaleForTest().
  if (typeof process !== "undefined" && process.env?.KEYLINE_LOCALE) {
    return resolveLocaleTag(process.env.KEYLINE_LOCALE);
  }
  return "zh-CN";
}

function readStoredPreference(): LocalePreference {
  if (typeof window === "undefined") return "system";
  try {
    return normalizeLocalePreference(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return "system";
  }
}

function writeStoredPreference(preference: LocalePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

function resolveWithSystem(preference: LocalePreference, systemLocale: ResolvedLocale): ResolvedLocale {
  return preference === "system" ? systemLocale : preference;
}

function applyDocumentLang(locale: ResolvedLocale): void {
  if (typeof document === "undefined") return;
  if (document.documentElement.lang !== locale) {
    document.documentElement.lang = locale;
  }
  document.documentElement.dataset.locale = locale;
}

const initialSystemLocale = detectBrowserSystemLocale();
const initialPreference = readStoredPreference();

let currentSnapshot: LocaleSnapshot = {
  preference: initialPreference,
  systemLocale: initialSystemLocale,
  resolved: resolveWithSystem(initialPreference, initialSystemLocale),
};

applyDocumentLang(currentSnapshot.resolved);

const listeners = new Set<() => void>();

type BackendSaveFn = (preference: LocalePreference) => Promise<LocaleSnapshot | void>;
let backendSaver: BackendSaveFn | null = null;

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Never allow one subscriber failure to break locale updates.
    }
  }
}

export function registerLocaleBackend(saver: BackendSaveFn | null): void {
  backendSaver = saver;
}

export function getLocaleSnapshot(): LocaleSnapshot {
  return currentSnapshot;
}

export function getLocale(): ResolvedLocale {
  return currentSnapshot.resolved;
}

export function getLocalePreference(): LocalePreference {
  return currentSnapshot.preference;
}

export function getIntlLocale(): string {
  return currentSnapshot.resolved;
}

export function isEnglish(): boolean {
  return currentSnapshot.resolved === "en-US";
}

export function applyLocaleSnapshot(next: Partial<LocaleSnapshot>): LocaleSnapshot {
  const systemLocale = next.systemLocale ?? currentSnapshot.systemLocale;
  const preference = next.preference ?? currentSnapshot.preference;
  const resolved = next.resolved ?? resolveWithSystem(preference, systemLocale);

  if (
    currentSnapshot.preference === preference
    && currentSnapshot.resolved === resolved
    && currentSnapshot.systemLocale === systemLocale
  ) {
    return currentSnapshot;
  }

  currentSnapshot = { preference, resolved, systemLocale };
  writeStoredPreference(preference);
  applyDocumentLang(resolved);
  notifyListeners();
  return currentSnapshot;
}

export function refreshSystemLocale(overrideSystemLocale?: ResolvedLocale): LocaleSnapshot {
  const systemLocale = overrideSystemLocale ?? detectBrowserSystemLocale();
  return applyLocaleSnapshot({
    preference: currentSnapshot.preference,
    systemLocale,
    resolved: resolveWithSystem(currentSnapshot.preference, systemLocale),
  });
}

export async function setLocalePreference(preference: LocalePreference): Promise<LocaleSnapshot> {
  const normalized = normalizeLocalePreference(preference);
  const optimistic = applyLocaleSnapshot({
    preference: normalized,
    systemLocale: currentSnapshot.systemLocale,
    resolved: resolveWithSystem(normalized, currentSnapshot.systemLocale),
  });

  if (backendSaver) {
    try {
      const saved = await backendSaver(normalized);
      if (saved) {
        return applyLocaleSnapshot(saved);
      }
    } catch {
      // Keep optimistic update locally if backend sync is temporarily unavailable.
    }
  }
  return optimistic;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setLocaleForTest(locale: ResolvedLocale, preference: LocalePreference = locale): void {
  currentSnapshot = {
    preference,
    resolved: locale,
    systemLocale: locale,
  };
  applyDocumentLang(locale);
  notifyListeners();
}

export function resetLocaleForTest(): void {
  const systemLocale = detectBrowserSystemLocale();
  currentSnapshot = {
    preference: "system",
    resolved: systemLocale,
    systemLocale,
  };
  applyDocumentLang(currentSnapshot.resolved);
  notifyListeners();
}

export function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = vars[key];
    return value === undefined || value === null ? match : String(value);
  });
}

export function tr(zh: string, en: string, vars?: TranslationVars): string {
  const template = currentSnapshot.resolved === "en-US" ? en : zh;
  return vars ? interpolate(template, vars) : template;
}

export function trFor(locale: ResolvedLocale, zh: string, en: string, vars?: TranslationVars): string {
  const template = locale === "en-US" ? en : zh;
  return vars ? interpolate(template, vars) : template;
}

export function pickLocale<T>(zh: T, en: T): T {
  return currentSnapshot.resolved === "en-US" ? en : zh;
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  try {
    return new Intl.NumberFormat(getIntlLocale(), options).format(value);
  } catch {
    return String(value);
  }
}

export function formatDate(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(getIntlLocale(), options).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function formatTime(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(
      getIntlLocale(),
      options ?? { hour: "2-digit", minute: "2-digit", hour12: false },
    ).format(date);
  } catch {
    return date.toTimeString().slice(0, 5);
  }
}

export function formatDateTime(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(
      getIntlLocale(),
      options ?? { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false },
    ).format(date);
  } catch {
    return date.toISOString();
  }
}

export function formatRelativeTime(value: Date | number | string, nowMs: number = Date.now()): string {
  const ts = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr("{n} 分钟前", "{n}m ago", { n: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return tr("{n} 小时前", "{n}h ago", { n: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return tr("{n} 天前", "{n}d ago", { n: diffDay });
  return formatDate(ts);
}

export function useLocaleSnapshot(): LocaleSnapshot {
  return useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot);
}

export function useLocale(): ResolvedLocale {
  return useLocaleSnapshot().resolved;
}

export function useLocalePreference(): {
  preference: LocalePreference;
  locale: ResolvedLocale;
  systemLocale: ResolvedLocale;
  setPreference: (preference: LocalePreference) => Promise<LocaleSnapshot>;
} {
  const snapshot = useLocaleSnapshot();
  const setPreference = useCallback((next: LocalePreference) => setLocalePreference(next), []);
  return {
    preference: snapshot.preference,
    locale: snapshot.resolved,
    systemLocale: snapshot.systemLocale,
    setPreference,
  };
}

export function useI18n() {
  const snapshot = useLocaleSnapshot();
  const locale = snapshot.resolved;
  const isEn = locale === "en-US";
  const boundTr = useCallback(
    (zh: string, en: string, vars?: TranslationVars) => trFor(locale, zh, en, vars),
    [locale],
  );
  const boundPick = useCallback(
    <T,>(zh: T, en: T): T => (locale === "en-US" ? en : zh),
    [locale],
  );
  const setPreference = useCallback((next: LocalePreference) => setLocalePreference(next), []);

  return {
    locale,
    preference: snapshot.preference,
    systemLocale: snapshot.systemLocale,
    isEn,
    tr: boundTr,
    pick: boundPick,
    setPreference,
    formatDate,
    formatTime,
    formatDateTime,
    formatRelativeTime,
    formatNumber,
  };
}
