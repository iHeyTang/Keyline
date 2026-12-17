import { useState } from "react";
import {
  useI18n,
  type LocalePreference,
  type ResolvedLocale,
} from "../shared/i18n";
import { SettingsGroup, SettingsRow, SettingsSelect } from "./controls";

function formatLocaleName(locale: ResolvedLocale, uiIsEn: boolean): string {
  if (locale === "zh-CN") {
    return uiIsEn ? "Simplified Chinese (简体中文)" : "简体中文";
  }
  return uiIsEn ? "English" : "English（英文）";
}

export function GeneralPreferences() {
  const { preference, locale, systemLocale, isEn, tr, setPreference } = useI18n();
  const [saving, setSaving] = useState(false);

  const handleChange = async (next: LocalePreference) => {
    if (saving || next === preference) return;
    setSaving(true);
    try {
      await setPreference(next);
    } finally {
      setSaving(false);
    }
  };

  const systemLocaleLabel = formatLocaleName(systemLocale, isEn);
  const selectedLabel = preference === "system"
    ? tr("跟随系统（{lang}）", "Follow System ({lang})", { lang: systemLocaleLabel })
    : preference === "zh-CN"
      ? "简体中文"
      : "English";

  return (
    <section className="settings-page">
      <SettingsGroup title={tr("语言与地区", "Language & Region")}>
        <SettingsRow
          label={tr("界面语言", "Display Language")}
          htmlFor="keyline-locale-select"
          description={tr(
            "支持跟随系统、简体中文或 English。切换后会立即同步到所有窗口、菜单栏与原生提示，无需重启。",
            "Choose Follow System, Simplified Chinese, or English. Updates apply immediately across all windows, the menu bar, and native prompts without restarting.",
          )}
        >
          <SettingsSelect
            id="keyline-locale-select"
            aria-label={tr("选择界面语言", "Choose display language")}
            value={preference}
            selectedLabel={selectedLabel}
            disabled={saving}
            onChange={(e) => {
              void handleChange(e.target.value as LocalePreference);
            }}
          >
            <option value="system">
              {tr("跟随系统（{lang}）", "Follow System ({lang})", { lang: systemLocaleLabel })}
            </option>
            <option value="zh-CN">简体中文</option>
            <option value="en-US">English</option>
          </SettingsSelect>
        </SettingsRow>
        <SettingsRow
          label={tr("当前生效语言", "Active Language")}
          description={
            preference === "system"
              ? tr(
                "当前跟随操作系统语言设置自动切换。",
                "Automatically following your operating system language setting.",
              )
              : tr(
                "已手动锁定界面语言，不受系统语言变更影响。",
                "Display language is pinned manually and independent of OS language changes.",
              )
          }
        >
          <span className="settings-pill">
            {locale === "zh-CN" ? "简体中文 · zh-CN" : "English · en-US"}
          </span>
        </SettingsRow>
      </SettingsGroup>
    </section>
  );
}
