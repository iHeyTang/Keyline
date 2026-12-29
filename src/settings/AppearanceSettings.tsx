import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Modal } from "../../packages/ui/index.js";
import "../../packages/ui/modal.css";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { useThemeSettings } from "../shared/theme-runtime";
import { formatShortcutKey } from "../shared/platform-copy";
import {
  BASE_FONT_SIZE_TOKENS,
  BUILTIN_THEMES,
  DEFAULT_FONT_SCALE,
  DEFAULT_THEME_ID,
  FONT_SCALE_PRESETS,
  FONT_SCALE_STEP,
  MAX_CUSTOM_THEMES,
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  QUICK_ACCENT_SWATCHES,
  cloneThemeForCustomization,
  contrastRatio,
  deriveOppositeModePalette,
  findActiveTheme,
  findFontScalePreset,
  formatFontScaleLabel,
  formatFontScalePercent,
  generateHarmoniousPaletteFromAccent,
  hexWithAlpha,
  normalizeFontScale,
  normalizeHexColor,
  parseImportedThemeJson,
  pickReadableForeground,
  serializeThemeExport,
  stepFontScale,
  type AppearanceMode,
  type ResolvedAppearance,
  type ThemeBorderStrength,
  type ThemeDefinition,
  type ThemePalette,
} from "../shared/theme-system";
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsRow, SettingsSelect } from "./controls";
import { useSidebarLayoutMode, type SidebarLayoutMode } from "../panels/sidebar-layout-mode";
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
      className="kl-theme-mini kl-font-scale-fixed"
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
  const { tr } = useI18n();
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
  const ratioGrade = textRatio >= 7 ? "AAA" : textRatio >= 4.5 ? "AA" : tr("偏低", "Low");

  return (
    <div className="kl-preview-pane kl-font-scale-fixed" aria-label={tr("主题实时预览", "Live theme preview")}>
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
              <span>{tr("指挥台", "Desk")}</span>
            </div>
            <div className="kl-showcase-nav-item" style={{ color: palette.textSecondary }}>
              <span>{tr("伙伴对话", "Chat")}</span>
              <span
                className="kl-showcase-count"
                style={{ background: selectedFill, color: palette.textPrimary }}
              >
                3
              </span>
            </div>
            <div className="kl-showcase-nav-item" style={{ color: palette.textSecondary }}>
              <span>{tr("工具箱", "Tools")}</span>
            </div>
            <div className="kl-showcase-nav-item" style={{ color: palette.textSecondary }}>
              <span>{tr("外观设置", "Appearance")}</span>
            </div>
          </div>

          <div
            className="kl-showcase-account"
            style={{ borderTopColor: hairline, color: palette.textSecondary }}
          >
            <span className="kl-showcase-dot" style={{ background: statusSuccess }} />
            <span>{tr("在线 · 已同步", "Online · Synced")}</span>
          </div>
        </div>

        {/* Right Main Desk */}
        <div className="kl-showcase-main">
          <div className="kl-showcase-topbar" style={{ borderBottomColor: hairline }}>
            <div className="kl-showcase-topbar-left">
              <span className="kl-showcase-title">{name.trim() || tr("未命名主题", "Untitled Theme")}</span>
              <span
                className="kl-showcase-mode-tag"
                style={{ background: hoverFill, color: palette.textSecondary }}
              >
                {isDark ? tr("深色", "Dark") : tr("浅色", "Light")}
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
              {tr("筛选", "Filter")}
            </span>
          </div>

          {/* Semantic Status Strip */}
          <div className="kl-showcase-statuses">
            {[
              { label: tr("运行中", "Running"), color: statusInfo },
              { label: tr("已完成", "Done"), color: statusSuccess },
              { label: tr("待确认", "Review"), color: statusWarning },
              { label: tr("异常", "Error"), color: statusError },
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
                {tr("帮我整理今天的关键进展", "Summarize today's key progress")}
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
                <span className="kl-showcase-card-title">{tr("交付摘要卡片", "Delivery Summary")}</span>
                <span className="kl-showcase-card-link" style={{ color: accentCss }}>
                  {tr("查看详情 →", "Details →")}
                </span>
              </div>
              <p className="kl-showcase-card-body" style={{ color: palette.textSecondary }}>
                {tr("主画布与表面层次自然过渡，支持", "Clean surface hierarchy with ")}{" "}
                <span
                  className="kl-showcase-selection"
                  style={{
                    background: `color-mix(in srgb, ${accentCss} 26%, transparent)`,
                    color: palette.textPrimary,
                  }}
                >
                  {tr("选中文本高亮", "selection highlight")}
                </span>{" "}
                {tr("与清晰分隔线。", "and crisp hairlines.")}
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
                  {tr("复制结果", "Copy")}
                </span>
                <span
                  className="kl-showcase-btn-pri"
                  style={{ background: primaryBg, color: primary.fg }}
                >
                  {tr("立即执行", "Run Now")}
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
              <span style={{ color: palette.textSecondary }}>{tr("开关", "Switch")}</span>
            </div>
            <div className="kl-showcase-ctrl">
              <span className="kl-showcase-check" style={{ background: accentCss }}>
                ✓
              </span>
              <span style={{ color: palette.textSecondary }}>{tr("已勾选", "Checked")}</span>
            </div>
            <span
              className="kl-showcase-selected-chip"
              style={{ background: selectedFill, color: palette.textPrimary }}
            >
              {tr("选中态", "Selected")}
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
              {tr("输入消息或 / 指令…", "Message or / command…")}
            </div>
            <span
              className="kl-showcase-send"
              style={{ background: primaryBg, color: primary.fg }}
            >
              {tr("发送", "Send")}
            </span>
          </div>
        </div>
      </div>

      <div className="kl-preview-foot">
        <span>{tr("实时同步当前窗口", "Synced live with window")}</span>
        <span className={textRatio < 4.5 ? "is-warn" : undefined}>
          {tr("正文对比度 {ratio}:1 · {grade}", "Contrast {ratio}:1 · {grade}", {
            ratio: textRatio,
            grade: ratioGrade,
          })}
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
  const { tr } = useI18n();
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
            aria-label={tr("选择{label}", "Pick {label}", { label })}
            value={pickerValue}
            onChange={(event) => {
              const next = normalizeHexColor(event.target.value);
              if (next) onChange(next);
            }}
          />
          <input
            type="text"
            className="kl-hex-input"
            aria-label={tr("{label}色值", "{label} hex color", { label })}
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

export function AppearanceSettings({
  destination,
}: {
  destination?: { target?: string };
} = {}) {
  const { tr, locale } = useI18n();
  const {
    settings,
    fontScale,
    systemPrefersDark,
    resolvedAppearance,
    allThemes,
    setAppearanceMode,
    setActiveThemeId,
    setFontScale,
    resetFontScale,
    previewFontScale,
    saveSettings,
    previewSettings,
  } = useThemeSettings();

  const [draftFontScale, setDraftFontScale] = useState<number | null>(null);
  const draftFontScaleRef = useRef<number | null>(null);
  const sliderRef = useRef<HTMLInputElement | null>(null);
  const activeFontScale = draftFontScale ?? fontScale;

  const [customThemesOpen, setCustomThemesOpen] = useState(
    () => settings.customThemes.length > 0 || destination?.target === "custom-theme",
  );

  useEffect(() => {
    if (settings.customThemes.length > 0 || destination?.target === "custom-theme") {
      setCustomThemesOpen(true);
    }
  }, [settings.customThemes.length, destination]);

  const formatCustomThemeTag = useCallback((tag?: string) => {
    if (!tag || tag === "自定义" || tag === "Custom") return tr("自定义", "Custom");
    if (tag === "导入" || tag === "Imported") return tr("导入", "Imported");
    return tag;
  }, [tr]);

  const showNotice = useNotice();
  const [error, setError] = useState("");

  // Theme Editor Modal state
  const [editingTheme, setEditingTheme] = useState<ThemeDefinition | null>(null);
  const [editingIsNew, setEditingIsNew] = useState(false);
  const [starterBaseId, setStarterBaseId] = useState<string>(DEFAULT_THEME_ID);
  const [editorMode, setEditorMode] = useState<ResolvedAppearance>(resolvedAppearance);
  const [editorError, setEditorError] = useState("");

  // Import / Export Modal state
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [exportTheme, setExportTheme] = useState<ThemeDefinition | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const persistedActiveTheme = useMemo(() => findActiveTheme(settings), [settings]);

  // Revert any live preview if component unmounts without saving.
  useEffect(() => {
    return () => {
      previewSettings(null);
      previewFontScale(null);
    };
  }, [previewFontScale, previewSettings]);

  // Clear any in-progress local slider draft if persisted fontScale changes externally
  // (e.g. via Cmd/Ctrl +/-/0 shortcuts or another window).
  useEffect(() => {
    draftFontScaleRef.current = null;
    setDraftFontScale(null);
  }, [settings.fontScale]);

  const commitFontScale = useCallback((nextScale: number, notify = true) => {
    const normalized = normalizeFontScale(nextScale);
    draftFontScaleRef.current = null;
    setDraftFontScale(null);
    previewFontScale(null);
    setError("");
    void setFontScale(normalized).then(() => {
      if (notify) {
        showNotice(tr("界面字号已调整为「{label}」", "Interface font size set to “{label}”", {
          label: formatFontScaleLabel(normalized),
        }));
      }
    });
  }, [previewFontScale, setFontScale, showNotice, tr]);

  const handleSliderInput = useCallback((rawPercent: number) => {
    const normalized = normalizeFontScale(rawPercent / 100);
    draftFontScaleRef.current = normalized;
    setDraftFontScale(normalized);
    previewFontScale(normalized);
  }, [previewFontScale]);

  const commitSliderDraft = useCallback(() => {
    const pending = draftFontScaleRef.current;
    if (pending === null) return;
    draftFontScaleRef.current = null;
    setDraftFontScale(null);
    previewFontScale(null);
    if (Math.abs(pending - settings.fontScale) >= 0.001) {
      void setFontScale(pending).then(() => {
        showNotice(tr("界面字号已调整为「{label}」", "Interface font size set to “{label}”", {
          label: formatFontScaleLabel(pending),
        }));
      });
    }
  }, [previewFontScale, setFontScale, settings.fontScale, showNotice, tr]);

  // Native DOM `change` on <input type="range"> fires reliably at the end of a drag
  // even when the pointer is released outside the slider track (notably on macOS WKWebView).
  useEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    const onNativeChange = () => commitSliderDraft();
    el.addEventListener("change", onNativeChange);
    return () => el.removeEventListener("change", onNativeChange);
  }, [commitSliderDraft]);

  const activeFontPreset = useMemo(() => findFontScalePreset(activeFontScale), [activeFontScale, locale]);
  const scaledBodyPx = Math.round(BASE_FONT_SIZE_TOKENS["--keyline-font-size-body"] * activeFontScale * 10) / 10;
  const scaledReadingPx = Math.round(BASE_FONT_SIZE_TOKENS["--keyline-font-size-reading"] * activeFontScale * 10) / 10;
  const canDecreaseFont = activeFontScale > MIN_FONT_SCALE + 0.001;
  const canIncreaseFont = activeFontScale < MAX_FONT_SCALE - 0.001;
  const isDefaultFontScale = Math.abs(activeFontScale - DEFAULT_FONT_SCALE) < 0.001;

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
      setError(tr("最多支持保存 {max} 个自定义主题，请先清理不再使用的主题。", "Up to {max} custom themes are supported. Please remove an unused theme first.", { max: MAX_CUSTOM_THEMES }));
      return;
    }
    const source = baseTheme ?? persistedActiveTheme;
    setError("");
    setEditorError("");
    setImportOpen(false);
    setExportTheme(null);
    const cloned = cloneThemeForCustomization(source, allThemes);
    setStarterBaseId(source.id);
    setEditingTheme(cloned);
    setEditingIsNew(true);
    setEditorMode(resolvedAppearance);
  }, [allThemes, persistedActiveTheme, resolvedAppearance, settings.customThemes.length, tr]);

  const openEditThemeModal = useCallback((theme: ThemeDefinition) => {
    setError("");
    setEditorError("");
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
      setEditorError(tr("请填写主题名称。", "Please enter a theme name."));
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
    showNotice(tr("已保存并应用「{name}」", "Saved and applied “{name}”", { name: savedTheme.name }));
  }, [editingTheme, showNotice, saveSettings, settings, tr]);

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
    showNotice(tr("已删除「{name}」", "Deleted “{name}”", { name: theme.name }));
  }, [exportTheme?.id, showNotice, saveSettings, settings, tr]);

  const handleDuplicateCustomTheme = useCallback(async (theme: ThemeDefinition) => {
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(tr("最多支持保存 {max} 个自定义主题。", "Up to {max} custom themes are supported.", { max: MAX_CUSTOM_THEMES }));
      return;
    }
    const copy = cloneThemeForCustomization(theme, allThemes);
    await saveSettings({
      ...settings,
      activeThemeId: copy.id,
      customThemes: [...settings.customThemes, copy],
    });
    showNotice(tr("已复制为「{name}」", "Duplicated as “{name}”", { name: copy.name }));
  }, [allThemes, showNotice, saveSettings, settings, tr]);

  const handleImportFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 256 * 1024) {
      setError(tr("主题文件不能超过 256 KB。", "Theme file must be 256 KB or smaller."));
      return;
    }
    void file.text().then((content) => {
      setImportText(content);
      setError("");
    }).catch(() => {
      setError(tr("无法读取所选 JSON 文件。", "Could not read the selected JSON file."));
    });
  }, [tr]);

  const parsedImport = useMemo(() => {
    if (!importText.trim()) return null;
    return parseImportedThemeJson(importText, allThemes);
  }, [allThemes, importText, locale]);

  const handleConfirmImport = useCallback(async () => {
    if (!parsedImport || !parsedImport.ok) {
      setError(parsedImport && !parsedImport.ok ? parsedImport.error : tr("请粘贴或选择有效的主题 JSON。", "Please paste or choose a valid theme JSON."));
      return;
    }
    if (settings.customThemes.length >= MAX_CUSTOM_THEMES) {
      setError(tr("最多支持保存 {max} 个自定义主题，请先清理后再导入。", "Up to {max} custom themes are supported. Please remove one before importing.", { max: MAX_CUSTOM_THEMES }));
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
    showNotice(tr("已导入并应用「{name}」", "Imported and applied “{name}”", { name: imported.name }));
  }, [showNotice, parsedImport, saveSettings, settings, tr]);

  const exportJson = useMemo(() => (exportTheme ? serializeThemeExport(exportTheme) : ""), [exportTheme, locale]);

  const handleCopyExportJson = useCallback(async (theme: ThemeDefinition) => {
    await copyTextToClipboard(serializeThemeExport(theme));
    showNotice(tr("已复制「{name}」主题 JSON", "Copied theme JSON for “{name}”", { name: theme.name }));
  }, [showNotice, tr]);

  const handleDownloadExportJson = useCallback((theme: ThemeDefinition) => {
    const json = serializeThemeExport(theme);
    const safeName = theme.id.replace(/[^a-z0-9_-]+/gi, "-") || "keyline-theme";
    downloadJsonFile(`${safeName}.keyline-theme.json`, json);
    showNotice(tr("已导出 {filename}", "Exported {filename}", { filename: `${safeName}.keyline-theme.json` }));
  }, [showNotice, tr]);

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
    return ratio < 4.5
      ? tr("对比度偏低 ({ratio}:1)", "Low contrast ({ratio}:1)", { ratio: Math.round(ratio * 10) / 10 })
      : undefined;
  }, [editorPalette, tr]);

  const starterPresetLabel = useMemo(
    () => BUILTIN_THEMES.find((t) => t.id === starterBaseId)?.name ?? tr("经典原生", "Native Classic"),
    [starterBaseId, tr],
  );

  const { mode: sidebarLayoutMode, setMode: setSidebarLayoutMode } = useSidebarLayoutMode();
  const sidebarLayoutOptions: readonly { mode: SidebarLayoutMode; label: string; sub: string }[] = [
    {
      mode: "single",
      label: tr("单侧栏（空间与任务合并）", "Single Sidebar (Unified)"),
      sub: tr("空间与任务收进一栏，小屏与分屏下内容区更宽敞", "Spaces and tasks in one rail — ideal for smaller screens"),
    },
    {
      mode: "dual",
      label: tr("双侧栏（导航与任务分栏）", "Dual Sidebars (Classic)"),
      sub: tr("左侧全局导航栏与独立任务列表栏并列展示", "Separate navigation rail and dedicated task list column"),
    },
  ];

  const modeOptions: readonly { mode: AppearanceMode; label: string; sub: string }[] = [
    {
      mode: "system",
      label: tr("跟随系统", "Follow System"),
      sub: systemPrefersDark
        ? tr("当前系统：深色", "System: Dark")
        : tr("当前系统：浅色", "System: Light"),
    },
    { mode: "light", label: tr("浅色", "Light"), sub: tr("始终保持明亮外观", "Always use light appearance") },
    { mode: "dark", label: tr("深色", "Dark"), sub: tr("始终保持深邃外观", "Always use dark appearance") },
  ];

  return (
    <section className="settings-page kl-theme-page" aria-labelledby="appearance-settings-heading">
      <SettingsHeading
        id="appearance-settings-heading"
        title={tr("外观与主题", "Appearance & Themes")}
        description={tr(
          "独立切换浅色与深色模式、调整全局界面字号、选用多套内置配色，或打造并导入导出你的专属自定义主题。",
          "Switch light and dark modes, adjust global UI font size, choose built-in color schemes, or craft and share your own custom themes.",
        )}
      />

      {error && (
        <p className="settings-error keyline-error-text" role="alert">
          {error}
        </p>
      )}

      {/* 1. Appearance Mode */}
      <SettingsGroup data-settings-target="appearance-mode" title={tr("外观模式", "Appearance Mode")}>
        <div className="kl-appearance-mode-grid" role="group" aria-label={tr("外观模式选择", "Appearance mode selection")}>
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
                    showNotice(tr("外观已切换为「{label}」", "Switched appearance to “{label}”", { label: item.label }));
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

      {/* 2. Interface Font Size */}
      <SettingsGroup data-settings-target="font-size" title={tr("界面字号", "Interface Font Size")}>
        <div className="kl-font-scale-panel">
          <div className="kl-font-scale-head">
            <div className="kl-font-scale-summary">
              <div className="kl-font-scale-title-row">
                <span className="kl-font-scale-badge">{formatFontScaleLabel(activeFontScale)}</span>
                <span className="kl-font-scale-shortcut-hint">
                  {tr(
                    "快捷键 {dec} / {inc} / {reset}",
                    "Shortcuts {dec} / {inc} / {reset}",
                    {
                      dec: formatShortcutKey("-"),
                      inc: formatShortcutKey("+"),
                      reset: formatShortcutKey("0"),
                    },
                  )}
                </span>
              </div>
              <p className="kl-font-scale-desc">
                {activeFontPreset
                  ? activeFontPreset.description
                  : tr(
                      "自定义缩放比例，实时作用于工作台、对话阅读、设置与插件界面。",
                      "Custom scale applied live across the workspace, chat reading, settings, and plugin surfaces.",
                    )}
              </p>
            </div>
            <div className="kl-font-scale-actions">
              <div className="kl-font-scale-stepper" role="group" aria-label={tr("微调字号", "Step font size")}>
                <button
                  type="button"
                  className="kl-font-scale-step-btn"
                  disabled={!canDecreaseFont}
                  aria-label={tr("减小字号", "Decrease font size")}
                  title={formatShortcutKey("-")}
                  onClick={() => commitFontScale(stepFontScale(activeFontScale, -1))}
                >
                  A−
                </button>
                <button
                  type="button"
                  className="kl-font-scale-step-btn"
                  disabled={!canIncreaseFont}
                  aria-label={tr("增大字号", "Increase font size")}
                  title={formatShortcutKey("+")}
                  onClick={() => commitFontScale(stepFontScale(activeFontScale, 1))}
                >
                  A+
                </button>
              </div>
              {!isDefaultFontScale && (
                <button
                  type="button"
                  className="kl-btn-ghost"
                  onClick={() => {
                    draftFontScaleRef.current = null;
                    setDraftFontScale(null);
                    previewFontScale(null);
                    setError("");
                    void resetFontScale().then(() => {
                      showNotice(tr("界面字号已恢复标准 · 100%", "Interface font size reset to Default · 100%"));
                    });
                  }}
                >
                  {tr("恢复默认", "Reset")}
                </button>
              )}
            </div>
          </div>

          <div className="kl-font-scale-slider-row">
            <span className="kl-font-scale-glyph is-small kl-font-scale-fixed" aria-hidden="true">A</span>
            <div className="kl-font-scale-slider-track-wrap">
              <input
                ref={sliderRef}
                type="range"
                className="kl-font-scale-slider"
                aria-label={tr("界面字号比例", "Interface font size scale")}
                aria-valuetext={formatFontScaleLabel(activeFontScale)}
                min={Math.round(MIN_FONT_SCALE * 100)}
                max={Math.round(MAX_FONT_SCALE * 100)}
                step={Math.round(FONT_SCALE_STEP * 100)}
                value={Math.round(activeFontScale * 100)}
                onChange={(event) => handleSliderInput(Number(event.target.value))}
                onPointerUp={commitSliderDraft}
                onPointerCancel={commitSliderDraft}
                onKeyUp={commitSliderDraft}
                onBlur={commitSliderDraft}
              />
            </div>
            <span className="kl-font-scale-glyph is-large kl-font-scale-fixed" aria-hidden="true">A</span>
          </div>

          <div className="kl-font-scale-presets" role="group" aria-label={tr("字号预设", "Font size presets")}>
            {FONT_SCALE_PRESETS.map((preset) => {
              const selected = Math.abs(activeFontScale - preset.scale) < 0.001;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="kl-font-scale-preset"
                  aria-pressed={selected}
                  onClick={() => commitFontScale(preset.scale)}
                >
                  <span className="kl-font-scale-preset-label">{preset.shortLabel}</span>
                  <span className="kl-font-scale-preset-pct">{formatFontScalePercent(preset.scale)}</span>
                </button>
              );
            })}
          </div>

          <div className="kl-font-scale-specimen" aria-label={tr("字号实时示例", "Live typography sample")}>
            <div className="kl-font-scale-specimen-head">
              <span className="kl-font-scale-specimen-title">
                {tr("实时阅读与界面示例", "Live Reading & UI Preview")}
              </span>
              <span className="kl-font-scale-specimen-meta">
                {tr("阅读 {reading}px · 界面 {body}px", "Reading {reading}px · UI {body}px", {
                  reading: scaledReadingPx,
                  body: scaledBodyPx,
                })}
              </span>
            </div>
            <p className="kl-font-scale-specimen-body">
              {tr(
                "所有对话正文、侧边栏、任务列表与设置页都会同步按此比例清晰缩放，支持中英混排与代码块如 ",
                "Conversations, sidebars, task lists, and settings scale smoothly together, including inline code such as ",
              )}
              <code className="kl-font-scale-specimen-code">--keyline-font-scale: {activeFontScale}</code>
              {tr("。", ".")}
            </p>
          </div>
        </div>
      </SettingsGroup>

      {/* 3. Sidebar Layout Mode */}
      <SettingsGroup data-settings-target="sidebar-layout" title={tr("任务侧边栏布局", "Task Sidebar Layout")}>
        <div className="kl-layout-mode-grid" role="group" aria-label={tr("任务侧边栏布局选择", "Task sidebar layout selection")}>
          {sidebarLayoutOptions.map((item) => {
            const selected = sidebarLayoutMode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                className="kl-appearance-mode-card kl-layout-mode-card"
                aria-pressed={selected}
                onClick={() => {
                  setSidebarLayoutMode(item.mode);
                  showNotice(tr("侧边栏布局已切换为「{label}」", "Switched sidebar layout to “{label}”", { label: item.label }));
                }}
              >
                <div className="kl-layout-thumb" data-layout-kind={item.mode} aria-hidden="true">
                  <div className="kl-layout-thumb-rail is-primary">
                    <span className="kl-layout-thumb-dot" />
                    <span className="kl-layout-thumb-bar" />
                    <span className="kl-layout-thumb-bar is-short" />
                    <span className="kl-layout-thumb-bar" />
                  </div>
                  {item.mode === "dual" && (
                    <div className="kl-layout-thumb-rail is-secondary">
                      <span className="kl-layout-thumb-bar" />
                      <span className="kl-layout-thumb-bar is-short" />
                      <span className="kl-layout-thumb-bar" />
                    </div>
                  )}
                  <div className="kl-layout-thumb-stage">
                    <span className="kl-layout-thumb-line" />
                    <span className="kl-layout-thumb-line is-short" />
                    <span className="kl-layout-thumb-accent" />
                  </div>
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

      {/* 4. Built-in Preset Themes */}
      <SettingsGroup data-settings-target="themes" title={tr("内置配色主题", "Built-in Themes")}>
        <div className="kl-theme-grid" role="list" aria-label={tr("内置配色主题", "Built-in Themes")}>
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
                      showNotice(tr("已切换主题「{name}」", "Switched to theme “{name}”", { name: theme.name }));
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
                      onClick={() => openNewThemeModal(theme)}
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

      {/* 3. Custom Themes Library */}
      {settings.customThemes.length === 0 ? (
        <SettingsGroup data-settings-target="custom-theme">
          <button
            type="button"
            className="sync-disclosure-trigger"
            aria-expanded={customThemesOpen}
            onClick={() => setCustomThemesOpen((open) => !open)}
          >
            <span className="sync-disclosure-copy">
              <span className="settings-row-label">{tr("自定义主题（高级）", "Custom Themes (Advanced)")}</span>
              <span className="settings-row-description">
                {tr("新建专属配色，或导入导出 JSON 主题包。", "Create your own color palette, or import and export JSON theme packages.")}
              </span>
            </span>
            <svg
              className={`sync-chevron${customThemesOpen ? " is-open" : ""}`}
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 3.8 4.2 4.2L6 12.2" />
            </svg>
          </button>
          {customThemesOpen && (
            <SettingsRow
              label={tr("创建或导入主题包", "Create or import theme")}
              description={tr(
                "暂未创建自定义主题。可在此新建、导入 JSON 主题包，或在上方任意内置主题点击「微调配色」。",
                "No custom themes yet. Create one here, import a JSON theme package, or click Customize on any built-in preset above.",
              )}
            >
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
                  onClick={() => openNewThemeModal()}
                >
                  {tr("新建主题", "New Theme")}
                </button>
              </div>
            </SettingsRow>
          )}
        </SettingsGroup>
      ) : (
      <SettingsGroup data-settings-target="custom-theme"
        title={tr("自定义主题（{count}）", "Custom Themes ({count})", { count: settings.customThemes.length })}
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
              onClick={() => openNewThemeModal()}
            >
              {tr("新建主题", "New Theme")}
            </button>
          </div>
        }
      >
        <div className="kl-theme-grid" role="list" aria-label={tr("自定义主题", "Custom Themes")}>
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
                        showNotice(tr("已切换主题「{name}」", "Switched to theme “{name}”", { name: theme.name }));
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
                        {theme.description || tr("自定义浅色与深色双模式主题", "Custom light & dark dual-mode theme")}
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
      </SettingsGroup>
      )}

      {/* Clean Flat Theme Editor Modal (real app live-previews behind light backdrop) */}
      <Modal
        open={Boolean(editingTheme && editorPalette)}
        className="kl-theme-editor-modal"
        title={editingIsNew ? tr("新建自定义主题", "New Custom Theme") : tr("编辑自定义主题", "Edit Custom Theme")}
        description={tr("调整色板时会实时预览到当前窗口，取消将自动还原。", "Palette adjustments preview live in the current window and revert automatically on cancel.")}
        onCancel={closeEditorModal}
        actions={
          editingTheme ? (
            <div className="kl-modal-footer-split">
              <button
                type="button"
                className="kl-btn-ghost"
                onClick={() => { void handleCopyExportJson(editingTheme); }}
              >
                {tr("复制 JSON", "Copy JSON")}
              </button>
              <div className="kl-modal-footer-right">
                <button type="button" className="kl-btn-secondary" onClick={closeEditorModal}>
                  {tr("取消", "Cancel")}
                </button>
                <button type="button" className="kl-btn-primary" onClick={() => { void handleSaveEditor(); }}>
                  {tr("保存并应用", "Save & Apply")}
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
                    {tr("主题名称", "Theme Name")}
                  </label>
                  <div className="kl-editor-row-control">
                    <SettingsInput
                      id="kl-theme-name-input"
                      className="kl-editor-name-input"
                      value={editingTheme.name}
                      maxLength={40}
                      placeholder={tr("例如：午夜极光 / 奶油书纸", "e.g. Midnight Aurora / Warm Paper")}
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
                      {tr("起步预设", "Starter Preset")}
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
                <span className="kl-editor-section-title">{tr("配色方案", "Color Palette")}</span>
                <div className="kl-editor-section-tools">
                  <button
                    type="button"
                    className="kl-btn-ghost"
                    title={tr("由当前强调色自动协调生成整套浅/深配色", "Automatically generate a harmonious palette from the current accent color")}
                    onClick={() => {
                      const seedAccent =
                        normalizeHexColor(editorPalette.accent)
                        ?? (editorMode === "dark" ? "#60a5fa" : "#2563eb");
                      updateEditorPalette(generateHarmoniousPaletteFromAccent(seedAccent, editorMode));
                    }}
                  >
                    {tr("智能配色", "Auto Palette")}
                  </button>
                  <button
                    type="button"
                    className="kl-btn-ghost"
                    title={editorMode === "light"
                      ? tr("根据当前配色自动推导深色版本", "Derive a matching dark palette from the current colors")
                      : tr("根据当前配色自动推导浅色版本", "Derive a matching light palette from the current colors")}
                    onClick={() => {
                      const otherMode: ResolvedAppearance = editorMode === "light" ? "dark" : "light";
                      const derived = deriveOppositeModePalette(editorPalette, otherMode);
                      setEditingTheme((prev) => (prev ? { ...prev, [otherMode]: derived } : prev));
                    }}
                  >
                    {editorMode === "light" ? tr("同步深色", "Sync Dark") : tr("同步浅色", "Sync Light")}
                  </button>
                  <div className="kl-seg" role="tablist" aria-label={tr("编辑色板模式", "Palette mode")}>
                    <button
                      type="button"
                      role="tab"
                      className="kl-seg-btn"
                      aria-selected={editorMode === "light"}
                      onClick={() => setEditorMode("light")}
                    >
                      {tr("浅色", "Light")}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="kl-seg-btn"
                      aria-selected={editorMode === "dark"}
                      onClick={() => setEditorMode("dark")}
                    >
                      {tr("深色", "Dark")}
                    </button>
                  </div>
                </div>
              </div>

              <div className="kl-editor-rows">
                {/* Accent Row: single crisp horizontal dot strip */}
                <div className="kl-editor-row">
                  <span className="kl-editor-row-label">{tr("强调色", "Accent Color")}</span>
                  <div className="kl-editor-row-control">
                    <div className="kl-accent-dots" role="group" aria-label={tr("选择强调色", "Select accent color")}>
                      <button
                        type="button"
                        className="kl-accent-dot is-system"
                        title={tr("跟随系统强调色", "Follow System Accent")}
                        aria-label={tr("跟随系统强调色", "Follow System Accent")}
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
                        title={tr("自定义强调色", "Custom Accent Color")}
                        aria-label={tr("自定义强调色", "Custom Accent Color")}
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
                  label={tr("主画布背景", "Canvas Background")}
                  value={editorPalette.canvas}
                  onChange={(hex) => updateEditorPalette({ canvas: hex })}
                />
                <FlatColorRow
                  label={tr("侧边栏背景", "Sidebar Background")}
                  value={editorPalette.sidebar}
                  onChange={(hex) => updateEditorPalette({ sidebar: hex })}
                />
                <FlatColorRow
                  label={tr("控件表面", "Control Surface")}
                  value={editorPalette.surface}
                  onChange={(hex) => updateEditorPalette({ surface: hex })}
                />
                <FlatColorRow
                  label={tr("主文字", "Primary Text")}
                  value={editorPalette.textPrimary}
                  warning={lowContrastWarning}
                  onChange={(hex) => updateEditorPalette({ textPrimary: hex })}
                />
                <FlatColorRow
                  label={tr("辅助文字", "Secondary Text")}
                  value={editorPalette.textSecondary}
                  onChange={(hex) => updateEditorPalette({ textSecondary: hex })}
                />

                {/* Primary Button Style */}
                <div className="kl-editor-row">
                  <span className="kl-editor-row-label">{tr("主按钮风格", "Primary Button Style")}</span>
                  <div className="kl-editor-row-control">
                    <div className="kl-seg" role="group" aria-label={tr("主按钮风格", "Primary Button Style")}>
                      <button
                        type="button"
                        className="kl-seg-btn"
                        aria-pressed={!editorPalette.primaryButton || editorPalette.primaryButton === "monochrome"}
                        onClick={() => updateEditorPalette({ primaryButton: "monochrome" })}
                      >
                        {tr("黑白", "Monochrome")}
                      </button>
                      <button
                        type="button"
                        className="kl-seg-btn"
                        aria-pressed={editorPalette.primaryButton === "accent"}
                        onClick={() => updateEditorPalette({ primaryButton: "accent" })}
                      >
                        {tr("强调色", "Accent")}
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
                        {tr("自定义", "Custom")}
                      </button>
                    </div>
                    {editorPalette.primaryButton
                      && editorPalette.primaryButton !== "monochrome"
                      && editorPalette.primaryButton !== "accent" && (
                        <input
                          type="color"
                          className="kl-color-swatch"
                          aria-label={tr("选择主按钮底色", "Pick primary button fill color")}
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
                  <span className="kl-editor-row-label">{tr("分割线强度", "Border Contrast")}</span>
                  <div className="kl-editor-row-control">
                    <div className="kl-seg" role="group" aria-label={tr("分割线强度", "Border Contrast")}>
                      {([
                        ["subtle", tr("柔和", "Subtle")],
                        ["normal", tr("标准", "Normal")],
                        ["strong", tr("高对比", "High Contrast")],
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
              <summary>{tr("高级语义色（成功 / 警告 / 错误 / 信息）", "Advanced Semantic Colors (Success / Warning / Error / Info)")}</summary>
              <div className="kl-editor-rows">
                <FlatColorRow
                  label={tr("成功状态色", "Success Color")}
                  value={editorPalette.statusSuccess ?? (editorMode === "dark" ? "#4ade80" : "#22c55e")}
                  onChange={(hex) => updateEditorPalette({ statusSuccess: hex })}
                />
                <FlatColorRow
                  label={tr("警告状态色", "Warning Color")}
                  value={editorPalette.statusWarning ?? (editorMode === "dark" ? "#fbbf24" : "#f59e0b")}
                  onChange={(hex) => updateEditorPalette({ statusWarning: hex })}
                />
                <FlatColorRow
                  label={tr("错误与危险色", "Error & Danger Color")}
                  value={editorPalette.statusError ?? (editorMode === "dark" ? "#f87171" : "#ef4444")}
                  onChange={(hex) => updateEditorPalette({ statusError: hex })}
                />
                <FlatColorRow
                  label={tr("信息提示色", "Info Color")}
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
                  {tr("恢复默认语义色", "Reset Default Semantic Colors")}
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
        title={tr("导入主题包", "Import Theme Package")}
        description={tr("选择本地 .json 文件，或直接粘贴 Keyline 主题 JSON。", "Choose a local .json file or paste a Keyline theme JSON directly.")}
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
            <span className="kl-json-hint">{tr("支持双模式完整主题或单模式色板（自动补全另一模式）", "Supports full dual-mode themes or single-mode palettes (the opposite mode is auto-derived)")}</span>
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
            placeholder={tr(
              '{\n  "format": "keyline-theme",\n  "version": 1,\n  "theme": {\n    "name": "我的主题",\n    "light": { "canvas": "#faf7f0", "sidebar": "#f1ece0", ... },\n    "dark": { "canvas": "#1b1815", "sidebar": "#24201c", ... }\n  }\n}',
              '{\n  "format": "keyline-theme",\n  "version": 1,\n  "theme": {\n    "name": "My Theme",\n    "light": { "canvas": "#faf7f0", "sidebar": "#f1ece0", ... },\n    "dark": { "canvas": "#1b1815", "sidebar": "#24201c", ... }\n  }\n}',
            )}
            onChange={(event) => {
              setImportText(event.target.value);
              setError("");
            }}
          />
          {parsedImport && (
            parsedImport.ok ? (
              <div className="kl-json-valid-row">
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

      {/* Export JSON Modal */}
      <Modal
        open={Boolean(exportTheme)}
        className="kl-theme-json-modal"
        title={exportTheme ? tr("导出主题：{name}", "Export Theme: {name}", { name: exportTheme.name }) : tr("导出主题", "Export Theme")}
        description={tr("包含浅色与深色完整色板，可直接发给他人导入。", "Includes full light and dark palettes ready to share and import.")}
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
                {tr("下载 .json 文件", "Download .json File")}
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
