import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useThemeSettings } from "../shared/theme-runtime";
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_ID,
  MAX_CUSTOM_THEMES,
  QUICK_ACCENT_SWATCHES,
  cloneThemeForCustomization,
  contrastRatio,
  deriveOppositeModePalette,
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
          aria-label={`选择${label}`}
          value={pickerValue}
          onChange={(event) => {
            const next = normalizeHexColor(event.target.value);
            if (next) onChange(next);
          }}
        />
        <input
          type="text"
          className="kl-hex-input"
          aria-label={`${label} 十六进制色值`}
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
  const {
    settings,
    systemPrefersDark,
    resolvedAppearance,
    activeTheme,
    allThemes,
    setAppearanceMode,
    setActiveThemeId,
    saveSettings,
    previewSettings,
  } = useThemeSettings();

  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const noticeTimerRef = useRef<number | null>(null);

  // Studio editor state
  const [editingTheme, setEditingTheme] = useState<ThemeDefinition | null>(null);
  const [editingIsNew, setEditingIsNew] = useState(false);
  const [studioTab, setStudioTab] = useState<ResolvedAppearance>(resolvedAppearance);
  const [liveWindowPreview, setLiveWindowPreview] = useState(true);

  // Import / Export drawer state
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [exportTheme, setExportTheme] = useState<ThemeDefinition | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

  // Ensure any live preview is reverted if component unmounts without saving.
  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      previewSettings(null);
    };
  }, [previewSettings]);

  // Synchronize live preview when editing a custom theme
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

  const openNewThemeStudio = useCallback((baseTheme: ThemeDefinition) => {
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(`最多支持保存 ${MAX_CUSTOM_THEMES} 个自定义主题，请先清理不再使用的主题。`);
      return;
    }
    setError("");
    setImportOpen(false);
    setExportTheme(null);
    const cloned = cloneThemeForCustomization(baseTheme, allThemes);
    setEditingTheme(cloned);
    setEditingIsNew(true);
    setStudioTab(resolvedAppearance);
  }, [allThemes, resolvedAppearance, settings.customThemes.length]);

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
  }, [resolvedAppearance]);

  const closeStudio = useCallback(() => {
    setEditingTheme(null);
    setEditingIsNew(false);
    previewSettings(null);
  }, [previewSettings]);

  const handleSaveStudio = useCallback(async () => {
    if (!editingTheme) return;
    const cleanName = editingTheme.name.trim();
    if (!cleanName) {
      setError("请填写主题名称。");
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
    flashNotice(`已保存并应用「${savedTheme.name}」`);
  }, [editingTheme, flashNotice, saveSettings, settings]);

  const handleDeleteCustomTheme = useCallback(async (theme: ThemeDefinition) => {
    const nextCustom = settings.customThemes.filter((t) => t.id !== theme.id);
    const nextActiveId = settings.activeThemeId === theme.id ? DEFAULT_THEME_ID : settings.activeThemeId;
    if (editingTheme?.id === theme.id) {
      setEditingTheme(null);
      previewSettings(null);
    }
    if (exportTheme?.id === theme.id) {
      setExportTheme(null);
    }
    await saveSettings({
      ...settings,
      activeThemeId: nextActiveId,
      customThemes: nextCustom,
    });
    flashNotice(`已删除「${theme.name}」`);
  }, [editingTheme?.id, exportTheme?.id, flashNotice, previewSettings, saveSettings, settings]);

  const handleDuplicateCustomTheme = useCallback(async (theme: ThemeDefinition) => {
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(`最多支持保存 ${MAX_CUSTOM_THEMES} 个自定义主题。`);
      return;
    }
    const copy = cloneThemeForCustomization(theme, allThemes);
    await saveSettings({
      ...settings,
      activeThemeId: copy.id,
      customThemes: [...settings.customThemes, copy],
    });
    flashNotice(`已复制为「${copy.name}」`);
  }, [allThemes, flashNotice, saveSettings, settings]);

  const handleImportFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 256 * 1024) {
      setError("主题文件不能超过 256 KB。");
      return;
    }
    void file.text().then((content) => {
      setImportText(content);
      setError("");
    }).catch(() => {
      setError("无法读取所选 JSON 文件。");
    });
  }, []);

  const parsedImport = useMemo(() => {
    if (!importText.trim()) return null;
    return parseImportedThemeJson(importText, allThemes);
  }, [allThemes, importText]);

  const handleConfirmImport = useCallback(async () => {
    if (!parsedImport || !parsedImport.ok) {
      setError(parsedImport && !parsedImport.ok ? parsedImport.error : "请粘贴或选择有效的主题 JSON。");
      return;
    }
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(`最多支持保存 ${MAX_CUSTOM_THEMES} 个自定义主题，请先清理后再导入。`);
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
    flashNotice(`已导入并应用「${imported.name}」`);
  }, [flashNotice, parsedImport, saveSettings, settings]);

  const exportJson = useMemo(() => (exportTheme ? serializeThemeExport(exportTheme) : ""), [exportTheme]);

  const handleCopyExportJson = useCallback(async (theme: ThemeDefinition) => {
    const json = serializeThemeExport(theme);
    await copyTextToClipboard(json);
    flashNotice(`已复制「${theme.name}」主题 JSON`);
  }, [flashNotice]);

  const handleDownloadExportJson = useCallback((theme: ThemeDefinition) => {
    const json = serializeThemeExport(theme);
    const safeName = theme.id.replace(/[^a-z0-9_-]+/gi, "-") || "keyline-theme";
    downloadJsonFile(`${safeName}.keyline-theme.json`, json);
    flashNotice(`已导出 ${safeName}.keyline-theme.json`);
  }, [flashNotice]);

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
    { mode: "system", label: "跟随系统", sub: systemPrefersDark ? "当前系统：深色" : "当前系统：浅色" },
    { mode: "light", label: "浅色", sub: "始终保持明亮外观" },
    { mode: "dark", label: "深色", sub: "始终保持深邃外观" },
  ];

  return (
    <section className="settings-page kl-theme-page" aria-labelledby="appearance-settings-heading">
      <SettingsHeading
        id="appearance-settings-heading"
        title="外观与主题"
        description="独立切换浅色与深色模式、选用多套内置配色，或打造并导入导出你的专属自定义主题。"
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      />

      {error && (
        <p className="settings-error keyline-error-text" role="alert">
          {error}
        </p>
      )}

      {/* 1. Appearance Mode */}
      <SettingsGroup title="外观模式">
        <div className="kl-appearance-mode-grid" role="group" aria-label="外观模式选择">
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
                    flashNotice(`外观已切换为「${item.label}」`, 1800);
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
      <SettingsGroup
        title="内置配色主题"
        actions={
          <Button
            variant="capsule"
            size="small"
            onClick={() => openNewThemeStudio(activeTheme)}
          >
            基于当前主题自定义
          </Button>
        }
      >
        <div className="kl-theme-grid" role="list" aria-label="内置配色主题">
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
                    if (editingTheme) closeStudio();
                    void setActiveThemeId(theme.id).then(() => {
                      flashNotice(`已切换主题「${theme.name}」`, 1800);
                    });
                  }}
                >
                  <ThemeMiniThumbnail palette={previewPalette} mode={resolvedAppearance} />
                  <div className="kl-theme-card-meta">
                    <div className="kl-theme-card-head">
                      <span className="kl-theme-card-name">{theme.name}</span>
                      <span className="kl-theme-card-tag">{isActive ? "使用中" : theme.tag || "内置"}</span>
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
                  <div className="kl-theme-card-btns">
                    <button
                      type="button"
                      className="kl-theme-icon-action"
                      onClick={() => openNewThemeStudio(theme)}
                    >
                      自定义
                    </button>
                    <button
                      type="button"
                      className="kl-theme-icon-action"
                      onClick={() => {
                        setImportOpen(false);
                        setExportTheme(theme);
                      }}
                    >
                      导出
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SettingsGroup>

      {/* 3. Custom Themes Library */}
      <SettingsGroup
        title={`自定义主题${settings.customThemes.length > 0 ? `（${settings.customThemes.length}）` : ""}`}
        actions={
          <div className="settings-inline-controls">
            <Button
              variant="capsule"
              size="small"
              onClick={() => {
                setExportTheme(null);
                setImportOpen((open) => !open);
                setError("");
              }}
            >
              {importOpen ? "收起导入" : "导入 JSON"}
            </Button>
            <Button
              variant="filled"
              size="small"
              onClick={() => openNewThemeStudio(activeTheme)}
            >
              新建主题
            </Button>
          </div>
        }
      >
        {settings.customThemes.length === 0 ? (
          <div className="kl-theme-empty">
            <div className="kl-theme-empty-copy">
              <strong>打造你的专属 Keyline 配色</strong>
              <span>支持分别微调浅色与深色色板、实时对比度校验，并一键导出为 JSON 主题包分享。</span>
            </div>
            <div className="kl-theme-empty-actions">
              <Button variant="capsule" size="small" onClick={() => setImportOpen(true)}>
                导入主题包
              </Button>
              <Button variant="filled" size="small" onClick={() => openNewThemeStudio(activeTheme)}>
                立即创建
              </Button>
            </div>
          </div>
        ) : (
          <div className="kl-theme-grid" role="list" aria-label="自定义主题">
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
                      if (editingTheme) closeStudio();
                      void setActiveThemeId(theme.id).then(() => {
                        flashNotice(`已切换主题「${theme.name}」`, 1800);
                      });
                    }}
                  >
                    <ThemeMiniThumbnail palette={previewPalette} mode={resolvedAppearance} />
                    <div className="kl-theme-card-meta">
                      <div className="kl-theme-card-head">
                        <span className="kl-theme-card-name">{theme.name}</span>
                        <span className="kl-theme-card-tag">{isActive ? "使用中" : theme.tag || "自定义"}</span>
                      </div>
                      <span className="kl-theme-card-desc">
                        {theme.description || "自定义浅色与深色双模式主题"}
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
                        编辑
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action"
                        onClick={() => {
                          setImportOpen(false);
                          setExportTheme(theme);
                        }}
                      >
                        导出
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action"
                        onClick={() => { void handleDuplicateCustomTheme(theme); }}
                      >
                        复制
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action is-danger"
                        onClick={() => { void handleDeleteCustomTheme(theme); }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SettingsGroup>

      {/* 4. Inline Custom Theme Studio Editor */}
      {editingTheme && studioPalette && (
        <SettingsGroup
          title={editingIsNew ? "新建自定义主题" : `编辑主题：${editingTheme.name}`}
          actions={
            <div className="kl-studio-actions">
              <label className="kl-studio-preview-toggle">
                <span>实时应用到当前窗口</span>
                <SettingsSwitch
                  checked={liveWindowPreview}
                  aria-label="实时应用到当前窗口"
                  onChange={(event) => setLiveWindowPreview(event.target.checked)}
                />
              </label>
              <Button variant="capsule" size="small" onClick={closeStudio}>
                取消
              </Button>
              <Button variant="filled" size="small" onClick={() => { void handleSaveStudio(); }}>
                保存并应用
              </Button>
            </div>
          }
        >
          <div className="kl-studio-wrap">
            <div className="kl-studio-meta-grid">
              <div className="kl-studio-field">
                <label htmlFor="kl-theme-name-input">主题名称</label>
                <SettingsInput
                  id="kl-theme-name-input"
                  value={editingTheme.name}
                  maxLength={40}
                  placeholder="例如：午夜极光 / 奶油书纸"
                  onChange={(event) => {
                    const nextName = event.target.value;
                    setEditingTheme((prev) => (prev ? { ...prev, name: nextName } : prev));
                  }}
                />
              </div>
              <div className="kl-studio-field">
                <label htmlFor="kl-theme-desc-input">主题说明（可选）</label>
                <SettingsInput
                  id="kl-theme-desc-input"
                  value={editingTheme.description ?? ""}
                  maxLength={120}
                  placeholder="简单描述这套配色的风格与适用场景"
                  onChange={(event) => {
                    const nextDesc = event.target.value;
                    setEditingTheme((prev) => (prev ? { ...prev, description: nextDesc } : prev));
                  }}
                />
              </div>
            </div>

            {/* Live Embedded Mini Workbench Preview */}
            {(() => {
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
                <>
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
                        任务指挥台
                      </div>
                      <div className="kl-studio-stage-nav" style={{ color: studioPalette.textSecondary }}>
                        伙伴对话
                      </div>
                      <div className="kl-studio-stage-nav" style={{ color: studioPalette.textSecondary }}>
                        工具与自动化
                      </div>
                    </div>
                    <div className="kl-studio-stage-main">
                      <div className="kl-studio-stage-head" style={{ borderBottomColor: hairline }}>
                        <span className="kl-studio-stage-title">{editingTheme.name.trim() || "未命名主题"}</span>
                        <span
                          className="kl-studio-stage-chip"
                          style={{
                            background: hexWithAlpha(accentHex, studioTab === "dark" ? 0.2 : 0.13),
                            color: accentHex,
                          }}
                        >
                          {studioTab === "dark" ? "深色预览" : "浅色预览"}
                        </span>
                      </div>
                      <div
                        className="kl-studio-stage-card"
                        style={{
                          background: studioPalette.surface,
                          border: `1px solid ${hairline}`,
                        }}
                      >
                        <div className="kl-studio-stage-card-title">正文与卡片层次示例</div>
                        <div
                          className="kl-studio-stage-card-body"
                          style={{ color: studioPalette.textSecondary }}
                        >
                          主画布、侧栏、表面卡片与强调色协同呈现，所有窗口、闪派浮窗和插件面板均会实时同步。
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
                          输入指令或提问…
                        </div>
                        <div
                          className="kl-studio-stage-btn"
                          style={{ background: primary.bg, color: primary.fg }}
                        >
                          发送
                        </div>
                      </div>
                    </div>
                  </div>

                  {studioContrast && (
                    <div className="kl-contrast-strip">
                      <span>实时可读性检测（WCAG 2.1）</span>
                      <div className="kl-contrast-pills">
                        <span className="kl-contrast-pill" data-grade={studioContrast.grade}>
                          正文对比度 {studioContrast.textRatio}:1 · {studioContrast.grade === "aaa" ? "AAA 极佳" : studioContrast.grade === "aa" ? "AA 清晰" : "对比度偏低"}
                        </span>
                        <span className="kl-contrast-pill">
                          辅助文字 {studioContrast.secondaryRatio}:1
                        </span>
                      </div>
                    </div>
                  )}
                </>
              );
            })()}

            {/* Light / Dark Mode Editor Switcher + Smart Generators */}
            <div className="kl-studio-palette-bar">
              <div className="kl-studio-tabs" role="tablist" aria-label="编辑色板模式">
                <button
                  type="button"
                  role="tab"
                  className="kl-studio-tab"
                  aria-selected={studioTab === "light"}
                  onClick={() => setStudioTab("light")}
                >
                  浅色配色
                </button>
                <button
                  type="button"
                  role="tab"
                  className="kl-studio-tab"
                  aria-selected={studioTab === "dark"}
                  onClick={() => setStudioTab("dark")}
                >
                  深色配色
                </button>
              </div>
              <div className="kl-studio-smart-actions">
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => {
                    const seedAccent =
                      normalizeHexColor(studioPalette.accent)
                      ?? (studioTab === "dark" ? "#60a5fa" : "#2563eb");
                    updateStudioPalette(generateHarmoniousPaletteFromAccent(seedAccent, studioTab));
                    flashNotice(`已根据强调色 ${seedAccent} 生成协调${studioTab === "dark" ? "深色" : "浅色"}方案`, 1800);
                  }}
                >
                  由强调色自动配色
                </Button>
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => {
                    const otherMode: ResolvedAppearance = studioTab === "light" ? "dark" : "light";
                    const derived = deriveOppositeModePalette(studioPalette, otherMode);
                    setEditingTheme((prev) => (prev ? { ...prev, [otherMode]: derived } : prev));
                    flashNotice(`已自动同步生成对应的${otherMode === "dark" ? "深色" : "浅色"}配色`, 1800);
                  }}
                >
                  同步推导{studioTab === "light" ? "深色" : "浅色"}配色
                </Button>
              </div>
            </div>

            {/* Core Color Pickers */}
            <div className="kl-color-grid">
              <ColorHexRow
                label="主画布背景"
                hint="窗口与内容区主底色"
                value={studioPalette.canvas}
                onChange={(hex) => updateStudioPalette({ canvas: hex })}
              />
              <ColorHexRow
                label="侧边栏背景"
                hint="侧栏卡片与底部栏底色"
                value={studioPalette.sidebar}
                onChange={(hex) => updateStudioPalette({ sidebar: hex })}
              />
              <ColorHexRow
                label="控件与卡片表面"
                hint="输入框、卡片与次级按钮"
                value={studioPalette.surface}
                onChange={(hex) => updateStudioPalette({ surface: hex })}
              />
              <ColorHexRow
                label="主文字颜色"
                hint="标题、正文与图标主色"
                value={studioPalette.textPrimary}
                onChange={(hex) => updateStudioPalette({ textPrimary: hex })}
              />
              <ColorHexRow
                label="辅助文字颜色"
                hint="说明文案、时间与次级信息"
                value={studioPalette.textSecondary}
                onChange={(hex) => updateStudioPalette({ textSecondary: hex })}
              />

              {/* Border Strength */}
              <div className="kl-color-field">
                <div className="kl-color-field-copy">
                  <span className="kl-color-field-label">分割线对比度</span>
                  <span className="kl-color-field-hint">控制边框与分隔线的明显程度</span>
                </div>
                <div className="kl-option-pills" role="group" aria-label="分割线对比度">
                  {([
                    ["subtle", "柔和"],
                    ["normal", "标准"],
                    ["strong", "高对比"],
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

              {/* Accent Color (Full width with quick swatches + system option) */}
              <div className="kl-color-field is-full">
                <div className="kl-color-field-top">
                  <div className="kl-color-field-copy">
                    <span className="kl-color-field-label">强调色（Accent）</span>
                    <span className="kl-color-field-hint">聚焦描边、选中高亮、开关与链接色</span>
                  </div>
                  <div className="kl-color-input-group">
                    <button
                      type="button"
                      className="kl-option-pill"
                      aria-pressed={studioPalette.accent === "system"}
                      onClick={() => updateStudioPalette({ accent: "system" })}
                    >
                      跟随系统强调色
                    </button>
                    <input
                      type="color"
                      className="kl-color-swatch-input"
                      aria-label="选择自定义强调色"
                      value={normalizeHexColor(studioPalette.accent) ?? (studioTab === "dark" ? "#64a9ff" : "#007aff")}
                      onChange={(event) => {
                        const next = normalizeHexColor(event.target.value);
                        if (next) updateStudioPalette({ accent: next });
                      }}
                    />
                    <input
                      type="text"
                      className="kl-hex-input"
                      aria-label="强调色十六进制色值"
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
                <div className="kl-quick-swatches" role="group" aria-label="快捷强调色">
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

              {/* Primary Button Style */}
              <div className="kl-color-field is-full">
                <div className="kl-color-field-top">
                  <div className="kl-color-field-copy">
                    <span className="kl-color-field-label">主操作按钮风格</span>
                    <span className="kl-color-field-hint">发送、保存、确认等实底主按钮配色（文字自动保证高对比）</span>
                  </div>
                  <div className="kl-color-input-group">
                    <div className="kl-option-pills" role="group" aria-label="主操作按钮风格">
                      <button
                        type="button"
                        className="kl-option-pill"
                        aria-pressed={!studioPalette.primaryButton || studioPalette.primaryButton === "monochrome"}
                        onClick={() => updateStudioPalette({ primaryButton: "monochrome" })}
                      >
                        克制黑白
                      </button>
                      <button
                        type="button"
                        className="kl-option-pill"
                        aria-pressed={studioPalette.primaryButton === "accent"}
                        onClick={() => updateStudioPalette({ primaryButton: "accent" })}
                      >
                        跟随强调色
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
                        自定义
                      </button>
                    </div>
                    {studioPalette.primaryButton
                      && studioPalette.primaryButton !== "monochrome"
                      && studioPalette.primaryButton !== "accent" && (
                        <input
                          type="color"
                          className="kl-color-swatch-input"
                          aria-label="选择主按钮底色"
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

            {/* Optional Advanced Semantic Status Colors */}
            <details className="kl-studio-advanced">
              <summary>高级语义状态色（成功 / 警告 / 错误 / 信息，可选覆盖）</summary>
              <div className="kl-studio-advanced-body">
                <div className="kl-color-grid">
                  <ColorHexRow
                    label="成功状态色"
                    value={studioPalette.statusSuccess ?? (studioTab === "dark" ? "#4ade80" : "#22c55e")}
                    onChange={(hex) => updateStudioPalette({ statusSuccess: hex })}
                  />
                  <ColorHexRow
                    label="警告状态色"
                    value={studioPalette.statusWarning ?? (studioTab === "dark" ? "#fbbf24" : "#f59e0b")}
                    onChange={(hex) => updateStudioPalette({ statusWarning: hex })}
                  />
                  <ColorHexRow
                    label="错误与危险色"
                    value={studioPalette.statusError ?? (studioTab === "dark" ? "#f87171" : "#ef4444")}
                    onChange={(hex) => updateStudioPalette({ statusError: hex })}
                  />
                  <ColorHexRow
                    label="信息提示色"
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
                    恢复默认语义色
                  </Button>
                </div>
              </div>
            </details>

            <div className="kl-studio-footer">
              <div className="settings-inline-controls">
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => { void handleCopyExportJson(editingTheme); }}
                >
                  复制主题 JSON
                </Button>
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => handleDownloadExportJson(editingTheme)}
                >
                  下载 .json 主题包
                </Button>
              </div>
              <div className="settings-inline-controls">
                <Button variant="capsule" size="small" onClick={closeStudio}>
                  取消
                </Button>
                <Button variant="filled" size="small" onClick={() => { void handleSaveStudio(); }}>
                  保存并应用
                </Button>
              </div>
            </div>
          </div>
        </SettingsGroup>
      )}

      {/* 5. JSON Import Panel */}
      {importOpen && (
        <SettingsGroup title="导入主题 JSON">
          <div className="kl-json-panel">
            <div className="kl-json-panel-head">
              <strong>粘贴 Keyline 主题 JSON，或从本地选择 `.json` 主题包</strong>
              <div className="settings-inline-controls">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="kl-hidden-file-input"
                  onChange={handleImportFileChange}
                />
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => fileInputRef.current?.click()}
                >
                  选择 JSON 文件
                </Button>
              </div>
            </div>
            <textarea
              className="kl-json-textarea"
              value={importText}
              spellCheck={false}
              placeholder={'{\n  "format": "keyline-theme",\n  "version": 1,\n  "theme": {\n    "name": "我的主题",\n    "light": { "canvas": "#faf7f0", "sidebar": "#f1ece0", ... },\n    "dark": { "canvas": "#1b1815", "sidebar": "#24201c", ... }\n  }\n}'}
              onChange={(event) => {
                setImportText(event.target.value);
                setError("");
              }}
            />
            {parsedImport && (
              parsedImport.ok ? (
                <div className="kl-contrast-strip">
                  <span>校验通过：{parsedImport.theme.name}（将自动导入为自定义主题）</span>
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
            <div className="kl-json-panel-actions">
              <Button variant="text" size="small" onClick={() => { setImportOpen(false); setImportText(""); }}>
                取消
              </Button>
              <Button
                variant="filled"
                size="small"
                disabled={!parsedImport?.ok}
                onClick={() => { void handleConfirmImport(); }}
              >
                导入并应用
              </Button>
            </div>
          </div>
        </SettingsGroup>
      )}

      {/* 6. JSON Export Panel */}
      {exportTheme && (
        <SettingsGroup title={`导出主题：${exportTheme.name}`}>
          <div className="kl-json-panel">
            <div className="kl-json-panel-head">
              <strong>标准 Keyline 主题包（可发给他人直接导入）</strong>
              <Button variant="text" size="small" onClick={() => setExportTheme(null)}>
                关闭
              </Button>
            </div>
            <textarea
              className="kl-json-textarea"
              readOnly
              value={exportJson}
              spellCheck={false}
              onFocus={(event) => event.currentTarget.select()}
            />
            <div className="kl-json-panel-actions">
              <span className="kl-color-field-hint">包含浅色与深色两套完整色板配置</span>
              <div className="settings-inline-controls">
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => { void handleCopyExportJson(exportTheme); }}
                >
                  复制 JSON
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  onClick={() => handleDownloadExportJson(exportTheme)}
                >
                  下载 .json 文件
                </Button>
              </div>
            </div>
          </div>
        </SettingsGroup>
      )}
    </section>
  );
}
