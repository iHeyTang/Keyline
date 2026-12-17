import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Modal } from "../../packages/ui/index.js";
import "../../packages/ui/modal.css";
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
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsSelect } from "./controls";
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

function ThemeModalPreview({
  name,
  palette,
  mode,
}: {
  name: string;
  palette: ThemePalette;
  mode: ResolvedAppearance;
}) {
  const isDark = mode === "dark";
  const accentHex = normalizeHexColor(palette.accent);
  const accentCss = accentHex ?? `var(--desktop-accent, ${isDark ? "#64a9ff" : "#007aff"})`;
  const primary = resolvePreviewPrimary(palette, mode);
  const primaryBg = palette.primaryButton === "accent" && !accentHex ? accentCss : primary.bg;
  const borderStrength = palette.borderStrength ?? "normal";
  const hairline = hexWithAlpha(
    palette.textPrimary,
    borderStrength === "strong"
      ? (isDark ? 0.28 : 0.22)
      : borderStrength === "subtle"
        ? (isDark ? 0.08 : 0.065)
        : (isDark ? 0.13 : 0.1),
  );
  const hairlineStrong = hexWithAlpha(
    palette.textPrimary,
    borderStrength === "strong"
      ? (isDark ? 0.42 : 0.36)
      : borderStrength === "subtle"
        ? (isDark ? 0.14 : 0.11)
        : (isDark ? 0.2 : 0.16),
  );
  const hoverFill = hexWithAlpha(palette.textPrimary, isDark ? 0.08 : 0.055);
  const selectedFill = hexWithAlpha(palette.textPrimary, isDark ? 0.13 : 0.085);
  const statusSuccess = palette.statusSuccess ?? (isDark ? "#4ade80" : "#22c55e");
  const statusWarning = palette.statusWarning ?? (isDark ? "#fbbf24" : "#f59e0b");
  const statusError = palette.statusError ?? (isDark ? "#f87171" : "#ef4444");
  const statusInfo = palette.statusInfo ?? (isDark ? "#60a5fa" : "#3b82f6");
  const textRatio = Math.round(contrastRatio(palette.textPrimary, palette.canvas) * 10) / 10;
  const ratioGrade = textRatio >= 7 ? "AAA" : textRatio >= 4.5 ? "AA" : "偏低";

  return (
    <div className="kl-preview-pane" aria-label="主题实时预览">
      <div
        className="kl-showcase-window"
        style={{
          background: palette.canvas,
          color: palette.textPrimary,
          borderColor: hairlineStrong,
        }}
      >
        {/* Left Sidebar */}
        <div
          className="kl-showcase-sidebar"
          style={{
            background: palette.sidebar,
            borderRightColor: hairline,
          }}
        >
          <div className="kl-showcase-lights" aria-hidden="true">
            <span className="is-red" />
            <span className="is-yellow" />
            <span className="is-green" />
          </div>
          <div className="kl-showcase-brand">Keyline</div>
          <div className="kl-showcase-nav-list">
            <div
              className="kl-showcase-nav-item is-active"
              style={{
                background: `color-mix(in srgb, ${accentCss} ${isDark ? 20 : 12}%, transparent)`,
                color: accentCss,
              }}
            >
              <span className="kl-showcase-dot" style={{ background: accentCss }} />
              <span>指挥台</span>
            </div>
            <div className="kl-showcase-nav-item" style={{ color: palette.textSecondary }}>
              <span>伙伴对话</span>
              <span
                className="kl-showcase-count"
                style={{ background: selectedFill, color: palette.textPrimary }}
              >
                3
              </span>
            </div>
            <div className="kl-showcase-nav-item" style={{ color: palette.textSecondary }}>
              <span>工具箱</span>
            </div>
            <div className="kl-showcase-nav-item" style={{ color: palette.textSecondary }}>
              <span>外观设置</span>
            </div>
          </div>

          <div
            className="kl-showcase-account"
            style={{ borderTopColor: hairline, color: palette.textSecondary }}
          >
            <span className="kl-showcase-dot" style={{ background: statusSuccess }} />
            <span>在线 · 已同步</span>
          </div>
        </div>

        {/* Right Main Desk */}
        <div className="kl-showcase-main">
          <div className="kl-showcase-topbar" style={{ borderBottomColor: hairline }}>
            <div className="kl-showcase-topbar-left">
              <span className="kl-showcase-title">{name.trim() || "未命名主题"}</span>
              <span
                className="kl-showcase-mode-tag"
                style={{ background: hoverFill, color: palette.textSecondary }}
              >
                {isDark ? "深色" : "浅色"}
              </span>
            </div>
            <span
              className="kl-showcase-mini-pill"
              style={{
                background: palette.surface,
                color: palette.textPrimary,
                borderColor: hairline,
              }}
            >
              筛选
            </span>
          </div>

          {/* Semantic Status Strip */}
          <div className="kl-showcase-statuses">
            {[
              { label: "运行中", color: statusInfo },
              { label: "已完成", color: statusSuccess },
              { label: "待确认", color: statusWarning },
              { label: "异常", color: statusError },
            ].map((item) => (
              <span
                key={item.label}
                className="kl-showcase-status-pill"
                style={{
                  background: hexWithAlpha(item.color, isDark ? 0.16 : 0.11),
                  color: item.color,
                }}
              >
                <span className="kl-showcase-dot" style={{ background: item.color }} />
                {item.label}
              </span>
            ))}
          </div>

          {/* Chat & Card Hierarchy */}
          <div className="kl-showcase-thread">
            <div className="kl-showcase-user-row">
              <span
                className="kl-showcase-user-bubble"
                style={{
                  background: selectedFill,
                  color: palette.textPrimary,
                }}
              >
                帮我整理今天的关键进展
              </span>
            </div>

            <div
              className="kl-showcase-card"
              style={{
                background: palette.surface,
                borderColor: hairline,
              }}
            >
              <div className="kl-showcase-card-head">
                <span className="kl-showcase-card-title">交付摘要卡片</span>
                <span className="kl-showcase-card-link" style={{ color: accentCss }}>
                  查看详情 →
                </span>
              </div>
              <p className="kl-showcase-card-body" style={{ color: palette.textSecondary }}>
                主画布与表面层次自然过渡，支持{" "}
                <span
                  className="kl-showcase-selection"
                  style={{
                    background: `color-mix(in srgb, ${accentCss} 26%, transparent)`,
                    color: palette.textPrimary,
                  }}
                >
                  选中文本高亮
                </span>{" "}
                与清晰分隔线。
              </p>
              <div className="kl-showcase-card-actions">
                <span
                  className="kl-showcase-btn-sec"
                  style={{
                    background: palette.canvas,
                    color: palette.textPrimary,
                    borderColor: hairlineStrong,
                  }}
                >
                  复制结果
                </span>
                <span
                  className="kl-showcase-btn-pri"
                  style={{ background: primaryBg, color: primary.fg }}
                >
                  立即执行
                </span>
              </div>
            </div>
          </div>

          {/* Mini Interactive Controls Row */}
          <div
            className="kl-showcase-controls-strip"
            style={{ borderTopColor: hairline }}
          >
            <div className="kl-showcase-ctrl">
              <span className="kl-showcase-switch" style={{ background: accentCss }}>
                <span className="kl-showcase-switch-thumb" />
              </span>
              <span style={{ color: palette.textSecondary }}>开关</span>
            </div>
            <div className="kl-showcase-ctrl">
              <span className="kl-showcase-check" style={{ background: accentCss }}>
                ✓
              </span>
              <span style={{ color: palette.textSecondary }}>已勾选</span>
            </div>
            <span
              className="kl-showcase-selected-chip"
              style={{ background: selectedFill, color: palette.textPrimary }}
            >
              选中态
            </span>
          </div>

          {/* Bottom Composer */}
          <div className="kl-showcase-composer" style={{ borderTopColor: hairline }}>
            <div
              className="kl-showcase-input"
              style={{
                background: palette.surface,
                color: palette.textSecondary,
                borderColor: hairline,
              }}
            >
              输入消息或 / 指令…
            </div>
            <span
              className="kl-showcase-send"
              style={{ background: primaryBg, color: primary.fg }}
            >
              发送
            </span>
          </div>
        </div>
      </div>

      <div className="kl-preview-foot">
        <span>实时同步当前窗口</span>
        <span className={textRatio < 4.5 ? "is-warn" : undefined}>
          正文对比度 {textRatio}:1 · {ratioGrade}
        </span>
      </div>
    </div>
  );
}

function FlatColorRow({
  label,
  value,
  warning,
  onChange,
}: {
  label: string;
  value: string;
  warning?: string;
  onChange: (nextHex: string) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const pickerValue = normalizeHexColor(value) ?? "#007aff";

  return (
    <div className="kl-editor-row">
      <div className="kl-editor-row-label-wrap">
        <span className="kl-editor-row-label">{label}</span>
        {warning && <span className="kl-contrast-warn">{warning}</span>}
      </div>
      <div className="kl-editor-row-control">
        <div className="kl-color-pair">
          <input
            type="color"
            className="kl-color-swatch"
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
            aria-label={`${label}色值`}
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
    allThemes,
    setAppearanceMode,
    setActiveThemeId,
    saveSettings,
    previewSettings,
  } = useThemeSettings();

  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const noticeTimerRef = useRef<number | null>(null);

  // Theme Editor Modal state
  const [editingTheme, setEditingTheme] = useState<ThemeDefinition | null>(null);
  const [editingIsNew, setEditingIsNew] = useState(false);
  const [starterBaseId, setStarterBaseId] = useState<string>(DEFAULT_THEME_ID);
  const [editorMode, setEditorMode] = useState<ResolvedAppearance>(resolvedAppearance);
  const [editorError, setEditorError] = useState("");
  const [copiedInModal, setCopiedInModal] = useState(false);

  // Import / Export Modal state
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [exportTheme, setExportTheme] = useState<ThemeDefinition | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const persistedActiveTheme = useMemo(() => findActiveTheme(settings), [settings]);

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

  // Live preview the theme currently open in the Editor Modal directly on the real app behind it.
  useEffect(() => {
    if (!editingTheme) {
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
      editorMode,
    );
  }, [editingTheme, editorMode, previewSettings, settings]);

  const openNewThemeModal = useCallback((baseTheme?: ThemeDefinition) => {
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(`最多支持保存 ${MAX_CUSTOM_THEMES} 个自定义主题，请先清理不再使用的主题。`);
      return;
    }
    const source = baseTheme ?? persistedActiveTheme;
    setError("");
    setEditorError("");
    setCopiedInModal(false);
    setImportOpen(false);
    setExportTheme(null);
    const cloned = cloneThemeForCustomization(source, allThemes);
    setStarterBaseId(source.id);
    setEditingTheme(cloned);
    setEditingIsNew(true);
    setEditorMode(resolvedAppearance);
  }, [allThemes, persistedActiveTheme, resolvedAppearance, settings.customThemes.length]);

  const openEditThemeModal = useCallback((theme: ThemeDefinition) => {
    setError("");
    setEditorError("");
    setCopiedInModal(false);
    setImportOpen(false);
    setExportTheme(null);
    setEditingTheme({
      ...theme,
      light: { ...theme.light },
      dark: { ...theme.dark },
    });
    setEditingIsNew(false);
    setEditorMode(resolvedAppearance);
  }, [resolvedAppearance]);

  const closeEditorModal = useCallback(() => {
    setEditingTheme(null);
    setEditingIsNew(false);
    setEditorError("");
    setCopiedInModal(false);
    previewSettings(null);
  }, [previewSettings]);

  const handleStarterChange = useCallback((presetId: string) => {
    const preset = BUILTIN_THEMES.find((t) => t.id === presetId);
    if (!preset) return;
    setStarterBaseId(preset.id);
    setEditingTheme((prev) => (
      prev ? { ...prev, light: { ...preset.light }, dark: { ...preset.dark } } : prev
    ));
  }, []);

  const handleSaveEditor = useCallback(async () => {
    if (!editingTheme) return;
    const cleanName = editingTheme.name.trim();
    if (!cleanName) {
      setEditorError("请填写主题名称。");
      return;
    }
    setEditorError("");
    const now = Date.now();
    const savedTheme: ThemeDefinition = {
      ...editingTheme,
      name: cleanName.slice(0, 40),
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
    if (exportTheme?.id === theme.id) {
      setExportTheme(null);
    }
    await saveSettings({
      ...settings,
      activeThemeId: nextActiveId,
      customThemes: nextCustom,
    });
    flashNotice(`已删除「${theme.name}」`);
  }, [exportTheme?.id, flashNotice, saveSettings, settings]);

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
    await copyTextToClipboard(serializeThemeExport(theme));
    flashNotice(`已复制「${theme.name}」主题 JSON`);
  }, [flashNotice]);

  const handleDownloadExportJson = useCallback((theme: ThemeDefinition) => {
    const json = serializeThemeExport(theme);
    const safeName = theme.id.replace(/[^a-z0-9_-]+/gi, "-") || "keyline-theme";
    downloadJsonFile(`${safeName}.keyline-theme.json`, json);
    flashNotice(`已导出 ${safeName}.keyline-theme.json`);
  }, [flashNotice]);

  const updateEditorPalette = useCallback((patch: Partial<ThemePalette>) => {
    setEditingTheme((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [editorMode]: {
          ...prev[editorMode],
          ...patch,
        },
      };
    });
  }, [editorMode]);

  const editorPalette = editingTheme ? editingTheme[editorMode] : null;
  const lowContrastWarning = useMemo(() => {
    if (!editorPalette) return undefined;
    const ratio = contrastRatio(editorPalette.textPrimary, editorPalette.canvas);
    return ratio < 4.5 ? `对比度偏低 (${Math.round(ratio * 10) / 10}:1)` : undefined;
  }, [editorPalette]);

  const starterPresetLabel = useMemo(
    () => BUILTIN_THEMES.find((t) => t.id === starterBaseId)?.name ?? "经典原生",
    [starterBaseId],
  );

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
      <SettingsGroup
        title="外观模式"
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      >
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
      <SettingsGroup title="内置配色主题">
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
                  <div className="kl-theme-card-btns is-quiet">
                    <button
                      type="button"
                      className="kl-theme-icon-action"
                      onClick={() => openNewThemeModal(theme)}
                    >
                      微调配色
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
            <button
              type="button"
              className="kl-btn-secondary"
              onClick={() => {
                setError("");
                setImportOpen(true);
              }}
            >
              导入 JSON
            </button>
            <button
              type="button"
              className="kl-btn-primary"
              onClick={() => openNewThemeModal()}
            >
              新建主题
            </button>
          </div>
        }
      >
        {settings.customThemes.length === 0 ? (
          <div className="kl-theme-empty-quiet">
            暂未创建自定义主题。点击右上角「新建主题」或在任意预设卡片上点「微调配色」即可调配专属主题，也支持直接导入 JSON 主题包。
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
                        onClick={() => openEditThemeModal(theme)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="kl-theme-icon-action"
                        onClick={() => setExportTheme(theme)}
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

      {/* Clean Flat Theme Editor Modal (real app live-previews behind light backdrop) */}
      <Modal
        open={Boolean(editingTheme && editorPalette)}
        className="kl-theme-editor-modal"
        title={editingIsNew ? "新建自定义主题" : "编辑自定义主题"}
        description="调整色板时会实时预览到当前窗口，取消将自动还原。"
        onCancel={closeEditorModal}
        actions={
          editingTheme ? (
            <div className="kl-modal-footer-split">
              <button
                type="button"
                className="kl-btn-ghost"
                onClick={() => {
                  void copyTextToClipboard(serializeThemeExport(editingTheme)).then(() => {
                    setCopiedInModal(true);
                    window.setTimeout(() => setCopiedInModal(false), 1800);
                  });
                }}
              >
                {copiedInModal ? "已复制 JSON ✓" : "复制 JSON"}
              </button>
              <div className="kl-modal-footer-right">
                <button type="button" className="kl-btn-secondary" onClick={closeEditorModal}>
                  取消
                </button>
                <button type="button" className="kl-btn-primary" onClick={() => { void handleSaveEditor(); }}>
                  保存并应用
                </button>
              </div>
            </div>
          ) : null
        }
      >
        {editingTheme && editorPalette && (
          <div className="kl-editor-split">
            <div className="kl-editor-controls-col">
              <div className="kl-editor-form">
                {editorError && (
                  <p className="settings-error keyline-error-text" role="alert">
                    {editorError}
                  </p>
                )}

                {/* Basic Identity */}
                <div className="kl-editor-section">
                  <div className="kl-editor-rows">
                    <div className="kl-editor-row">
                      <label className="kl-editor-row-label" htmlFor="kl-theme-name-input">
                        主题名称
                      </label>
                      <div className="kl-editor-row-control">
                        <SettingsInput
                          id="kl-theme-name-input"
                          className="kl-editor-name-input"
                          value={editingTheme.name}
                          maxLength={40}
                          placeholder="例如：午夜极光 / 奶油书纸"
                          onChange={(event) => {
                            const nextName = event.target.value;
                            setEditorError("");
                            setEditingTheme((prev) => (prev ? { ...prev, name: nextName } : prev));
                          }}
                        />
                      </div>
                    </div>

                    {editingIsNew && (
                      <div className="kl-editor-row">
                        <label className="kl-editor-row-label" htmlFor="kl-theme-starter-select">
                          起步预设
                        </label>
                        <div className="kl-editor-row-control">
                          <SettingsSelect
                            id="kl-theme-starter-select"
                            value={starterBaseId}
                            selectedLabel={starterPresetLabel}
                            onChange={(event) => handleStarterChange(event.target.value)}
                          >
                            {BUILTIN_THEMES.map((preset) => (
                              <option key={preset.id} value={preset.id}>
                                {preset.name}
                              </option>
                            ))}
                          </SettingsSelect>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Palette Section (Light / Dark Segmented Switch + Flat Rows) */}
                <div className="kl-editor-section">
                  <div className="kl-editor-section-head">
                    <span className="kl-editor-section-title">配色方案</span>
                    <div className="kl-editor-section-tools">
                      <button
                        type="button"
                        className="kl-btn-ghost"
                        title="由当前强调色自动协调生成整套浅/深配色"
                        onClick={() => {
                          const seedAccent =
                            normalizeHexColor(editorPalette.accent)
                            ?? (editorMode === "dark" ? "#60a5fa" : "#2563eb");
                          updateEditorPalette(generateHarmoniousPaletteFromAccent(seedAccent, editorMode));
                        }}
                      >
                        智能配色
                      </button>
                      <button
                        type="button"
                        className="kl-btn-ghost"
                        title={`根据当前配色自动推导${editorMode === "light" ? "深色" : "浅色"}版本`}
                        onClick={() => {
                          const otherMode: ResolvedAppearance = editorMode === "light" ? "dark" : "light";
                          const derived = deriveOppositeModePalette(editorPalette, otherMode);
                          setEditingTheme((prev) => (prev ? { ...prev, [otherMode]: derived } : prev));
                        }}
                      >
                        同步{editorMode === "light" ? "深色" : "浅色"}
                      </button>
                      <div className="kl-seg" role="tablist" aria-label="编辑色板模式">
                        <button
                          type="button"
                          role="tab"
                          className="kl-seg-btn"
                          aria-selected={editorMode === "light"}
                          onClick={() => setEditorMode("light")}
                        >
                          浅色
                        </button>
                        <button
                          type="button"
                          role="tab"
                          className="kl-seg-btn"
                          aria-selected={editorMode === "dark"}
                          onClick={() => setEditorMode("dark")}
                        >
                          深色
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="kl-editor-rows">
                    {/* Accent Row: single crisp horizontal dot strip */}
                    <div className="kl-editor-row">
                      <span className="kl-editor-row-label">强调色</span>
                      <div className="kl-editor-row-control">
                        <div className="kl-accent-dots" role="group" aria-label="选择强调色">
                          <button
                            type="button"
                            className="kl-accent-dot is-system"
                            title="跟随系统强调色"
                            aria-label="跟随系统强调色"
                            aria-pressed={editorPalette.accent === "system"}
                            onClick={() => updateEditorPalette({ accent: "system" })}
                          />
                          {QUICK_ACCENT_SWATCHES.slice(0, 7).map((swatch) => (
                            <button
                              key={swatch.value}
                              type="button"
                              className="kl-accent-dot"
                              title={swatch.label}
                              aria-label={swatch.label}
                              aria-pressed={editorPalette.accent.toLowerCase() === swatch.value.toLowerCase()}
                              style={{ background: swatch.value }}
                              onClick={() => updateEditorPalette({ accent: swatch.value })}
                            />
                          ))}
                          <input
                            type="color"
                            className="kl-accent-custom-picker"
                            title="自定义强调色"
                            aria-label="自定义强调色"
                            value={normalizeHexColor(editorPalette.accent) ?? (editorMode === "dark" ? "#64a9ff" : "#007aff")}
                            onChange={(event) => {
                              const next = normalizeHexColor(event.target.value);
                              if (next) updateEditorPalette({ accent: next });
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <FlatColorRow
                      label="主画布背景"
                      value={editorPalette.canvas}
                      onChange={(hex) => updateEditorPalette({ canvas: hex })}
                    />
                    <FlatColorRow
                      label="侧边栏背景"
                      value={editorPalette.sidebar}
                      onChange={(hex) => updateEditorPalette({ sidebar: hex })}
                    />
                    <FlatColorRow
                      label="控件表面"
                      value={editorPalette.surface}
                      onChange={(hex) => updateEditorPalette({ surface: hex })}
                    />
                    <FlatColorRow
                      label="主文字"
                      value={editorPalette.textPrimary}
                      warning={lowContrastWarning}
                      onChange={(hex) => updateEditorPalette({ textPrimary: hex })}
                    />
                    <FlatColorRow
                      label="辅助文字"
                      value={editorPalette.textSecondary}
                      onChange={(hex) => updateEditorPalette({ textSecondary: hex })}
                    />

                    {/* Primary Button Style */}
                    <div className="kl-editor-row">
                      <span className="kl-editor-row-label">主按钮风格</span>
                      <div className="kl-editor-row-control">
                        <div className="kl-seg" role="group" aria-label="主按钮风格">
                          <button
                            type="button"
                            className="kl-seg-btn"
                            aria-pressed={!editorPalette.primaryButton || editorPalette.primaryButton === "monochrome"}
                            onClick={() => updateEditorPalette({ primaryButton: "monochrome" })}
                          >
                            黑白
                          </button>
                          <button
                            type="button"
                            className="kl-seg-btn"
                            aria-pressed={editorPalette.primaryButton === "accent"}
                            onClick={() => updateEditorPalette({ primaryButton: "accent" })}
                          >
                            强调色
                          </button>
                          <button
                            type="button"
                            className="kl-seg-btn"
                            aria-pressed={Boolean(
                              editorPalette.primaryButton
                              && editorPalette.primaryButton !== "monochrome"
                              && editorPalette.primaryButton !== "accent",
                            )}
                            onClick={() => {
                              const seed = normalizeHexColor(editorPalette.primaryButton)
                                ?? normalizeHexColor(editorPalette.accent)
                                ?? (editorMode === "dark" ? "#f1f2f5" : "#18191c");
                              updateEditorPalette({ primaryButton: seed });
                            }}
                          >
                            自定义
                          </button>
                        </div>
                        {editorPalette.primaryButton
                          && editorPalette.primaryButton !== "monochrome"
                          && editorPalette.primaryButton !== "accent" && (
                            <input
                              type="color"
                              className="kl-color-swatch"
                              aria-label="选择主按钮底色"
                              value={normalizeHexColor(editorPalette.primaryButton) ?? "#18191c"}
                              onChange={(event) => {
                                const next = normalizeHexColor(event.target.value);
                                if (next) updateEditorPalette({ primaryButton: next });
                              }}
                            />
                        )}
                      </div>
                    </div>

                    {/* Border Strength */}
                    <div className="kl-editor-row">
                      <span className="kl-editor-row-label">分割线强度</span>
                      <div className="kl-editor-row-control">
                        <div className="kl-seg" role="group" aria-label="分割线强度">
                          {([
                            ["subtle", "柔和"],
                            ["normal", "标准"],
                            ["strong", "高对比"],
                          ] as readonly [ThemeBorderStrength, string][]).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              className="kl-seg-btn"
                              aria-pressed={(editorPalette.borderStrength ?? "normal") === val}
                              onClick={() => updateEditorPalette({ borderStrength: val })}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Optional Advanced Semantic Status Colors */}
                <details className="kl-advanced-details">
                  <summary>高级语义色（成功 / 警告 / 错误 / 信息）</summary>
                  <div className="kl-editor-rows">
                    <FlatColorRow
                      label="成功状态色"
                      value={editorPalette.statusSuccess ?? (editorMode === "dark" ? "#4ade80" : "#22c55e")}
                      onChange={(hex) => updateEditorPalette({ statusSuccess: hex })}
                    />
                    <FlatColorRow
                      label="警告状态色"
                      value={editorPalette.statusWarning ?? (editorMode === "dark" ? "#fbbf24" : "#f59e0b")}
                      onChange={(hex) => updateEditorPalette({ statusWarning: hex })}
                    />
                    <FlatColorRow
                      label="错误与危险色"
                      value={editorPalette.statusError ?? (editorMode === "dark" ? "#f87171" : "#ef4444")}
                      onChange={(hex) => updateEditorPalette({ statusError: hex })}
                    />
                    <FlatColorRow
                      label="信息提示色"
                      value={editorPalette.statusInfo ?? (editorMode === "dark" ? "#60a5fa" : "#3b82f6")}
                      onChange={(hex) => updateEditorPalette({ statusInfo: hex })}
                    />
                  </div>
                  <div className="kl-advanced-reset">
                    <button
                      type="button"
                      className="kl-btn-ghost"
                      onClick={() => updateEditorPalette({
                        statusSuccess: undefined,
                        statusWarning: undefined,
                        statusError: undefined,
                        statusInfo: undefined,
                      })}
                    >
                      恢复默认语义色
                    </button>
                  </div>
                </details>
              </div>
            </div>

            <div className="kl-editor-preview-col">
              <ThemeModalPreview
                name={editingTheme.name}
                palette={editorPalette}
                mode={editorMode}
              />
            </div>
          </div>
        )}
      </Modal>

      {/* Import JSON Modal */}
      <Modal
        open={importOpen}
        className="kl-theme-json-modal"
        title="导入主题包"
        description="选择本地 .json 文件，或直接粘贴 Keyline 主题 JSON。"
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
              取消
            </button>
            <button
              type="button"
              className="kl-btn-primary"
              disabled={!parsedImport?.ok}
              onClick={() => { void handleConfirmImport(); }}
            >
              导入并应用
            </button>
          </>
        }
      >
        <div className="kl-json-modal-body">
          <div className="kl-json-modal-toolbar">
            <span className="kl-json-hint">支持双模式完整主题或单模式色板（自动补全另一模式）</span>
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
              选择 JSON 文件
            </button>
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
              <div className="kl-json-valid-row">
                <span>校验通过：{parsedImport.theme.name}</span>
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

      {/* Export JSON Modal */}
      <Modal
        open={Boolean(exportTheme)}
        className="kl-theme-json-modal"
        title={exportTheme ? `导出主题：${exportTheme.name}` : "导出主题"}
        description="包含浅色与深色完整色板，可直接发给他人导入。"
        onCancel={() => setExportTheme(null)}
        actions={
          exportTheme ? (
            <>
              <button
                type="button"
                className="kl-btn-secondary"
                onClick={() => setExportTheme(null)}
              >
                关闭
              </button>
              <button
                type="button"
                className="kl-btn-secondary"
                onClick={() => { void handleCopyExportJson(exportTheme); }}
              >
                复制 JSON
              </button>
              <button
                type="button"
                className="kl-btn-primary"
                onClick={() => handleDownloadExportJson(exportTheme)}
              >
                下载 .json 文件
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
    </section>
  );
}
