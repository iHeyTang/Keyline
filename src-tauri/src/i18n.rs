use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

const LOCALE_ZH: u8 = 0;
const LOCALE_EN: u8 = 1;

static CURRENT_LOCALE: AtomicU8 = AtomicU8::new(LOCALE_ZH);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LocalePreference {
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

impl Default for LocalePreference {
    fn default() -> Self {
        Self::System
    }
}

impl LocalePreference {
    pub fn parse(raw: &str) -> Self {
        let lower = raw.trim().to_ascii_lowercase();
        match lower.as_str() {
            "zh" | "zh-cn" | "zh_cn" | "zh-hans" => Self::ZhCn,
            "en" | "en-us" | "en_us" => Self::EnUs,
            other if other.starts_with("en-") || other.starts_with("en_") => Self::EnUs,
            other if other.starts_with("zh-") || other.starts_with("zh_") => Self::ZhCn,
            _ => Self::System,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResolvedLocale {
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

impl ResolvedLocale {
    fn as_u8(self) -> u8 {
        match self {
            Self::ZhCn => LOCALE_ZH,
            Self::EnUs => LOCALE_EN,
        }
    }

    pub fn from_tag(tag: &str) -> Self {
        let lower = tag.trim().to_ascii_lowercase();
        if lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_") {
            Self::ZhCn
        } else {
            Self::EnUs
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocaleSnapshot {
    pub preference: LocalePreference,
    pub resolved: ResolvedLocale,
    pub system_locale: ResolvedLocale,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredLocaleConfig {
    preference: LocalePreference,
}

#[derive(Default)]
pub struct CachedLocalePreference(pub Mutex<Option<LocalePreference>>);

#[no_mangle]
pub extern "C" fn keyline_is_english() -> bool {
    is_en()
}

pub fn is_en() -> bool {
    CURRENT_LOCALE.load(Ordering::Relaxed) == LOCALE_EN
}

pub fn tr<'a>(zh: &'a str, en: &'a str) -> &'a str {
    if is_en() {
        en
    } else {
        zh
    }
}

#[cfg(test)]
pub fn set_locale_for_test(locale: ResolvedLocale) {
    CURRENT_LOCALE.store(locale.as_u8(), Ordering::Relaxed);
}

#[cfg(target_os = "macos")]
fn detect_os_locale_tag() -> Option<String> {
    use objc2::rc::Retained;
    use objc2::{class, msg_send};
    use objc2_foundation::{NSArray, NSString};

    unsafe {
        let langs: Option<Retained<NSArray<NSString>>> =
            msg_send![class!(NSLocale), preferredLanguages];
        if let Some(langs) = langs {
            if let Some(first) = langs.firstObject() {
                let s = first.to_string();
                if !s.trim().is_empty() {
                    return Some(s);
                }
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn detect_os_locale_tag() -> Option<String> {
    extern "system" {
        fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
    }
    let mut buf = [0u16; 85];
    let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if len > 1 {
        let s = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
        if !s.trim().is_empty() {
            return Some(s);
        }
    }
    None
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn detect_os_locale_tag() -> Option<String> {
    None
}

fn detect_env_locale_tag() -> Option<String> {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() && trimmed != "C" && trimmed != "POSIX" {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

pub fn detect_system_locale() -> ResolvedLocale {
    if let Some(tag) = detect_os_locale_tag().or_else(detect_env_locale_tag) {
        ResolvedLocale::from_tag(&tag)
    } else {
        ResolvedLocale::ZhCn
    }
}

fn resolve_locale(preference: LocalePreference, system_locale: ResolvedLocale) -> ResolvedLocale {
    match preference {
        LocalePreference::System => system_locale,
        LocalePreference::ZhCn => ResolvedLocale::ZhCn,
        LocalePreference::EnUs => ResolvedLocale::EnUs,
    }
}

fn locale_settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("locale.json"))
}

pub fn load_preference(app: &AppHandle) -> LocalePreference {
    if let Some(cache) = app.try_state::<CachedLocalePreference>() {
        if let Some(pref) = *cache.0.lock().unwrap() {
            return pref;
        }
    }
    let parsed = locale_settings_path(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|content| serde_json::from_str::<StoredLocaleConfig>(&content).ok())
        .map(|cfg| cfg.preference)
        .unwrap_or(LocalePreference::System);
    if let Some(cache) = app.try_state::<CachedLocalePreference>() {
        *cache.0.lock().unwrap() = Some(parsed);
    }
    parsed
}

pub fn current_snapshot(app: &AppHandle) -> LocaleSnapshot {
    let preference = load_preference(app);
    let system_locale = detect_system_locale();
    let resolved = resolve_locale(preference, system_locale);
    CURRENT_LOCALE.store(resolved.as_u8(), Ordering::Relaxed);
    LocaleSnapshot {
        preference,
        resolved,
        system_locale,
    }
}

pub fn init(app: &AppHandle) -> LocaleSnapshot {
    current_snapshot(app)
}

pub fn store_preference(
    app: &AppHandle,
    preference: LocalePreference,
) -> Result<LocaleSnapshot, String> {
    let path = locale_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&StoredLocaleConfig { preference })
        .map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    if let Some(cache) = app.try_state::<CachedLocalePreference>() {
        *cache.0.lock().unwrap() = Some(preference);
    }
    let system_locale = detect_system_locale();
    let resolved = resolve_locale(preference, system_locale);
    CURRENT_LOCALE.store(resolved.as_u8(), Ordering::Relaxed);
    let snapshot = LocaleSnapshot {
        preference,
        resolved,
        system_locale,
    };
    let _ = app.emit("locale-changed", &snapshot);
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_locale_preferences() {
        assert_eq!(LocalePreference::parse("system"), LocalePreference::System);
        assert_eq!(LocalePreference::parse("zh-CN"), LocalePreference::ZhCn);
        assert_eq!(LocalePreference::parse("zh"), LocalePreference::ZhCn);
        assert_eq!(LocalePreference::parse("en-US"), LocalePreference::EnUs);
        assert_eq!(LocalePreference::parse("en-GB"), LocalePreference::EnUs);
        assert_eq!(LocalePreference::parse("unknown"), LocalePreference::System);
    }

    #[test]
    fn resolves_language_tags() {
        assert_eq!(ResolvedLocale::from_tag("zh-Hans-CN"), ResolvedLocale::ZhCn);
        assert_eq!(ResolvedLocale::from_tag("zh_TW"), ResolvedLocale::ZhCn);
        assert_eq!(ResolvedLocale::from_tag("en-US"), ResolvedLocale::EnUs);
        assert_eq!(ResolvedLocale::from_tag("ja-JP"), ResolvedLocale::EnUs);
    }

    #[test]
    fn switches_tr_output() {
        set_locale_for_test(ResolvedLocale::ZhCn);
        assert!(!is_en());
        assert_eq!(tr("设置", "Settings"), "设置");
        set_locale_for_test(ResolvedLocale::EnUs);
        assert!(is_en());
        assert_eq!(tr("设置", "Settings"), "Settings");
        set_locale_for_test(ResolvedLocale::ZhCn);
    }
}
