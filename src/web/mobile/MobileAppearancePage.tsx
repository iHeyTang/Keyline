import type { CSSProperties } from "react";
import { useI18n, type LocalePreference } from "../../shared/i18n.ts";
import { setActiveThemeId, setAppearanceMode, setFontScale, useThemeSettings } from "../../shared/theme-runtime.ts";
import {
  FONT_SCALE_PRESETS,
  formatFontScaleLabel,
  formatFontScalePercent,
  type AppearanceMode,
  type ResolvedAppearance,
  type ThemePalette,
} from "../../shared/theme-system.ts";
import { BackChevronIcon, CheckIcon, MobileNavBar } from "./MobilePrimitives.tsx";
import "./mobile-preferences.css";

const systemPreviewAccent: Record<ResolvedAppearance, string> = {
  light: "#007aff",
  dark: "#64a9ff",
};

function AppearancePreviewPane({ palette, appearance }: { palette: ThemePalette; appearance: ResolvedAppearance }) {
  const colors = {
    "--preview-canvas": palette.canvas,
    "--preview-chrome": palette.sidebar,
    "--preview-card": palette.surface,
    "--preview-ink": palette.textPrimary,
    "--preview-muted": palette.textSecondary,
    "--preview-accent": palette.accent === "system" ? systemPreviewAccent[appearance] : palette.accent,
  } as CSSProperties;
  return (
    <span className="m-appearance-preview-pane" style={colors}>
      <span className="m-appearance-preview-nav" />
      <span className="m-appearance-preview-card" />
      <span className="m-appearance-preview-composer" />
    </span>
  );
}

export function MobileAppearancePage({ onBack }: { onBack: () => void }) {
  const { tr, preference, setPreference } = useI18n();
  const themeSnap = useThemeSettings();
  const title = tr("外观与语言", "Appearance & Language");
  const appearanceLabel = tr("外观模式", "Appearance");
  const fontSizeLabel = tr("界面字号", "Font Size");
  const themeLabel = tr("主题色", "Theme");
  const languageLabel = tr("界面语言", "Language");

  const appearanceOptions: Array<{ id: AppearanceMode; label: string }> = [
    { id: "system", label: tr("跟随系统", "Auto") },
    { id: "light", label: tr("浅色", "Light") },
    { id: "dark", label: tr("深色", "Dark") },
  ];
  const localeOptions: Array<{ id: LocalePreference; label: string }> = [
    { id: "system", label: tr("跟随系统", "Auto") },
    { id: "zh-CN", label: "中文" },
    { id: "en-US", label: "English" },
  ];

  return (
    <section className="m-pushed-page m-account-page" aria-label={title}>
      <MobileNavBar
        title={title}
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{tr("我的", "Me")}</span>
          </button>
        }
      />
      <div className="m-scroll">
        <div className="m-scroll-pad m-account-content m-appearance-content">
          <section className="m-preference-section" aria-labelledby="m-appearance-mode">
            <h2 id="m-appearance-mode" className="m-preference-heading">{appearanceLabel}</h2>
            <div className="m-appearance-options">
              {appearanceOptions.map((option) => {
                const active = themeSnap.settings.appearanceMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className="m-appearance-option"
                    aria-pressed={active}
                    onClick={() => { void setAppearanceMode(option.id); }}
                  >
                    <span className="m-appearance-preview" aria-hidden="true">
                      {option.id !== "dark" && <AppearancePreviewPane palette={themeSnap.activeTheme.light} appearance="light" />}
                      {option.id !== "light" && <AppearancePreviewPane palette={themeSnap.activeTheme.dark} appearance="dark" />}
                    </span>
                    <span className="m-appearance-option-label">{option.label}</span>
                    <span className="m-appearance-option-check">{active && <CheckIcon />}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="m-preference-section" aria-labelledby="m-appearance-font-size">
            <div className="m-preference-heading-row">
              <h2 id="m-appearance-font-size" className="m-preference-heading">{fontSizeLabel}</h2>
              <span className="m-preference-heading-value">{formatFontScaleLabel(themeSnap.fontScale)}</span>
            </div>
            <div className="m-font-scale-card">
              <div className="m-font-scale-presets" role="group" aria-label={fontSizeLabel}>
                {FONT_SCALE_PRESETS.map((preset) => {
                  const active = Math.abs(themeSnap.fontScale - preset.scale) < 0.001;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className="m-font-scale-preset"
                      aria-pressed={active}
                      onClick={() => { void setFontScale(preset.scale); }}
                    >
                      <span className="m-font-scale-preset-label">{preset.shortLabel}</span>
                      <span className="m-font-scale-preset-pct">{formatFontScalePercent(preset.scale)}</span>
                    </button>
                  );
                })}
              </div>
              <p className="m-font-scale-preview">
                {tr(
                  "对话、任务列表与界面文字会同步按此字号显示。",
                  "Messages, task lists, and UI text scale together at this size.",
                )}
              </p>
            </div>
          </section>

          {themeSnap.allThemes.length > 1 && (
            <section className="m-preference-section" aria-labelledby="m-appearance-theme">
              <h2 id="m-appearance-theme" className="m-preference-heading">{themeLabel}</h2>
              <div className="m-appearance-themes">
                {themeSnap.allThemes.map((theme) => {
                  const appearance = themeSnap.resolvedAppearance;
                  const palette = theme[appearance];
                  const dotColor = palette.accent === "system" ? systemPreviewAccent[appearance] : palette.accent;
                  const active = themeSnap.activeTheme.id === theme.id;
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      className="m-preference-choice m-theme-option"
                      aria-pressed={active}
                      onClick={() => { void setActiveThemeId(theme.id); }}
                    >
                      <span className="m-theme-option-color" aria-hidden="true" style={{ backgroundColor: dotColor }} />
                      <span className="m-preference-choice-label">{theme.name}</span>
                      <span className="m-preference-check">{active && <CheckIcon />}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          <section className="m-preference-section" aria-labelledby="m-appearance-language">
            <h2 id="m-appearance-language" className="m-preference-heading">{languageLabel}</h2>
            <div className="m-list-group">
              {localeOptions.map((option) => {
                const active = preference === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className="m-list-cell m-preference-choice"
                    aria-pressed={active}
                    onClick={() => { void setPreference(option.id); }}
                  >
                    <span className="m-preference-choice-label">{option.label}</span>
                    <span className="m-preference-check">{active && <CheckIcon />}</span>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}
