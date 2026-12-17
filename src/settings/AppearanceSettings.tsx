import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import "../../packages/ui/modal.css";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { tr, useI18n } from "../shared/i18n";
import { useThemeSettings } from "../shared/theme-runtime";
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_ID,
  MAX_CUSTOM_THEMES,
  QUICK_ACCENT_SWATCHES,
  cloneThemeForCustomization,
  contrastRatio,
  deriveOppositeModePalette,
  findActiveTheme,
  generateHarmoniousPaletteFromAccent,
  hexWithAlpha,
  normalizeHexColor,
  parseImportedThemeJson,
  pickReadableForeground,
  serializeThemeExport,
  type AppearanceMode,
  type ResolvedAppearance,
  type ThemeBorderStrength,
  type ThemeDefinition,
  type ThemePalette,
} from "../shared/theme-system";
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsSwitch } from "./controls";
import "./appearance-settings.css";

function resolvePreviewPrimary(palette: ThemePalette, mode: ResolvedAppearance): { bg: string; fg: string } {
  const accentHex = normalizeHexColor(palette.accent) ?? (mode === "dark" ? "#64a9ff" : "#007aff");
  if (palette.primaryButton === "accent") {
    return { bg: accentHex, fg: pickReadableForeground(accentHex) };
  }
  if (palette.primaryButton && palette.primaryButton !== "monochrome") {
    const custom = normalizeHexColor(palette.primaryButton);
    if (custom) return { bg: custom, fg: pickReadableForeground(custom) };
  }
  return mode === "dark"
    ? { bg: "#f1f2f5", fg: "#141518" }
    : { bg: "#18191c", fg: "#ffffff" };
}

function ThemeMiniThumbnail({
  palette,
  mode,
}: {
  palette: ThemePalette;
  mode: ResolvedAppearance;
}) {
  const accentHex = normalizeHexColor(palette.accent) ?? (mode === "dark" ? "#64a9ff" : "#007aff");
  const primary = resolvePreviewPrimary(palette, mode);
  const hairline = hexWithAlpha(palette.textPrimary, mode === "dark" ? 0.14 : 0.1);

  return (
    <div
      className="kl-theme-mini"
      style={{ background: palette.canvas, borderColor: hairline }}
      aria-hidden="true"
    >
      <div className="kl-theme-mini-sidebar" style={{ background: palette.sidebar }}>
        <div className="kl-theme-mini-dots">
          <span style={{ background: palette.textSecondary }} />
          <span style={{ background: palette.textSecondary }} />
          <span style={{ background: palette.textSecondary }} />
        </div>
        <div className="kl-theme-mini-nav" style={{ background: hexWithAlpha(accentHex, 0.24) }} />
        <div className="kl-theme-mini-nav" style={{ background: hexWithAlpha(palette.textPrimary, 0.1), width: "78%" }} />
        <div className="kl-theme-mini-nav" style={{ background: hexWithAlpha(palette.textPrimary, 0.08), width: "64%" }} />
      </div>
      <div className="kl-theme-mini-main">
        <div className="kl-theme-mini-header">
          <div className="kl-theme-mini-title" style={{ background: palette.textPrimary, opacity: 0.85 }} />
          <div className="kl-theme-mini-badge" style={{ background: accentHex }} />
        </div>
        <div className="kl-theme-mini-bubble" style={{ background: palette.surface }}>
          <div className="kl-theme-mini-line" style={{ background: palette.textPrimary, width: "86%", opacity: 0.72 }} />
          <div className="kl-theme-mini-line" style={{ background: palette.textSecondary, width: "62%", opacity: 0.72 }} />
        </div>
        <div className="kl-theme-mini-footer">
          <div className="kl-theme-mini-input" style={{ background: palette.surface, border: `1px solid ${hairline}` }} />
          <div className="kl-theme-mini-cta" style={{ background: primary.bg }} />
        </div>
      </div>
    </div>
  );
}

function formatCustomThemeTag(tag?: string): string {
  const normalized = tag?.trim();
  if (!normalized || normalized === "自定义" || normalized.toLowerCase() === "custom") {
    return tr("自定义", "Custom");
  }
  if (normalized === "导入" || normalized.toLowerCase() === "imported") {
    return tr("导入", "Imported");
  }
  return normalized;
}

function ColorHexRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (nextHex: string) => void;
}) {
  const { tr, locale: _locale, isEn: _isEn } = useI18n();
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const pickerValue = normalizeHexColor(value) ?? "#007aff";

  return (
    <div className="kl-color-field">
      <div className="kl-color-field-copy">
        <span className="kl-color-field-label">{label}</span>
        {hint && <span className="kl-color-field-hint">{hint}</span>}
      </div>
      <div className="kl-color-input-group">
        <input
          type="color"
          className="kl-color-swatch-input"
          aria-label={tr("选择{label}", "Choose {label}", { label })}
          value={pickerValue}
          onChange={(event) => {
            const next = normalizeHexColor(event.target.value);
            if (next) onChange(next);
          }}
        />
        <input
          type="text"
          className="kl-hex-input"
          aria-label={tr("{label} 十六进制色值", "{label} hex color value", { label })}
          value={draft}
          spellCheck={false}
          maxLength={7}
          onChange={(event) => {
            const raw = event.target.value;
            setDraft(raw);
            const normalized = normalizeHexColor(raw);
            if (normalized) onChange(normalized);
          }}
          onBlur={() => {
            const normalized = normalizeHexColor(draft);
            if (normalized) {
              setDraft(normalized);
              onChange(normalized);
            } else {
              setDraft(value);
            }
          }}
        />
      </div>
    </div>
  );
}

function downloadJsonFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AppearanceSettings() {
  const { tr, locale, isEn } = useI18n();
  const {
    settings,
    systemPrefersDark,
    resolvedAppearance,
    allThemes,
    setAppearanceMode,
    setActiveThemeId,
    saveSettings,
    previewSettings,
  } = useThemeSettings();

  const rootRef = useRef<HTMLElement | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const noticeTimerRef = useRef<number | null>(null);

  // Drill-down Studio subview state (replaces overview cleanly instead of expanding off-screen)
  const [editingTheme, setEditingTheme] = useState<ThemeDefinition | null>(null);
  const [editingIsNew, setEditingIsNew] = useState(false);
  const [starterBaseId, setStarterBaseId] = useState<string>(DEFAULT_THEME_ID);
  const [studioTab, setStudioTab] = useState<ResolvedAppearance>(resolvedAppearance);
  const [liveWindowPreview, setLiveWindowPreview] = useState(true);

  // Centered native Modal dialogs for Import / Export
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [exportTheme, setExportTheme] = useState<ThemeDefinition | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const persistedActiveTheme = useMemo(() => findActiveTheme(settings), [settings]);

  const scrollStageToTop = useCallback(() => {
    const scroller = rootRef.current?.closest(".pp-settings-scroll, .settings-content");
    if (scroller) {
      scroller.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
    }
  }, []);

  const flashNotice = useCallback((message: string, durationMs = 2200) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(message);
    if (message) {
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice((curr) => (curr === message ? "" : curr));
      }, durationMs);
    }
  }, []);

  // Revert any live preview if component unmounts without saving.
  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      previewSettings(null);
    };
  }, [previewSettings]);

  // Synchronize live preview while inside Theme Studio
  useEffect(() => {
    if (!editingTheme || !liveWindowPreview) {
      previewSettings(null);
      return;
    }
    const others = settings.customThemes.filter((t) => t.id !== editingTheme.id);
    previewSettings(
      {
        ...settings,
        activeThemeId: editingTheme.id,
        customThemes: [...others, editingTheme],
      },
      studioTab,
    );
  }, [editingTheme, liveWindowPreview, previewSettings, settings, studioTab]);

  const openNewThemeStudio = useCallback((baseTheme?: ThemeDefinition) => {
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(
        tr(
          "最多支持保存 {max} 个自定义主题，请先清理不再使用的主题。",
          "You can save up to {max} custom themes. Please remove an unused theme first.",
          { max: MAX_CUSTOM_THEMES },
        ),
      );
      return;
    }
    const source = baseTheme ?? persistedActiveTheme;
    setError("");
    setImportOpen(false);
    setExportTheme(null);
    const cloned = cloneThemeForCustomization(source, allThemes);
    setStarterBaseId(source.id);
    setEditingTheme(cloned);
    setEditingIsNew(true);
    setStudioTab(resolvedAppearance);
    requestAnimationFrame(scrollStageToTop);
  }, [allThemes, persistedActiveTheme, resolvedAppearance, scrollStageToTop, settings.customThemes.length, tr]);

  const openEditThemeStudio = useCallback((theme: ThemeDefinition) => {
    setError("");
    setImportOpen(false);
    setExportTheme(null);
    setEditingTheme({
      ...theme,
      light: { ...theme.light },
      dark: { ...theme.dark },
    });
    setEditingIsNew(false);
    setStudioTab(resolvedAppearance);
    requestAnimationFrame(scrollStageToTop);
  }, [resolvedAppearance, scrollStageToTop]);

  const closeStudio = useCallback(() => {
    setEditingTheme(null);
    setEditingIsNew(false);
    setError("");
    previewSettings(null);
    requestAnimationFrame(scrollStageToTop);
  }, [previewSettings, scrollStageToTop]);

  // Allow Escape to return cleanly from Studio subview when no JSON modal is open.
  useEffect(() => {
    if (!editingTheme || importOpen || exportTheme) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.repeat || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeStudio();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closeStudio, editingTheme, exportTheme, importOpen]);

  const applyStarterPresetInStudio = useCallback((preset: ThemeDefinition) => {
    setStarterBaseId(preset.id);
    setEditingTheme((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        light: { ...preset.light },
        dark: { ...preset.dark },
      };
    });
  }, []);

  const handleSaveStudio = useCallback(async () => {
    if (!editingTheme) return;
    const cleanName = editingTheme.name.trim();
    if (!cleanName) {
      setError(tr("请填写主题名称。", "Please enter a theme name."));
      return;
    }
    setError("");
    const now = Date.now();
    const savedTheme: ThemeDefinition = {
      ...editingTheme,
      name: cleanName.slice(0, 40),
      description: editingTheme.description?.trim().slice(0, 120) || undefined,
      builtin: false,
      updatedAt: now,
      createdAt: editingTheme.createdAt ?? now,
    };
    const exists = settings.customThemes.some((t) => t.id === savedTheme.id);
    const nextCustom = exists
      ? settings.customThemes.map((t) => (t.id === savedTheme.id ? savedTheme : t))
      : [...settings.customThemes, savedTheme];

    await saveSettings({
      ...settings,
      activeThemeId: savedTheme.id,
      customThemes: nextCustom,
    });
    setEditingTheme(null);
    setEditingIsNew(false);
    flashNotice(tr("已保存并应用「{name}」", 'Saved and applied "{name}"', { name: savedTheme.name }));
    requestAnimationFrame(scrollStageToTop);
  }, [editingTheme, flashNotice, saveSettings, scrollStageToTop, settings, tr]);

  const handleDeleteCustomTheme = useCallback(async (theme: ThemeDefinition) => {
    const nextCustom = settings.customThemes.filter((t) => t.id !== theme.id);
    const nextActiveId = settings.activeThemeId === theme.id ? DEFAULT_THEME_ID : settings.activeThemeId;
    if (exportTheme?.id === theme.id) {
      setExportTheme(null);
    }
    await saveSettings({
      ...settings,
      activeThemeId: nextActiveId,
      customThemes: nextCustom,
    });
    flashNotice(tr("已删除「{name}」", 'Deleted "{name}"', { name: theme.name }));
  }, [exportTheme?.id, flashNotice, saveSettings, settings, tr]);

  const handleDuplicateCustomTheme = useCallback(async (theme: ThemeDefinition) => {
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(
        tr(
          "最多支持保存 {max} 个自定义主题。",
          "You can save up to {max} custom themes.",
          { max: MAX_CUSTOM_THEMES },
        ),
      );
      return;
    }
    const copy = cloneThemeForCustomization(theme, allThemes);
    await saveSettings({
      ...settings,
      activeThemeId: copy.id,
      customThemes: [...settings.customThemes, copy],
    });
    flashNotice(tr("已复制为「{name}」", 'Duplicated as "{name}"', { name: copy.name }));
  }, [allThemes, flashNotice, saveSettings, settings, tr]);

  const handleImportFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 256 * 1024) {
      setError(tr("主题文件不能超过 256 KB。", "Theme file must not exceed 256 KB."));
      return;
    }
    void file.text().then((content) => {
      setImportText(content);
      setError("");
    }).catch(() => {
      setError(tr("无法读取所选 JSON 文件。", "Unable to read the selected JSON file."));
    });
  }, [tr]);

  const parsedImport = useMemo(() => {
    if (!importText.trim()) return null;
    return parseImportedThemeJson(importText, allThemes);
  }, [allThemes, importText, locale]);

  const handleConfirmImport = useCallback(async () => {
    if (!parsedImport || !parsedImport.ok) {
      setError(
        parsedImport && !parsedImport.ok
          ? parsedImport.error
          : tr("请粘贴或选择有效的主题 JSON。", "Please paste or choose a valid theme JSON."),
      );
      return;
    }
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(
        tr(
          "最多支持保存 {max} 个自定义主题，请先清理后再导入。",
          "You can save up to {max} custom themes. Please remove one before importing.",
          { max: MAX_CUSTOM_THEMES },
        ),
      );
      return;
    }
    setError("");
    const imported = parsedImport.theme;
    await saveSettings({
      ...settings,
      activeThemeId: imported.id,
      customThemes: [...settings.customThemes, imported],
    });
    setImportOpen(false);
    setImportText("");
    flashNotice(tr("已导入并应用「{name}」", 'Imported and applied "{name}"', { name: imported.name }));
  }, [flashNotice, parsedImport, saveSettings, settings, tr]);

  const exportJson = useMemo(() => (exportTheme ? serializeThemeExport(exportTheme) : ""), [exportTheme, locale]);

  const handleCopyExportJson = useCallback(async (theme: ThemeDefinition) => {
    const json = serializeThemeExport(theme);
    await copyTextToClipboard(json);
    flashNotice(tr("已复制「{name}」主题 JSON", 'Copied JSON for "{name}"', { name: theme.name }));
  }, [flashNotice, tr]);

  const handleDownloadExportJson = useCallback((theme: ThemeDefinition) => {
    const json = serializeThemeExport(theme);
    const safeName = theme.id.replace(/[^a-z0-9_-]+/gi, "-") || "keyline-theme";
    const filename = `${safeName}.keyline-theme.json`;
    downloadJsonFile(filename, json);
    flashNotice(tr("已导出 {filename}", "Exported {filename}", { filename }));
  }, [flashNotice, tr]);

  const updateStudioPalette = useCallback((patch: Partial<ThemePalette>) => {
    setEditingTheme((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [studioTab]: {
          ...prev[studioTab],
          ...patch,
        },
      };
    });
  }, [studioTab]);

  const studioPalette = editingTheme ? editingTheme[studioTab] : null;
  const studioContrast = useMemo(() => {
    if (!studioPalette) return null;
    const textRatio = contrastRatio(studioPalette.textPrimary, studioPalette.canvas);
    const secondaryRatio = contrastRatio(studioPalette.textSecondary, studioPalette.canvas);
    const grade = textRatio >= 7 ? "aaa" : textRatio >= 4.5 ? "aa" : "low";
    return {
      textRatio: Math.round(textRatio * 10) / 10,
      secondaryRatio: Math.round(secondaryRatio * 10) / 10,
      grade,
    };
  }, [studioPalette]);

  const modeOptions: readonly { mode: AppearanceMode; label: string; sub: string }[] = [
    {
      mode: "system",
      label: tr("跟随系统", "Follow System"),
      sub: systemPrefersDark
        ? tr("当前系统：深色", "System now: Dark")
        : tr("当前系统：浅色", "System now: Light"),
    },
    { mode: "light", label: tr("浅色", "Light"), sub: tr("始终保持明亮外观", "Always use light appearance") },
    { mode: "dark", label: tr("深色", "Dark"), sub: tr("始终保持深邃外观", "Always use dark appearance") },
  ];

  // Shared Import / Export Modals rendered cleanly in both overview and studio views
  const jsonModals = (
    <>
      <Modal
        open={importOpen}
        className="kl-theme-json-modal"
        title={tr("导入主题包", "Import Theme Package")}
        description={tr(
          "选择本地 .json 主题文件，或直接粘贴他人分享的 Keyline 主题 JSON。",
          "Choose a local .json theme file, or paste a Keyline theme JSON shared with you.",
        )}
        onCancel={() => {
          setImportOpen(false);
          setImportText("");
          setError("");
        }}
        actions={
          <>
            <button
              type="button"
              className="kl-btn-secondary"
              onClick={() => {
                setImportOpen(false);
                setImportText("");
                setError("");
              }}
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="kl-btn-primary"
              disabled={!parsedImport?.ok}
              onClick={() => { void handleConfirmImport(); }}
            >
              {tr("导入并应用", "Import & Apply")}
            </button>
          </>
        }
      >
        <div className="kl-json-modal-body">
          <div className="kl-json-modal-toolbar">
            <span className="kl-color-field-hint">
              {tr(
                "支持双模式完整主题或单模式色板（自动补全另一模式）",
                "Supports dual-mode themes or single-mode palettes (missing mode auto-generated)",
              )}
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="kl-hidden-file-input"
              onChange={handleImportFileChange}
            />
            <button
              type="button"
              className="kl-btn-secondary"
              onClick={() => fileInputRef.current?.click()}
            >
              {tr("选择 JSON 文件", "Choose JSON File")}
            </button>
          </div>
          <textarea
            className="kl-json-textarea"
            value={importText}
            spellCheck={false}
            placeholder={
              isEn
                ? '{\n  "format": "keyline-theme",\n  "version": 1,\n  "theme": {\n    "name": "My Theme",\n    "light": { "canvas": "#faf7f0", "sidebar": "#f1ece0", ... },\n    "dark": { "canvas": "#1b1815", "sidebar": "#24201c", ... }\n  }\n}'
                : '{\n  "format": "keyline-theme",\n  "version": 1,\n  "theme": {\n    "name": "我的主题",\n    "light": { "canvas": "#faf7f0", "sidebar": "#f1ece0", ... },\n    "dark": { "canvas": "#1b1815", "sidebar": "#24201c", ... }\n  }\n}'
            }
            onChange={(event) => {
              setImportText(event.target.value);
              setError("");
            }}
          />
          {parsedImport && (
            parsedImport.ok ? (
              <div className="kl-contrast-strip">
                <span>{tr("校验通过：{name}", "Valid theme: {name}", { name: parsedImport.theme.name })}</span>
                <div className="kl-theme-swatches-mini">
                  <span className="kl-theme-swatch-dot" style={{ background: parsedImport.theme.light.canvas }} />
                  <span className="kl-theme-swatch-dot" style={{ background: parsedImport.theme.light.sidebar }} />
                  <span className="kl-theme-swatch-dot" style={{ background: parsedImport.theme.dark.canvas }} />
                  <span className="kl-theme-swatch-dot" style={{ background: parsedImport.theme.dark.sidebar }} />
                </div>
              </div>
            ) : (
              <p className="settings-error keyline-error-text" role="alert">
                {parsedImport.error}
              </p>
            )
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(exportTheme)}
        className="kl-theme-json-modal"
        title={
          exportTheme
            ? tr("导出主题：{name}", "Export Theme: {name}", { name: exportTheme.name })
            : tr("导出主题", "Export Theme")
        }
        description={tr(
          "标准 Keyline 主题包包含浅色与深色完整色板，可直接发给他人导入。",
          "Standard Keyline theme packages include full light and dark palettes ready to share and import.",
        )}
        onCancel={() => setExportTheme(null)}
        actions={
          exportTheme ? (
            <>
              <button
                type="button"
                className="kl-btn-secondary"
                onClick={() => setExportTheme(null)}
              >
                {tr("关闭", "Close")}
              </button>
              <button
                type="button"
                className="kl-btn-secondary"
                onClick={() => { void handleCopyExportJson(exportTheme); }}
              >
                {tr("复制 JSON", "Copy JSON")}
              </button>
              <button
                type="button"
                className="kl-btn-primary"
                onClick={() => handleDownloadExportJson(exportTheme)}
              >
                {tr("下载 .json 文件", "Download .json")}
              </button>
            </>
          ) : null
        }
      >
        <div className="kl-json-modal-body">
          <textarea
            className="kl-json-textarea"
            readOnly
            value={exportJson}
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
      </Modal>
    </>
  );

  // Focused Drill-Down Theme Studio Subview
  if (editingTheme && studioPalette) {
    const accentHex = normalizeHexColor(studioPalette.accent)
      ?? (studioTab === "dark" ? "#64a9ff" : "#007aff");
    const primary = resolvePreviewPrimary(studioPalette, studioTab);
    const hairline = hexWithAlpha(
      studioPalette.textPrimary,
      studioPalette.borderStrength === "strong"
        ? (studioTab === "dark" ? 0.28 : 0.22)
        : (studioTab === "dark" ? 0.12 : 0.09),
    );

    return (
      <section ref={rootRef} className="settings-page kl-theme-page kl-studio-subview" aria-label={tr("自定义主题工坊", "Custom Theme Studio")}>
        <div className="kl-studio-nav-bar">
          <div className="kl-studio-nav-left">
            <button type="button" className="kl-studio-back-btn" onClick={closeStudio}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 3.5 5.5 8l4.5 4.5" />
              </svg>
              <span>{tr("返回外观与主题", "Back to Appearance & Themes")}</span>
            </button>
            <span className="kl-studio-nav-title">
              {editingIsNew
                ? tr("新建自定义主题", "New Custom Theme")
                : tr("编辑「{name}」", 'Edit "{name}"', { name: editingTheme.name || tr("未命名", "Untitled") })}
            </span>
          </div>
          <div className="kl-studio-nav-right">
            <label className="kl-studio-preview-toggle">
              <span>{tr("实时预览", "Live Preview")}</span>
              <SettingsSwitch
                checked={liveWindowPreview}
                aria-label={tr("实时应用到当前窗口", "Apply live preview to this window")}
                onChange={(event) => setLiveWindowPreview(event.target.checked)}
              />
            </label>
            <button type="button" className="kl-btn-secondary" onClick={closeStudio}>
              {tr("取消", "Cancel")}
            </button>
            <button type="button" className="kl-btn-primary" onClick={() => { void handleSaveStudio(); }}>
              {tr("保存并应用", "Save & Apply")}
            </button>
          </div>
        </div>

        {notice && <span className="settings-saved" role="status">{notice}</span>}
        {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

        {editingIsNew && (
          <SettingsGroup>
            <div className="kl-studio-starter-bar" role="group" aria-label={tr("选择起步预设", "Choose starter preset")}>
              <span className="kl-studio-starter-label">{tr("起步预设", "Starter Preset")}</span>
              {BUILTIN_THEMES.map((preset) => {
                const sample = studioTab === "dark" ? preset.dark : preset.light;
                const dotColor = normalizeHexColor(sample.accent) ?? (studioTab === "dark" ? "#64a9ff" : "#007aff");
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="kl-studio-starter-chip"
                    aria-pressed={starterBaseId === preset.id}
                    onClick={() => applyStarterPresetInStudio(preset)}
                  >
                    <span className="kl-theme-swatch-dot" style={{ background: dotColor }} aria-hidden="true" />
                    <span>{preset.name}</span>
                  </button>
                );
              })}
            </div>
          </SettingsGroup>
        )}

        <SettingsGroup>
          <div className="kl-studio-wrap">
            <div className="kl-studio-meta-grid">
              <div className="kl-studio-field">
                <label htmlFor="kl-theme-name-input">{tr("主题名称", "Theme Name")}</label>
                <SettingsInput
                  id="kl-theme-name-input"
                  value={editingTheme.name}
                  maxLength={40}
                  placeholder={tr("例如：午夜极光 / 奶油书纸", "e.g., Midnight Aurora / Warm Paper")}
                  onChange={(event) => {
                    const nextName = event.target.value;
                    setEditingTheme((prev) => (prev ? { ...prev, name: nextName } : prev));
                  }}
                />
              </div>
              <div className="kl-studio-field">
                <label htmlFor="kl-theme-desc-input">{tr("主题说明（可选）", "Description (Optional)")}</label>
                <SettingsInput
                  id="kl-theme-desc-input"
                  value={editingTheme.description ?? ""}
                  maxLength={120}
                  placeholder={tr("简单描述这套配色的风格与适用场景", "Briefly describe the style and ideal use case")}
                  onChange={(event) => {
                    const nextDesc = event.target.value;
                    setEditingTheme((prev) => (prev ? { ...prev, description: nextDesc } : prev));
                  }}
                />
              </div>
            </div>

            {/* Live Embedded Mini Workbench Preview */}
            <div
              className="kl-studio-stage"
              style={{
                background: studioPalette.canvas,
                color: studioPalette.textPrimary,
                borderColor: hairline,
              }}
            >
              <div
                className="kl-studio-stage-side"
                style={{
                  background: studioPalette.sidebar,
                  borderRight: `1px solid ${hairline}`,
                }}
              >
                <div className="kl-studio-stage-brand">
                  <span className="kl-studio-stage-brand-dot" style={{ background: accentHex }} />
                  <span>Keyline</span>
                </div>
                <div
                  className="kl-studio-stage-nav"
                  style={{
                    background: hexWithAlpha(accentHex, studioTab === "dark" ? 0.22 : 0.14),
                    color: accentHex,
                    fontWeight: 600,
                  }}
                >
                  {tr("任务指挥台", "Task Workspace")}
                </div>
                <div className="kl-studio-stage-nav" style={{ color: studioPalette.textSecondary }}>
                  {tr("伙伴对话", "Partner Chat")}
                </div>
                <div className="kl-studio-stage-nav" style={{ color: studioPalette.textSecondary }}>
                  {tr("工具与自动化", "Tools & Automations")}
                </div>
              </div>
              <div className="kl-studio-stage-main">
                <div className="kl-studio-stage-head" style={{ borderBottomColor: hairline }}>
                  <span className="kl-studio-stage-title">{editingTheme.name.trim() || tr("未命名主题", "Untitled Theme")}</span>
                  <span
                    className="kl-studio-stage-chip"
                    style={{
                      background: hexWithAlpha(accentHex, studioTab === "dark" ? 0.2 : 0.13),
                      color: accentHex,
                    }}
                  >
                    {studioTab === "dark" ? tr("深色预览", "Dark Preview") : tr("浅色预览", "Light Preview")}
                  </span>
                </div>
                <div
                  className="kl-studio-stage-card"
                  style={{
                    background: studioPalette.surface,
                    border: `1px solid ${hairline}`,
                  }}
                >
                  <div className="kl-studio-stage-card-title">{tr("正文与卡片层次示例", "Body & Card Hierarchy Sample")}</div>
                  <div
                    className="kl-studio-stage-card-body"
                    style={{ color: studioPalette.textSecondary }}
                  >
                    {tr(
                      "主画布、侧栏、表面卡片与强调色协同呈现，所有窗口、闪派浮窗和插件面板均会实时同步。",
                      "Canvas, sidebar, surface cards, and accent work together—synced live across all windows, Quick Dispatch, and plugin panels.",
                    )}
                  </div>
                </div>
                <div className="kl-studio-stage-bar">
                  <div
                    className="kl-studio-stage-input"
                    style={{
                      background: studioPalette.surface,
                      color: studioPalette.textSecondary,
                      border: `1px solid ${hairline}`,
                    }}
                  >
                    {tr("输入指令或提问…", "Type a command or ask a question…")}
                  </div>
                  <div
                    className="kl-studio-stage-btn"
                    style={{ background: primary.bg, color: primary.fg }}
                  >
                    {tr("发送", "Send")}
                  </div>
                </div>
              </div>
            </div>

            {studioContrast && (
              <div className="kl-contrast-strip">
                <span>{tr("实时可读性检测（WCAG 2.1）", "Live Readability Check (WCAG 2.1)")}</span>
                <div className="kl-contrast-pills">
                  <span className="kl-contrast-pill" data-grade={studioContrast.grade}>
                    {tr("正文对比度 {ratio}:1 · {grade}", "Text contrast {ratio}:1 · {grade}", {
                      ratio: studioContrast.textRatio,
                      grade: studioContrast.grade === "aaa"
                        ? tr("AAA 极佳", "AAA Excellent")
                        : studioContrast.grade === "aa"
                          ? tr("AA 清晰", "AA Clear")
                          : tr("对比度偏低", "Low Contrast"),
                    })}
                  </span>
                  <span className="kl-contrast-pill">
                    {tr("辅助文字 {ratio}:1", "Secondary text {ratio}:1", { ratio: studioContrast.secondaryRatio })}
                  </span>
                </div>
              </div>
            )}

            {/* Light / Dark Mode Tabs + Smart Generators */}
            <div className="kl-studio-palette-bar">
              <div className="kl-studio-tabs" role="tablist" aria-label={tr("编辑色板模式", "Edit palette mode")}>
                <button
                  type="button"
                  role="tab"
                  className="kl-studio-tab"
                  aria-selected={studioTab === "light"}
                  onClick={() => setStudioTab("light")}
                >
                  {tr("浅色配色", "Light Palette")}
                </button>
                <button
                  type="button"
                  role="tab"
                  className="kl-studio-tab"
                  aria-selected={studioTab === "dark"}
                  onClick={() => setStudioTab("dark")}
                >
                  {tr("深色配色", "Dark Palette")}
                </button>
              </div>
              <div className="kl-studio-smart-actions">
                <button
                  type="button"
                  className="kl-btn-secondary"
                  onClick={() => {
                    const seedAccent =
                      normalizeHexColor(studioPalette.accent)
                      ?? (studioTab === "dark" ? "#60a5fa" : "#2563eb");
                    updateStudioPalette(generateHarmoniousPaletteFromAccent(seedAccent, studioTab));
                    flashNotice(
                      studioTab === "dark"
                        ? tr("已根据强调色 {color} 生成协调深色方案", "Generated a harmonious dark palette from {color}", { color: seedAccent })
                        : tr("已根据强调色 {color} 生成协调浅色方案", "Generated a harmonious light palette from {color}", { color: seedAccent }),
                      1800,
                    );
                  }}
                >
                  {tr("由强调色自动配色", "Auto-Palette from Accent")}
                </button>
                <button
                  type="button"
                  className="kl-btn-secondary"
                  onClick={() => {
                    const otherMode: ResolvedAppearance = studioTab === "light" ? "dark" : "light";
                    const derived = deriveOppositeModePalette(studioPalette, otherMode);
                    setEditingTheme((prev) => (prev ? { ...prev, [otherMode]: derived } : prev));
                    flashNotice(
                      otherMode === "dark"
                        ? tr("已同步推导对应的深色配色", "Derived matching dark palette")
                        : tr("已同步推导对应的浅色配色", "Derived matching light palette"),
                      1800,
                    );
                  }}
                >
                  {studioTab === "light"
                    ? tr("同步推导深色", "Derive Dark Palette")
                    : tr("同步推导浅色", "Derive Light Palette")}
                </button>
              </div>
            </div>

            {/* Core Color Pickers */}
            <div className="kl-color-grid">
              <ColorHexRow
                label={tr("主画布背景", "Canvas Background")}
                hint={tr("窗口与内容区主底色", "Primary window and content backdrop")}
                value={studioPalette.canvas}
                onChange={(hex) => updateStudioPalette({ canvas: hex })}
              />
              <ColorHexRow
                label={tr("侧边栏背景", "Sidebar Background")}
                hint={tr("侧栏卡片与底部栏底色", "Sidebar cards and footer surface")}
                value={studioPalette.sidebar}
                onChange={(hex) => updateStudioPalette({ sidebar: hex })}
              />
              <ColorHexRow
                label={tr("控件与卡片表面", "Controls & Card Surface")}
                hint={tr("输入框、卡片与次级按钮", "Inputs, cards, and secondary buttons")}
                value={studioPalette.surface}
                onChange={(hex) => updateStudioPalette({ surface: hex })}
              />
              <ColorHexRow
                label={tr("主文字颜色", "Primary Text")}
                hint={tr("标题、正文与图标主色", "Headings, body copy, and primary icons")}
                value={studioPalette.textPrimary}
                onChange={(hex) => updateStudioPalette({ textPrimary: hex })}
              />
              <ColorHexRow
                label={tr("辅助文字颜色", "Secondary Text")}
                hint={tr("说明文案、时间与次级信息", "Descriptions, timestamps, and metadata")}
                value={studioPalette.textSecondary}
                onChange={(hex) => updateStudioPalette({ textSecondary: hex })}
              />

              <div className="kl-color-field">
                <div className="kl-color-field-copy">
                  <span className="kl-color-field-label">{tr("分割线对比度", "Divider Contrast")}</span>
                  <span className="kl-color-field-hint">{tr("控制边框与分隔线的明显程度", "Controls visibility of borders and hairlines")}</span>
                </div>
                <div className="kl-option-pills" role="group" aria-label={tr("分割线对比度", "Divider contrast")}>
                  {([
                    ["subtle", tr("柔和", "Subtle")],
                    ["normal", tr("标准", "Normal")],
                    ["strong", tr("高对比", "Strong")],
                  ] as readonly [ThemeBorderStrength, string][]).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className="kl-option-pill"
                      aria-pressed={(studioPalette.borderStrength ?? "normal") === val}
                      onClick={() => updateStudioPalette({ borderStrength: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="kl-color-field is-full">
                <div className="kl-color-field-top">
                  <div className="kl-color-field-copy">
                    <span className="kl-color-field-label">{tr("强调色（Accent）", "Accent Color")}</span>
                    <span className="kl-color-field-hint">{tr("聚焦描边、选中高亮、开关与链接色", "Focus rings, selection highlights, switches, and links")}</span>
                  </div>
                  <div className="kl-color-input-group">
                    <button
                      type="button"
                      className="kl-option-pill"
                      aria-pressed={studioPalette.accent === "system"}
                      onClick={() => updateStudioPalette({ accent: "system" })}
                    >
                      {tr("跟随系统", "Follow System")}
                    </button>
                    <input
                      type="color"
                      className="kl-color-swatch-input"
                      aria-label={tr("选择自定义强调色", "Choose custom accent color")}
                      value={normalizeHexColor(studioPalette.accent) ?? (studioTab === "dark" ? "#64a9ff" : "#007aff")}
                      onChange={(event) => {
                        const next = normalizeHexColor(event.target.value);
                        if (next) updateStudioPalette({ accent: next });
                      }}
                    />
                    <input
                      type="text"
                      className="kl-hex-input"
                      aria-label={tr("强调色十六进制色值", "Accent hex color value")}
                      value={studioPalette.accent === "system" ? "system" : studioPalette.accent}
                      spellCheck={false}
                      maxLength={7}
                      onChange={(event) => {
                        const raw = event.target.value.trim();
                        if (raw === "system") {
                          updateStudioPalette({ accent: "system" });
                          return;
                        }
                        const normalized = normalizeHexColor(raw);
                        if (normalized) updateStudioPalette({ accent: normalized });
                      }}
                    />
                  </div>
                </div>
                <div className="kl-quick-swatches" role="group" aria-label={tr("快捷强调色", "Quick accent swatches")}>
                  {QUICK_ACCENT_SWATCHES.map((swatch) => (
                    <button
                      key={swatch.value}
                      type="button"
                      className="kl-quick-swatch-btn"
                      title={swatch.label}
                      aria-label={swatch.label}
                      aria-pressed={studioPalette.accent.toLowerCase() === swatch.value.toLowerCase()}
                      style={{ background: swatch.value }}
                      onClick={() => updateStudioPalette({ accent: swatch.value })}
                    />
                  ))}
                </div>
              </div>

              <div className="kl-color-field is-full">
                <div className="kl-color-field-top">
                  <div className="kl-color-field-copy">
                    <span className="kl-color-field-label">{tr("主操作按钮风格", "Primary Button Style")}</span>
                    <span className="kl-color-field-hint">
                      {tr(
                        "发送、保存、确认等实底主按钮配色（文字自动保证高对比）",
                        "Fill color for primary actions like Send, Save, and Confirm (text contrast is ensured automatically)",
                      )}
                    </span>
                  </div>
                  <div className="kl-color-input-group">
                    <div className="kl-option-pills" role="group" aria-label={tr("主操作按钮风格", "Primary button style")}>
                      <button
                        type="button"
                        className="kl-option-pill"
                        aria-pressed={!studioPalette.primaryButton || studioPalette.primaryButton === "monochrome"}
                        onClick={() => updateStudioPalette({ primaryButton: "monochrome" })}
                      >
                        {tr("克制黑白", "Monochrome")}
                      </button>
                      <button
                        type="button"
                        className="kl-option-pill"
                        aria-pressed={studioPalette.primaryButton === "accent"}
                        onClick={() => updateStudioPalette({ primaryButton: "accent" })}
                      >
                        {tr("跟随强调色", "Match Accent")}
                      </button>
                      <button
                        type="button"
                        className="kl-option-pill"
                        aria-pressed={Boolean(
                          studioPalette.primaryButton
                          && studioPalette.primaryButton !== "monochrome"
                          && studioPalette.primaryButton !== "accent",
                        )}
                        onClick={() => {
                          const seed = normalizeHexColor(studioPalette.primaryButton)
                            ?? normalizeHexColor(studioPalette.accent)
                            ?? (studioTab === "dark" ? "#f1f2f5" : "#18191c");
                          updateStudioPalette({ primaryButton: seed });
                        }}
                      >
                        {tr("自定义", "Custom")}
                      </button>
                    </div>
                    {studioPalette.primaryButton
                      && studioPalette.primaryButton !== "monochrome"
                      && studioPalette.primaryButton !== "accent" && (
                        <input
                          type="color"
                          className="kl-color-swatch-input"
                          aria-label={tr("选择主按钮底色", "Choose primary button color")}
                          value={normalizeHexColor(studioPalette.primaryButton) ?? "#18191c"}
                          onChange={(event) => {
                            const next = normalizeHexColor(event.target.value);
                            if (next) updateStudioPalette({ primaryButton: next });
                          }}
                        />
                    )}
                  </div>
                </div>
              </div>
            </div>

            <details className="kl-studio-advanced">
              <summary>{tr("高级语义状态色（成功 / 警告 / 错误 / 信息，可选覆盖）", "Advanced Semantic Status Colors (Success / Warning / Error / Info, Optional)")}</summary>
              <div className="kl-studio-advanced-body">
                <div className="kl-color-grid">
                  <ColorHexRow
                    label={tr("成功状态色", "Success")}
                    value={studioPalette.statusSuccess ?? (studioTab === "dark" ? "#4ade80" : "#22c55e")}
                    onChange={(hex) => updateStudioPalette({ statusSuccess: hex })}
                  />
                  <ColorHexRow
                    label={tr("警告状态色", "Warning")}
                    value={studioPalette.statusWarning ?? (studioTab === "dark" ? "#fbbf24" : "#f59e0b")}
                    onChange={(hex) => updateStudioPalette({ statusWarning: hex })}
                  />
                  <ColorHexRow
                    label={tr("错误与危险色", "Error & Destructive")}
                    value={studioPalette.statusError ?? (studioTab === "dark" ? "#f87171" : "#ef4444")}
                    onChange={(hex) => updateStudioPalette({ statusError: hex })}
                  />
                  <ColorHexRow
                    label={tr("信息提示色", "Info")}
                    value={studioPalette.statusInfo ?? (studioTab === "dark" ? "#60a5fa" : "#3b82f6")}
                    onChange={(hex) => updateStudioPalette({ statusInfo: hex })}
                  />
                </div>
                <div>
                  <Button
                    variant="text"
                    size="small"
                    onClick={() => updateStudioPalette({
                      statusSuccess: undefined,
                      statusWarning: undefined,
                      statusError: undefined,
                      statusInfo: undefined,
                    })}
                  >
                    {tr("恢复默认语义色", "Reset Default Status Colors")}
                  </Button>
                </div>
              </div>
            </details>

            <div className="kl-studio-footer">
              <button
                type="button"
                className="kl-btn-secondary"
                onClick={() => setExportTheme(editingTheme)}
              >
                {tr("导出主题 JSON", "Export Theme JSON")}
              </button>
              <div className="settings-inline-controls">
                <button type="button" className="kl-btn-secondary" onClick={closeStudio}>
                  {tr("取消", "Cancel")}
                </button>
                <button type="button" className="kl-btn-primary" onClick={() => { void handleSaveStudio(); }}>
                  {tr("保存并应用", "Save & Apply")}
                </button>
              </div>
            </div>
          </div>
        </SettingsGroup>

        {jsonModals}
      </section>
    );
  }

  // Main Overview View
  return (
    <section ref={rootRef} className="settings-page kl-theme-page" aria-labelledby="appearance-settings-heading">
      <SettingsHeading
        id="appearance-settings-heading"
        title={tr("外观与主题", "Appearance & Themes")}
        description={tr(
          "独立切换浅色与深色模式、选用多套内置配色，或打造并导入导出你的专属自定义主题。",
          "Switch light and dark appearance independently, pick from built-in color palettes, or craft and share your own custom themes.",
        )}
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      />

      {error && (
        <p className="settings-error keyline-error-text" role="alert">
          {error}
        </p>
      )}

      {/* 1. Appearance Mode */}
      <SettingsGroup
        title={tr("外观模式", "Appearance Mode")}
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      >
        <div className="kl-appearance-mode-grid" role="group" aria-label={tr("外观模式选择", "Appearance mode selector")}>
          {modeOptions.map((item) => {
            const selected = settings.appearanceMode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                className="kl-appearance-mode-card"
                aria-pressed={selected}
                onClick={() => {
                  setError("");
                  void setAppearanceMode(item.mode).then(() => {
                    flashNotice(tr("外观已切换为「{label}」", 'Appearance set to "{label}"', { label: item.label }), 1800);
                  });
                }}
              >
                <div className="kl-mode-thumb" aria-hidden="true">
                  {(item.mode === "system" || item.mode === "light") && (
                    <div className="kl-mode-thumb-half is-light">
                      <div className="kl-mode-thumb-side" />
                      <div className="kl-mode-thumb-main">
                        <div className="kl-mode-thumb-line" />
                        <div className="kl-mode-thumb-line is-short" />
                        <div className="kl-mode-thumb-accent" />
                      </div>
                    </div>
                  )}
                  {(item.mode === "system" || item.mode === "dark") && (
                    <div className="kl-mode-thumb-half is-dark">
                      <div className="kl-mode-thumb-side" />
                      <div className="kl-mode-thumb-main">
                        <div className="kl-mode-thumb-line" />
                        <div className="kl-mode-thumb-line is-short" />
                        <div className="kl-mode-thumb-accent" />
                      </div>
                    </div>
                  )}
                </div>
                <div className="kl-mode-label-wrap">
                  <span className="kl-mode-label">{item.label}</span>
                  <span className="kl-mode-sub">{item.sub}</span>
                </div>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      {/* 2. Built-in Preset Themes */}
      <SettingsGroup title={tr("内置配色主题", "Built-in Themes")}>
        <div className="kl-theme-grid" role="list" aria-label={tr("内置配色主题", "Built-in themes")}>
          {BUILTIN_THEMES.map((theme) => {
            const isActive = settings.activeThemeId === theme.id;
            const previewPalette = resolvedAppearance === "dark" ? theme.dark : theme.light;
            const accentSwatch = normalizeHexColor(previewPalette.accent) ?? (resolvedAppearance === "dark" ? "#64a9ff" : "#007aff");
            return (
              <div
                key={theme.id}
                role="listitem"
                className="kl-theme-card"
                data-active={isActive ? "true" : undefined}
              >
                <button
                  type="button"
                  className="kl-theme-card-select"
                  aria-pressed={isActive}
                  onClick={() => {
                    setError("");
                    void setActiveThemeId(theme.id).then(() => {
                      flashNotice(tr("已切换主题「{name}」", 'Switched theme to "{name}"', { name: theme.name }), 1800);
                    });
                  }}
                >
                  <ThemeMiniThumbnail palette={previewPalette} mode={resolvedAppearance} />
                  <div className="kl-theme-card-meta">
                    <div className="kl-theme-card-head">
                      <span className="kl-theme-card-name">{theme.name}</span>
                      <span className="kl-theme-card-tag">{isActive ? tr("使用中", "Active") : theme.tag || tr("内置", "Built-in")}</span>
                    </div>
                    {theme.description && (
                      <span className="kl-theme-card-desc">{theme.description}</span>
                    )}
                  </div>
                </button>
                <div className="kl-theme-card-actions">
                  <div className="kl-theme-swatches-mini" aria-hidden="true">
                    <span className="kl-theme-swatch-dot" style={{ background: previewPalette.canvas }} />
                    <span className="kl-theme-swatch-dot" style={{ background: previewPalette.sidebar }} />
                    <span className="kl-theme-swatch-dot" style={{ background: accentSwatch }} />
                  </div>
                  <div className="kl-theme-card-btns is-quiet">
                    <button
                      type="button"
                      className="kl-theme-icon-action"
                      onClick={() => openNewThemeStudio(theme)}
                    >
                      {tr("微调配色", "Customize")}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SettingsGroup>

      {/* 3. Custom Themes Library (Single Clean Action Bar, Zero Duplicated CTAs) */}
      <SettingsGroup
        title={
          settings.customThemes.length > 0
            ? tr("自定义主题（{count}）", "Custom Themes ({count})", { count: settings.customThemes.length })
            : tr("自定义主题", "Custom Themes")
        }
        actions={
          <div className="settings-inline-controls">
            <button
              type="button"
              className="kl-btn-secondary"
              onClick={() => {
                setError("");
                setImportOpen(true);
              }}
            >
              {tr("导入 JSON", "Import JSON")}
            </button>
            <button
              type="button"
              className="kl-btn-primary"
              onClick={() => openNewThemeStudio()}
            >
              {tr("新建主题", "New Theme")}
            </button>
          </div>
        }
      >
        {settings.customThemes.length === 0 ? (
          <div className="kl-theme-empty-quiet">
            {tr(
              "暂未创建自定义主题。点击右上角「新建主题」或在任意预设卡片上点「微调配色」即可进入主题工坊，也可直接导入社区 JSON 主题包。",
              'No custom themes yet. Click "New Theme" above or "Customize" on any preset card to open Theme Studio, or import a community JSON theme package.',
            )}
          </div>
        ) : (
          <div className="kl-theme-grid" role="list" aria-label={tr("自定义主题", "Custom themes")}>
            {settings.customThemes.map((theme) => {
              const isActive = settings.activeThemeId === theme.id;
              const previewPalette = resolvedAppearance === "dark" ? theme.dark : theme.light;
              const accentSwatch = normalizeHexColor(previewPalette.accent) ?? (resolvedAppearance === "dark" ? "#64a9ff" : "#007aff");
              return (
                <div
                  key={theme.id}
                  role="listitem"
                  className="kl-theme-card"
                  data-active={isActive ? "true" : undefined}
                >
                  <button
                    type="button"
                    className="kl-theme-card-select"
                    aria-pressed={isActive}
                    onClick={() => {
                      setError("");
                      void setActiveThemeId(theme.id).then(() => {
                        flashNotice(tr("已切换主题「{name}」", 'Switched theme to "{name}"', { name: theme.name }), 1800);
                      });
                    }}
                  >
                    <ThemeMiniThumbnail palette={previewPalette} mode={resolvedAppearance} />
                    <div className="kl-theme-card-meta">
                      <div className="kl-theme-card-head">
                        <span className="kl-theme-card-name">{theme.name}</span>
                        <span className="kl-theme-card-tag">{isActive ? tr("使用中", "Active") : formatCustomThemeTag(theme.tag)}</span>
                      </div>
                      <span className="kl-theme-card-desc">
                        {theme.description || tr("自定义浅色与深色双模式主题", "Custom light & dark theme")}
                      </span>
                    </div>
                  </button>
                  <div className="kl-theme-card-actions">
                    <div className="kl-theme-swatches-mini" aria-hidden="true">
                      <span className="kl-theme-swatch-dot" style={{ background: previewPalette.canvas }} />
                      <span className="kl-theme-swatch-dot" style={{ background: previewPalette.sidebar }} />
                      <span className="kl-theme-swatch-dot" style={{ background: accentSwatch }} />
                    </div>
                    <div className="kl-theme-card-btns">
                      <button
                        type="button"
                        className="kl-theme-icon-action"
                        onClick={() => openEditThemeStudio(theme)}
                      >
                        {tr("编辑", "Edit")}
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action"
                        onClick={() => setExportTheme(theme)}
                      >
                        {tr("导出", "Export")}
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action"
                        onClick={() => { void handleDuplicateCustomTheme(theme); }}
                      >
                        {tr("复制", "Duplicate")}
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action is-danger"
                        onClick={() => { void handleDeleteCustomTheme(theme); }}
                      >
                        {tr("删除", "Delete")}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SettingsGroup>

      {jsonModals}
    </section>
  );
}
