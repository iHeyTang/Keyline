import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_THEME_SETTINGS,
  MANAGED_THEME_CSS_VARS,
  THEME_SETTINGS_STORAGE_KEY,
  compileThemeCssVariables,
  findActiveTheme,
  listAllThemes,
  normalizeThemeSettings,
  resolveAppearance,
  type AppearanceMode,
  type CompiledTheme,
  type ResolvedAppearance,
  type ThemeDefinition,
  type ThemeSettings,
} from "./theme-system";

export interface ThemeRuntimeSnapshot {
  /** Persisted theme settings */
  settings: ThemeSettings;
  /** Effective settings currently rendered (preview overrides persisted when active) */
  effectiveSettings: ThemeSettings;
  /** Whether a live unsaved preview is active */
  isPreviewing: boolean;
  /** Whether OS currently prefers dark mode */
  systemPrefersDark: boolean;
  /** Resolved light/dark appearance actually rendered */
  resolvedAppearance: ResolvedAppearance;
  /** Active ThemeDefinition */
  activeTheme: ThemeDefinition;
  /** All built-in + custom themes */
  allThemes: ThemeDefinition[];
  /** Compiled tokens currently applied to documentElement */
  compiled: CompiledTheme;
}

export interface ThemeBridgePayload {
  appearance: ResolvedAppearance;
  themeId: string;
  cssVars: Record<string, string>;
}

const WEB_THEME_CHANGED_EVENT = "keyline:theme-changed";

let persistedSettings: ThemeSettings = readLocalStorageThemeSettings();
let previewSettingsState: ThemeSettings | null = null;
let previewAppearanceOverride: ResolvedAppearance | null = null;
let systemPrefersDark = readSystemPrefersDark();
let initialized = false;
let currentSnapshot: ThemeRuntimeSnapshot = buildSnapshot();

const listeners = new Set<() => void>();
const metaThemeColorOverrides = new Map<symbol, string>();

function resolveEffectiveMetaThemeColor(baseColor: string): string {
  let latest: string | undefined;
  for (const color of metaThemeColorOverrides.values()) {
    latest = color;
  }
  return latest ?? baseColor;
}

function readSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

function readLocalStorageThemeSettings(): ThemeSettings {
  if (typeof window === "undefined") return { ...DEFAULT_THEME_SETTINGS, customThemes: [] };
  try {
    const raw = window.localStorage.getItem(THEME_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THEME_SETTINGS, customThemes: [] };
    return normalizeThemeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THEME_SETTINGS, customThemes: [] };
  }
}

function writeLocalStorageThemeSettings(settings: ThemeSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

function buildSnapshot(): ThemeRuntimeSnapshot {
  const effectiveSettings = previewSettingsState ?? persistedSettings;
  const resolvedAppearance =
    previewAppearanceOverride
    ?? resolveAppearance(effectiveSettings.appearanceMode, systemPrefersDark);
  const activeTheme = findActiveTheme(effectiveSettings);
  const compiled = compileThemeCssVariables(activeTheme, resolvedAppearance);
  return {
    settings: persistedSettings,
    effectiveSettings,
    isPreviewing: previewSettingsState !== null || previewAppearanceOverride !== null,
    systemPrefersDark,
    resolvedAppearance,
    activeTheme,
    allThemes: listAllThemes(persistedSettings),
    compiled,
  };
}

function updateMetaThemeColor(
  baseColor: string,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc?.head) return;
  const effectiveColor = resolveEffectiveMetaThemeColor(baseColor);
  const existing = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"][data-keyline-dynamic="true"]');
  const allThemeTags = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (
    existing
    && allThemeTags.length === 1
    && !existing.hasAttribute("media")
    && existing.content === effectiveColor
  ) {
    return;
  }
  // HTML/Safari uses the first matching <meta name="theme-color"> in document order,
  // and iOS WebKit often ignores in-place .content mutations on standalone PWAs.
  // Replace the node cleanly so native status-bar scrim updates repaint immediately.
  const fresh = doc.createElement("meta");
  fresh.name = "theme-color";
  fresh.content = effectiveColor;
  fresh.dataset.keylineDynamic = "true";
  for (const el of allThemeTags) {
    el.remove();
  }
  doc.head.appendChild(fresh);
}

export function setMetaThemeColorOverride(token: symbol, color: string | null): void {
  if (color === null) {
    if (!metaThemeColorOverrides.delete(token)) return;
  } else {
    if (metaThemeColorOverrides.get(token) === color) return;
    metaThemeColorOverrides.set(token, color);
  }
  updateMetaThemeColor(currentSnapshot.compiled.metaThemeColor);
}

export function applyCompiledThemeToDocument(
  snapshot: ThemeRuntimeSnapshot,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc?.documentElement) return;
  const root = doc.documentElement;
  const { effectiveSettings, resolvedAppearance, compiled } = snapshot;

  // Apply explicit appearance attribute when forced (or during explicit preview override);
  // remove it in "system" mode so native @media (prefers-color-scheme: dark) works seamlessly.
  if (previewAppearanceOverride) {
    root.setAttribute("data-keyline-appearance", previewAppearanceOverride);
  } else if (effectiveSettings.appearanceMode === "system") {
    root.removeAttribute("data-keyline-appearance");
  } else {
    root.setAttribute("data-keyline-appearance", resolvedAppearance);
  }

  root.setAttribute("data-keyline-theme", compiled.theme.id);

  // Sync managed CSS variables cleanly with zero stale leftovers.
  const nextVars = compiled.variables;
  for (const name of MANAGED_THEME_CSS_VARS) {
    const val = nextVars[name];
    if (val !== undefined) {
      if (root.style.getPropertyValue(name) !== val) {
        root.style.setProperty(name, val);
      }
    } else if (root.style.getPropertyValue(name) !== "") {
      root.style.removeProperty(name);
    }
  }

  updateMetaThemeColor(compiled.metaThemeColor, doc);
}

function commitSnapshot(): void {
  currentSnapshot = buildSnapshot();
  applyCompiledThemeToDocument(currentSnapshot);
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // isolate subscriber errors
    }
  }
}

export function getThemeRuntimeSnapshot(): ThemeRuntimeSnapshot {
  return currentSnapshot;
}

export function getActiveThemeBridgePayload(): ThemeBridgePayload {
  const snap = currentSnapshot;
  return {
    appearance: snap.resolvedAppearance,
    themeId: snap.compiled.theme.id,
    cssVars: { ...snap.compiled.pluginVariables },
  };
}

export function subscribeThemeRuntime(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Preview unsaved theme settings inside the current window without persisting.
 * Pass `null` to cancel preview and restore persisted settings.
 */
export function setThemePreview(
  nextSettings: ThemeSettings | null,
  appearanceOverride: ResolvedAppearance | null = null,
): void {
  previewSettingsState = nextSettings ? normalizeThemeSettings(nextSettings) : null;
  previewAppearanceOverride = nextSettings ? appearanceOverride : null;
  commitSnapshot();
}

/**
 * Persist theme settings to Tauri backend (or Web localStorage shim) and broadcast to all windows.
 */
export async function saveThemeSettings(next: ThemeSettings): Promise<ThemeSettings> {
  const normalized = normalizeThemeSettings(next);
  persistedSettings = normalized;
  previewSettingsState = null;
  previewAppearanceOverride = null;
  writeLocalStorageThemeSettings(normalized);
  commitSnapshot();

  try {
    const saved = await invoke<unknown>("theme_settings_save", { settings: normalized });
    if (saved && typeof saved === "object") {
      const reconciled = normalizeThemeSettings(saved);
      persistedSettings = reconciled;
      writeLocalStorageThemeSettings(reconciled);
      commitSnapshot();
      return reconciled;
    }
  } catch {
    // Fallback gracefully in standalone/web contexts where Tauri command isn't registered
    if (typeof window !== "undefined") {
      try {
        window.dispatchEvent(new CustomEvent(WEB_THEME_CHANGED_EVENT, { detail: normalized }));
      } catch {
        // ignore
      }
    }
  }
  return normalized;
}

export function setAppearanceMode(mode: AppearanceMode): Promise<ThemeSettings> {
  return saveThemeSettings({
    ...persistedSettings,
    appearanceMode: mode,
  });
}

export function setActiveThemeId(themeId: string): Promise<ThemeSettings> {
  return saveThemeSettings({
    ...persistedSettings,
    activeThemeId: themeId,
  });
}

/**
 * Initialize theme runtime once per window.
 * Synchronously applies cached localStorage theme to eliminate startup flash,
 * then hydrates from Tauri backend and subscribes to cross-window updates.
 */
export function initThemeRuntime(): () => void {
  systemPrefersDark = readSystemPrefersDark();
  persistedSettings = readLocalStorageThemeSettings();
  commitSnapshot();

  if (initialized || typeof window === "undefined") {
    return () => {};
  }
  initialized = true;

  const disposers: Array<() => void> = [];

  // 1. Watch OS prefers-color-scheme changes
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSchemeChange = (event: MediaQueryListEvent) => {
      systemPrefersDark = event.matches;
      commitSnapshot();
    };
    mq.addEventListener("change", onSchemeChange);
    disposers.push(() => mq.removeEventListener("change", onSchemeChange));
  }

  // 2. Watch localStorage cross-tab changes (Web Shell & fallback)
  const onStorage = (event: StorageEvent) => {
    if (event.key !== THEME_SETTINGS_STORAGE_KEY || !event.newValue) return;
    try {
      const incoming = normalizeThemeSettings(JSON.parse(event.newValue));
      persistedSettings = incoming;
      commitSnapshot();
    } catch {
      // ignore malformed storage values
    }
  };
  window.addEventListener("storage", onStorage);
  disposers.push(() => window.removeEventListener("storage", onStorage));

  const onWebEvent = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (!detail || typeof detail !== "object") return;
    persistedSettings = normalizeThemeSettings(detail);
    commitSnapshot();
  };
  window.addEventListener(WEB_THEME_CHANGED_EVENT, onWebEvent);
  disposers.push(() => window.removeEventListener(WEB_THEME_CHANGED_EVENT, onWebEvent));

  // 3. Hydrate from Tauri backend & listen for cross-window broadcasts
  if (isTauri()) {
    void invoke<unknown>("theme_settings_get")
      .then((loaded) => {
        if (!loaded || typeof loaded !== "object") return;
        const normalized = normalizeThemeSettings(loaded);
        persistedSettings = normalized;
        writeLocalStorageThemeSettings(normalized);
        commitSnapshot();
      })
      .catch(() => {});

    let unlisten: UnlistenFn | undefined;
    let active = true;
    void listen<unknown>("theme-settings-changed", (event) => {
      if (!active || !event.payload || typeof event.payload !== "object") return;
      const incoming = normalizeThemeSettings(event.payload);
      persistedSettings = incoming;
      writeLocalStorageThemeSettings(incoming);
      commitSnapshot();
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});

    disposers.push(() => {
      active = false;
      unlisten?.();
    });
  }

  return () => {
    initialized = false;
    disposers.forEach((fn) => fn());
  };
}

export function useThemeSettings() {
  const snapshot = useSyncExternalStore(
    subscribeThemeRuntime,
    getThemeRuntimeSnapshot,
    getThemeRuntimeSnapshot,
  );

  const updateAppearanceMode = useCallback((mode: AppearanceMode) => {
    return setAppearanceMode(mode);
  }, []);

  const updateActiveTheme = useCallback((themeId: string) => {
    return setActiveThemeId(themeId);
  }, []);

  const updateSettings = useCallback((next: ThemeSettings) => {
    return saveThemeSettings(next);
  }, []);

  const previewSettings = useCallback(
    (next: ThemeSettings | null, appearanceOverride: ResolvedAppearance | null = null) => {
      setThemePreview(next, appearanceOverride);
    },
    [],
  );

  return {
    ...snapshot,
    setAppearanceMode: updateAppearanceMode,
    setActiveThemeId: updateActiveTheme,
    saveSettings: updateSettings,
    previewSettings,
  };
}
