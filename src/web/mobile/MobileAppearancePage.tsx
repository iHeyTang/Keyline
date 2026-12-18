import { useI18n, type LocalePreference } from "../../shared/i18n.ts";
import { setActiveThemeId, setAppearanceMode, useThemeSettings } from "../../shared/theme-runtime.ts";
import type { AppearanceMode } from "../../shared/theme-system.ts";
import { BackChevronIcon, MobileNavBar } from "./MobilePrimitives.tsx";

export function MobileAppearancePage({ onBack }: { onBack: () => void }) {
  const { tr, preference, setPreference } = useI18n();
  const themeSnap = useThemeSettings();
  const title = tr("外观与语言", "Appearance & Language");
  const appearanceLabel = tr("外观模式", "Appearance");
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
    <section className="m-pushed-page" aria-label={title}>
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
        <div className="m-scroll-pad">
          <div className="m-field" role="group" aria-label={appearanceLabel}>
            <span className="m-field-label">{appearanceLabel}</span>
            <div className="m-segmented">
              {appearanceOptions.map((option) => {
                const active = themeSnap.settings.appearanceMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={`m-seg-btn${active ? " is-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => { void setAppearanceMode(option.id); }}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {themeSnap.allThemes.length > 1 && (
            <div className="m-field" role="group" aria-label={themeLabel}>
              <span className="m-field-label">{themeLabel}</span>
              <div className="m-theme-strip">
                {themeSnap.allThemes.map((theme) => {
                  const palette = themeSnap.resolvedAppearance === "dark" ? theme.dark : theme.light;
                  const dotColor = palette.accent === "system" ? "#007aff" : palette.accent;
                  const active = themeSnap.activeTheme.id === theme.id;
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      className={`m-theme-swatch${active ? " is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => { void setActiveThemeId(theme.id); }}
                    >
                      <span className="m-theme-dot" aria-hidden="true" style={{ background: dotColor }} />
                      <span className="m-theme-name">{theme.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="m-field" role="group" aria-label={languageLabel}>
            <span className="m-field-label">{languageLabel}</span>
            <div className="m-segmented">
              {localeOptions.map((option) => {
                const active = preference === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={`m-seg-btn${active ? " is-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => { void setPreference(option.id); }}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
