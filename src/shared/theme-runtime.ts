import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useSyncExternalStore } from "react";
import {
  BASE_FONT_SIZE_TOKENS,
  DEFAULT_FONT_SCALE,
  DEFAULT_THEME_SETTINGS,
  MANAGED_THEME_CSS_VARS,
  THEME_SETTINGS_STORAGE_KEY,
  compileThemeCssVariables,
  findActiveTheme,
  listAllThemes,
  normalizeFontScale,
  normalizeThemeSettings,
  resolveAppearance,
  stepFontScale,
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

export interface FontScaleShortcutEventDetail {
  action: "increase" | "decrease" | "reset";
  scale: number;
  changed: boolean;
}

const WEB_THEME_CHANGED_EVENT = "keyline:theme-changed";
export const FONT_SCALE_SHORTCUT_EVENT = "keyline:font-scale-shortcut";

const FIXED_FONT_SCALE_WINDOWS = new Set([
  "dynamic-island",
  "desktop-pet",
  "screenshot",
  "pinned-shot",
]);

let persistedSettings: ThemeSettings = readLocalStorageThemeSettings();
let previewSettingsState: ThemeSettings | null = null;
let previewAppearanceOverride: ResolvedAppearance | null = null;
let previewFontScaleOverride: number | null = null;
let systemPrefersDark = readSystemPrefersDark();
let initialized = false;
let shortcutsInstalled = false;
let saveGeneration = 0;
let inFlightSaves = 0;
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
  const baseEffective = previewSettingsState ?? persistedSettings;
  const effectiveFontScale = previewFontScaleOverride !== null
    ? normalizeFontScale(previewFontScaleOverride)
    : baseEffective.fontScale;
  const effectiveSettings = effectiveFontScale === baseEffective.fontScale
    ? baseEffective
    : { ...baseEffective, fontScale: effectiveFontScale };
  const resolvedAppearance =
    previewAppearanceOverride
    ?? resolveAppearance(effectiveSettings.appearanceMode, systemPrefersDark);
  const activeTheme = findActiveTheme(effectiveSettings);
  const compiled = compileThemeCssVariables(activeTheme, resolvedAppearance, effectiveSettings.fontScale);
  return {
    settings: persistedSettings,
    effectiveSettings,
    isPreviewing: previewSettingsState !== null || previewAppearanceOverride !== null || previewFontScaleOverride !== null,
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

  const isFixedFontWindow = FIXED_FONT_SCALE_WINDOWS.has(root.dataset.window ?? "");
  const effectiveFontScale = isFixedFontWindow
    ? DEFAULT_FONT_SCALE
    : normalizeFontScale(effectiveSettings.fontScale);
  if (Math.abs(effectiveFontScale - DEFAULT_FONT_SCALE) >= 0.001) {
    root.setAttribute("data-keyline-font-scale", String(effectiveFontScale));
  } else {
    root.removeAttribute("data-keyline-font-scale");
  }

  // Sync managed CSS variables cleanly with zero stale leftovers.
  const nextVars = compiled.variables;
  for (const name of MANAGED_THEME_CSS_VARS) {
    const val = name === "--keyline-font-scale" && isFixedFontWindow
      ? undefined
      : nextVars[name];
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
  const isFixedFontWindow =
    typeof document !== "undefined"
    && FIXED_FONT_SCALE_WINDOWS.has(document.documentElement.dataset.window ?? "");
  const cssVars: Record<string, string> = {};
  for (const [key, val] of Object.entries(snap.compiled.pluginVariables)) {
    if (
      isFixedFontWindow
      && (key === "--keyline-font-scale" || Object.prototype.hasOwnProperty.call(BASE_FONT_SIZE_TOKENS, key))
    ) {
      continue;
    }
    cssVars[key] = val;
  }
  return {
    appearance: snap.resolvedAppearance,
    themeId: snap.compiled.theme.id,
    cssVars,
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
 * Preview unsaved UI font scale inside the current window without persisting.
 * Pass `null` to cancel preview and restore persisted font scale.
 */
export function setFontScalePreview(scale: number | null): void {
  previewFontScaleOverride = scale === null ? null : normalizeFontScale(scale);
  commitSnapshot();
}

/**
 * Persist theme settings to Tauri backend (or Web localStorage shim) and broadcast to all windows.
 */
export async function saveThemeSettings(next: ThemeSettings): Promise<ThemeSettings> {
  const normalized = normalizeThemeSettings(next);
  const myGen = ++saveGeneration;
  inFlightSaves += 1;
  persistedSettings = normalized;
  previewSettingsState = null;
  previewAppearanceOverride = null;
  previewFontScaleOverride = null;
  writeLocalStorageThemeSettings(normalized);
  commitSnapshot();

  try {
    const saved = await invoke<unknown>("theme_settings_save", { settings: normalized });
    if (myGen !== saveGeneration) {
      return persistedSettings;
    }
    if (saved && typeof saved === "object") {
      const reconciled = normalizeThemeSettings(saved);
      persistedSettings = reconciled;
      writeLocalStorageThemeSettings(reconciled);
      commitSnapshot();
      return reconciled;
    }
  } catch {
    if (myGen !== saveGeneration) {
      return persistedSettings;
    }
    // Fallback gracefully in standalone/web contexts where Tauri command isn't registered
    if (typeof window !== "undefined") {
      try {
        window.dispatchEvent(new CustomEvent(WEB_THEME_CHANGED_EVENT, { detail: normalized }));
      } catch {
        // ignore
      }
    }
  } finally {
    inFlightSaves = Math.max(0, inFlightSaves - 1);
  }
  return persistedSettings;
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

export function setFontScale(scale: number): Promise<ThemeSettings> {
  return saveThemeSettings({
    ...persistedSettings,
    fontScale: normalizeFontScale(scale),
  });
}

export function adjustFontScale(deltaSteps: number): Promise<ThemeSettings> {
  const nextScale = stepFontScale(persistedSettings.fontScale, deltaSteps);
  return setFontScale(nextScale);
}

export function resetFontScale(): Promise<ThemeSettings> {
  return setFontScale(DEFAULT_FONT_SCALE);
}

function classifyFontScaleShortcut(event: KeyboardEvent, isMac: boolean): "increase" | "decrease" | "reset" | null {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) {
    return null;
  }
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return null;

  if (
    event.key === "+"
    || event.key === "="
    || event.code === "Equal"
    || event.code === "NumpadAdd"
  ) {
    return "increase";
  }
  if (
    !event.shiftKey
    && (event.key === "-" || event.code === "Minus" || event.code === "NumpadSubtract")
  ) {
    return "decrease";
  }
  if (
    !event.shiftKey
    && (event.key === "0" || event.code === "Digit0" || event.code === "Numpad0")
  ) {
    return "reset";
  }
  return null;
}

/**
 * Install Cmd/Ctrl + / - / 0 keyboard shortcuts to adjust UI font size cleanly.
 * Automatically ignores fixed-geometry overlay windows and open native <dialog> modals.
 */
export function installFontScaleShortcuts(): () => void {
  if (shortcutsInstalled || typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const windowLabel = document.documentElement.dataset.window ?? "";
  if (FIXED_FONT_SCALE_WINDOWS.has(windowLabel)) {
    return () => {};
  }
  shortcutsInstalled = true;
  const isMac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");

  const onKeyDown = (event: KeyboardEvent) => {
    if (FIXED_FONT_SCALE_WINDOWS.has(document.documentElement.dataset.window ?? "")) return;
    if (document.querySelector("dialog[open]")) return;
    const action = classifyFontScaleShortcut(event, isMac);
    if (!action) return;

    event.preventDefault();
    const prevScale = persistedSettings.fontScale;
    const nextScale =
      action === "increase"
        ? stepFontScale(prevScale, 1)
        : action === "decrease"
          ? stepFontScale(prevScale, -1)
          : DEFAULT_FONT_SCALE;
    const changed = Math.abs(nextScale - prevScale) >= 0.001;
    if (changed) {
      void setFontScale(nextScale);
    }
    try {
      const detail: FontScaleShortcutEventDetail = { action, scale: nextScale, changed };
      window.dispatchEvent(new CustomEvent(FONT_SCALE_SHORTCUT_EVENT, { detail }));
    } catch {
      // ignore CustomEvent errors
    }
  };

  window.addEventListener("keydown", onKeyDown);
  return () => {
    shortcutsInstalled = false;
    window.removeEventListener("keydown", onKeyDown);
  };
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
      if (!active || inFlightSaves > 0 || !event.payload || typeof event.payload !== "object") return;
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

  const updateFontScale = useCallback((scale: number) => {
    return setFontScale(scale);
  }, []);

  const stepFontScaleAction = useCallback((deltaSteps: number) => {
    return adjustFontScale(deltaSteps);
  }, []);

  const resetFontScaleAction = useCallback(() => {
    return resetFontScale();
  }, []);

  const previewFontScaleAction = useCallback((scale: number | null) => {
    setFontScalePreview(scale);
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
    fontScale: snapshot.effectiveSettings.fontScale,
    setAppearanceMode: updateAppearanceMode,
    setActiveThemeId: updateActiveTheme,
    setFontScale: updateFontScale,
    adjustFontScale: stepFontScaleAction,
    resetFontScale: resetFontScaleAction,
    previewFontScale: previewFontScaleAction,
    saveSettings: updateSettings,
    previewSettings,
  };
}
