#[cfg(any(target_os = "macos", test))]
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(target_os = "macos")]
use sha2::{Digest, Sha256};
#[cfg(any(target_os = "macos", test))]
use tauri::Url;

#[cfg(target_os = "macos")]
use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(target_os = "macos")]
use crossbeam_channel::{bounded, RecvTimeoutError};
#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_int, c_void, CStr, CString};

/// Seconds between Chrome/Windows epoch (1601-01-01) and Unix epoch (1970-01-01).
#[cfg(any(target_os = "macos", test))]
const CHROME_EPOCH_OFFSET_SECS: i64 = 11_644_473_600;
/// Cap absurdly far-future expiry timestamps (year 2100) for NSDate compatibility.
#[cfg(any(target_os = "macos", test))]
const MAX_COOKIE_UNIX_SECS: i64 = 4_102_444_800;

#[derive(Debug, Clone, Copy)]
#[cfg(target_os = "macos")]
struct ChromiumBrowserSpec {
    id: &'static str,
    name: &'static str,
    relative_app_support: &'static str,
    keychain_service: &'static str,
    keychain_account: &'static str,
    priority: u8,
}

#[cfg(target_os = "macos")]
const CHROMIUM_BROWSERS: &[ChromiumBrowserSpec] = &[
    ChromiumBrowserSpec {
        id: "google-chrome",
        name: "Google Chrome",
        relative_app_support: "Google/Chrome",
        keychain_service: "Chrome Safe Storage",
        keychain_account: "Chrome",
        priority: 0,
    },
    ChromiumBrowserSpec {
        id: "google-chrome-beta",
        name: "Chrome Beta",
        relative_app_support: "Google/Chrome Beta",
        keychain_service: "Chrome Safe Storage",
        keychain_account: "Chrome",
        priority: 1,
    },
    ChromiumBrowserSpec {
        id: "google-chrome-canary",
        name: "Chrome Canary",
        relative_app_support: "Google/Chrome Canary",
        keychain_service: "Chrome Safe Storage",
        keychain_account: "Chrome",
        priority: 2,
    },
    ChromiumBrowserSpec {
        id: "arc",
        name: "Arc",
        relative_app_support: "Arc/User Data",
        keychain_service: "Arc Safe Storage",
        keychain_account: "Arc",
        priority: 3,
    },
    ChromiumBrowserSpec {
        id: "microsoft-edge",
        name: "Microsoft Edge",
        relative_app_support: "Microsoft Edge",
        keychain_service: "Microsoft Edge Safe Storage",
        keychain_account: "Microsoft Edge",
        priority: 4,
    },
    ChromiumBrowserSpec {
        id: "brave",
        name: "Brave",
        relative_app_support: "BraveSoftware/Brave-Browser",
        keychain_service: "Brave Safe Storage",
        keychain_account: "Brave",
        priority: 5,
    },
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeProfileSummary {
    pub browser_id: String,
    pub browser_name: String,
    pub profile_dir: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub is_default: bool,
    pub has_bookmarks: bool,
    pub bookmark_count: usize,
    pub has_history: bool,
    pub has_top_sites: bool,
    pub has_cookies: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeImportRequest {
    pub browser_id: String,
    pub profile_dir: String,
    #[serde(default = "default_true")]
    pub import_bookmarks: bool,
    #[serde(default = "default_true")]
    pub import_top_sites: bool,
    #[serde(default = "default_true")]
    pub import_history: bool,
    #[serde(default = "default_true")]
    pub import_cookies: bool,
    /// "all" or "domains"
    #[serde(default = "default_cookie_scope")]
    pub cookie_scope: String,
    #[serde(default)]
    pub cookie_domains: Vec<String>,
    #[serde(default = "default_history_limit")]
    pub history_limit: usize,
}

fn default_true() -> bool {
    true
}

fn default_cookie_scope() -> String {
    "all".to_owned()
}

fn default_history_limit() -> usize {
    2000
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChromeImportedBookmark {
    pub title: String,
    pub url: String,
    pub bucket: String,
    pub folder_path: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChromeImportedTopSite {
    pub title: String,
    pub url: String,
    pub rank: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChromeImportedHistoryItem {
    pub title: String,
    pub url: String,
    pub visit_count: i64,
    pub last_visit_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeImportResult {
    pub browser_name: String,
    pub profile_name: String,
    pub bookmarks: Vec<ChromeImportedBookmark>,
    pub top_sites: Vec<ChromeImportedTopSite>,
    pub history: Vec<ChromeImportedHistoryItem>,
    pub cookies_status: String,
    pub cookies_imported: usize,
    pub cookies_skipped: usize,
    pub cookies_domains: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cookies_message: Option<String>,
    pub warnings: Vec<String>,
}

#[cfg(target_os = "macos")]
type CookieImportCallback = extern "C" fn(*mut c_void, *const c_char, *const c_char);

#[cfg(target_os = "macos")]
extern "C" {
    fn keyline_chrome_free_string(ptr: *mut c_char);
    fn keyline_chrome_free_bytes(ptr: *mut u8);
    fn keyline_chrome_read_history_json(
        db_path_utf8: *const c_char,
        limit: c_int,
        out_json: *mut *mut c_char,
        out_error: *mut *mut c_char,
    ) -> c_int;
    fn keyline_chrome_read_top_sites_json(
        db_path_utf8: *const c_char,
        limit: c_int,
        out_json: *mut *mut c_char,
        out_error: *mut *mut c_char,
    ) -> c_int;
    fn keyline_chrome_read_cookies_json(
        db_path_utf8: *const c_char,
        limit: c_int,
        out_json: *mut *mut c_char,
        out_error: *mut *mut c_char,
    ) -> c_int;
    fn keyline_chrome_get_keychain_password(
        service_utf8: *const c_char,
        account_utf8: *const c_char,
        out_bytes: *mut *mut u8,
        out_len: *mut usize,
        out_osstatus: *mut i32,
    ) -> c_int;
    fn keyline_chrome_derive_aes128_key(
        password: *const u8,
        password_len: usize,
        out_key: *mut u8,
    ) -> c_int;
    fn keyline_chrome_decrypt_aes128_cbc(
        key: *const u8,
        ciphertext: *const u8,
        ciphertext_len: usize,
        out_plain: *mut *mut u8,
        out_plain_len: *mut usize,
    ) -> c_int;
    #[cfg(test)]
    fn keyline_chrome_encrypt_aes128_cbc_for_test(
        key: *const u8,
        plaintext: *const u8,
        plaintext_len: usize,
        out_cipher: *mut *mut u8,
        out_cipher_len: *mut usize,
    ) -> c_int;
    #[cfg(test)]
    fn keyline_chrome_validate_cookie_for_test(
        cookie_json_utf8: *const c_char,
        out_is_secure: *mut c_int,
        out_is_httponly: *mut c_int,
        out_has_lax_samesite: *mut c_int,
    ) -> c_int;
    fn keyline_browser_import_cookies(
        cookies_json_utf8: *const c_char,
        ctx: *mut c_void,
        cb: CookieImportCallback,
    );
}

#[cfg(target_os = "macos")]
extern "C" fn cookie_import_trampoline(
    ctx: *mut c_void,
    result_json_utf8: *const c_char,
    error_utf8: *const c_char,
) {
    if ctx.is_null() {
        return;
    }
    let tx = unsafe {
        Box::from_raw(ctx as *mut crossbeam_channel::Sender<Result<serde_json::Value, String>>)
    };
    let outcome = if !error_utf8.is_null() {
        let msg = unsafe { CStr::from_ptr(error_utf8) }
            .to_string_lossy()
            .into_owned();
        Err(msg)
    } else if !result_json_utf8.is_null() {
        let raw = unsafe { CStr::from_ptr(result_json_utf8) }
            .to_string_lossy()
            .into_owned();
        serde_json::from_str::<serde_json::Value>(&raw).map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to parse cookie import result: {e}")
            } else {
                format!("解析 Cookie 导入结果失败：{e}")
            }
        })
    } else {
        Err(crate::i18n::tr(
            "内置浏览器未返回 Cookie 导入结果。",
            "The built-in browser did not return a cookie import result.",
        )
        .into())
    };
    let _ = tx.try_send(outcome);
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn chrome_time_to_unix_ms(chrome_micros: i64) -> Option<i64> {
    if chrome_micros <= 0 {
        return None;
    }
    let secs = chrome_micros / 1_000_000;
    let unix_secs = secs.checked_sub(CHROME_EPOCH_OFFSET_SECS)?;
    if unix_secs <= 0 {
        return None;
    }
    let sub_ms = (chrome_micros % 1_000_000) / 1_000;
    unix_secs.checked_mul(1_000)?.checked_add(sub_ms)
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn chrome_cookie_expiry_to_unix_secs(chrome_micros: i64) -> Option<i64> {
    if chrome_micros <= 0 {
        return None;
    }
    let secs = chrome_micros / 1_000_000;
    let unix_secs = secs.checked_sub(CHROME_EPOCH_OFFSET_SECS)?;
    if unix_secs <= 0 {
        return None;
    }
    Some(unix_secs.min(MAX_COOKIE_UNIX_SECS))
}

#[cfg(any(target_os = "macos", test))]
fn sanitize_http_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.host_str().is_none() {
                return None;
            }
            Some(parsed.to_string())
        }
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn normalize_domain(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn extract_host_from_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    parsed.host_str().map(normalize_domain).filter(|s| !s.is_empty())
}

/// Returns true when a cookie's `host_key` applies to any target domain (either exact match
/// or parent/subdomain relationship, e.g. `.github.com` <-> `gist.github.com`).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn cookie_matches_domains(host_key: &str, allowed_domains: &HashSet<String>) -> bool {
    if allowed_domains.is_empty() {
        return false;
    }
    let cookie_host = normalize_domain(host_key);
    if cookie_host.is_empty() {
        return false;
    }
    if allowed_domains.contains(&cookie_host) {
        return true;
    }
    for target in allowed_domains {
        if target.is_empty() {
            continue;
        }
        // Target is a subdomain of the cookie domain (e.g. cookie=.github.com, target=gist.github.com)
        if target.len() > cookie_host.len()
            && target.ends_with(&cookie_host)
            && target.as_bytes()[target.len() - cookie_host.len() - 1] == b'.'
        {
            return true;
        }
        // Cookie is for a subdomain of a selected site root (e.g. target=feishu.cn, cookie=passport.feishu.cn)
        if cookie_host.len() > target.len()
            && cookie_host.ends_with(target)
            && cookie_host.as_bytes()[cookie_host.len() - target.len() - 1] == b'.'
        {
            return true;
        }
    }
    false
}

/// Strip Chrome 130+ (DB schema version >= 24) 32-byte `SHA256(host_key)` prefix when present.
#[cfg(target_os = "macos")]
pub(crate) fn strip_chrome_v24_host_prefix<'a>(
    plaintext: &'a [u8],
    host_key: &str,
    db_version: i64,
) -> Option<String> {
    let mut hasher = Sha256::new();
    hasher.update(host_key.as_bytes());
    let expected_hash = hasher.finalize();

    if plaintext.len() >= 32 && plaintext[..32] == expected_hash[..] {
        return String::from_utf8(plaintext[32..].to_vec()).ok();
    }

    if let Ok(text) = String::from_utf8(plaintext.to_vec()) {
        return Some(text);
    }

    // Fallback: if schema is v24+ and raw bytes weren't valid UTF-8, try slicing 32 bytes anyway
    // only if the remainder is clean UTF-8 (defensive for unusual host_key casing).
    if db_version >= 24 && plaintext.len() >= 32 {
        let lower_hash = Sha256::digest(host_key.to_ascii_lowercase().as_bytes());
        if plaintext[..32] == lower_hash[..] {
            return String::from_utf8(plaintext[32..].to_vec()).ok();
        }
    }

    None
}

#[cfg(any(target_os = "macos", test))]
fn bucket_label(bucket: &str) -> &'static str {
    match bucket {
        "bookmark_bar" => crate::i18n::tr("书签栏", "Bookmarks Bar"),
        "synced" => crate::i18n::tr("移动书签", "Mobile Bookmarks"),
        _ => crate::i18n::tr("其他书签", "Other Bookmarks"),
    }
}

#[cfg(any(target_os = "macos", test))]
fn collect_bookmarks_from_node(
    node: &serde_json::Value,
    bucket: &str,
    folder_path: &mut Vec<String>,
    seen_urls: &mut HashSet<String>,
    out: &mut Vec<ChromeImportedBookmark>,
) {
    let node_type = node.get("type").and_then(serde_json::Value::as_str).unwrap_or("");
    match node_type {
        "url" => {
            let Some(raw_url) = node.get("url").and_then(serde_json::Value::as_str) else {
                return;
            };
            let Some(url) = sanitize_http_url(raw_url) else {
                return;
            };
            if !seen_urls.insert(url.clone()) {
                return;
            }
            let raw_title = node
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let title = if raw_title.is_empty() {
                extract_host_from_url(&url).unwrap_or_else(|| url.clone())
            } else {
                raw_title.to_owned()
            };
            let added_at_ms = node
                .get("date_added")
                .and_then(|v| {
                    v.as_str()
                        .and_then(|s| s.parse::<i64>().ok())
                        .or_else(|| v.as_i64())
                })
                .and_then(chrome_time_to_unix_ms);

            out.push(ChromeImportedBookmark {
                title,
                url,
                bucket: bucket.to_owned(),
                folder_path: folder_path.clone(),
                added_at_ms,
            });
        }
        "folder" => {
            let folder_name = node
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let pushed = !folder_name.is_empty();
            if pushed {
                folder_path.push(folder_name.to_owned());
            }
            if let Some(children) = node.get("children").and_then(serde_json::Value::as_array) {
                for child in children {
                    collect_bookmarks_from_node(child, bucket, folder_path, seen_urls, out);
                }
            }
            if pushed {
                folder_path.pop();
            }
        }
        _ => {
            if let Some(children) = node.get("children").and_then(serde_json::Value::as_array) {
                for child in children {
                    collect_bookmarks_from_node(child, bucket, folder_path, seen_urls, out);
                }
            }
        }
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_chrome_bookmarks_json(raw: &str) -> Result<Vec<ChromeImportedBookmark>, String> {
    let parsed: serde_json::Value = serde_json::from_str(raw).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to parse Chrome bookmarks file: {e}")
        } else {
            format!("解析 Chrome 书签文件失败：{e}")
        }
    })?;
    let Some(roots) = parsed.get("roots").and_then(serde_json::Value::as_object) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    let mut seen_urls = HashSet::new();

    for bucket in ["bookmark_bar", "other", "synced"] {
        let Some(root_node) = roots.get(bucket) else {
            continue;
        };
        let mut path = vec![bucket_label(bucket).to_owned()];
        if let Some(children) = root_node.get("children").and_then(serde_json::Value::as_array) {
            for child in children {
                collect_bookmarks_from_node(child, bucket, &mut path, &mut seen_urls, &mut out);
            }
        }
    }

    Ok(out)
}

#[cfg(target_os = "macos")]
fn app_support_root() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Application Support"))
}

#[cfg(target_os = "macos")]
fn find_browser_spec(browser_id: &str) -> Option<&'static ChromiumBrowserSpec> {
    CHROMIUM_BROWSERS.iter().find(|spec| spec.id == browser_id)
}

#[cfg(target_os = "macos")]
fn browser_user_data_dir(spec: &ChromiumBrowserSpec) -> Option<PathBuf> {
    Some(app_support_root()?.join(spec.relative_app_support))
}

#[cfg(target_os = "macos")]
fn validate_profile_dir_name(profile_dir: &str) -> Result<&str, String> {
    let trimmed = profile_dir.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err(crate::i18n::tr(
            "无效的浏览器配置文件目录名。",
            "Invalid browser profile directory name.",
        )
        .into());
    }
    Ok(trimmed)
}

#[cfg(any(target_os = "macos", test))]
fn resolve_profile_cookie_path(profile_path: &Path) -> Option<PathBuf> {
    let direct = profile_path.join("Cookies");
    if direct.is_file() {
        return Some(direct);
    }
    let network = profile_path.join("Network").join("Cookies");
    if network.is_file() {
        return Some(network);
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn count_bookmarks_in_file(path: &Path) -> usize {
    let Ok(raw) = fs::read_to_string(path) else {
        return 0;
    };
    parse_chrome_bookmarks_json(&raw).map(|v| v.len()).unwrap_or(0)
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn discover_profiles_in_dir(
    spec_id: &str,
    spec_name: &str,
    user_data_dir: &Path,
) -> Vec<ChromeProfileSummary> {
    if !user_data_dir.is_dir() {
        return Vec::new();
    }

    let mut last_used: Option<String> = None;
    let mut info_map: HashMap<String, (String, Option<String>)> = HashMap::new();

    if let Ok(raw) = fs::read_to_string(user_data_dir.join("Local State")) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(profile_obj) = json.get("profile") {
                last_used = profile_obj
                    .get("last_used")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
                if let Some(cache) = profile_obj
                    .get("info_cache")
                    .and_then(serde_json::Value::as_object)
                {
                    for (dir_name, meta) in cache {
                        let name = meta
                            .get("name")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                meta.get("gaia_name")
                                    .and_then(serde_json::Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            })
                            .unwrap_or(dir_name)
                            .to_owned();
                        let email = meta
                            .get("user_name")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        info_map.insert(dir_name.clone(), (name, email));
                    }
                }
            }
        }
    }

    // Collect candidate profile directories from info_cache + filesystem scan
    let mut candidate_dirs: Vec<String> = info_map.keys().cloned().collect();
    if let Ok(entries) = fs::read_dir(user_data_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let is_profile_name = name == "Default" || name.starts_with("Profile ");
            if is_profile_name && !info_map.contains_key(&name) {
                candidate_dirs.push(name);
            }
        }
    }

    let mut seen = HashSet::new();
    let mut profiles = Vec::new();
    for dir_name in candidate_dirs {
        if !seen.insert(dir_name.clone()) {
            continue;
        }
        let profile_path = user_data_dir.join(&dir_name);
        if !profile_path.is_dir() {
            continue;
        }
        let bookmarks_path = profile_path.join("Bookmarks");
        let history_path = profile_path.join("History");
        let top_sites_path = profile_path.join("Top Sites");
        let has_bookmarks = bookmarks_path.is_file();
        let has_history = history_path.is_file();
        let has_top_sites = top_sites_path.is_file();
        let has_cookies = resolve_profile_cookie_path(&profile_path).is_some();

        if !has_bookmarks && !has_history && !has_cookies && !has_top_sites {
            continue;
        }

        let bookmark_count = if has_bookmarks {
            count_bookmarks_in_file(&bookmarks_path)
        } else {
            0
        };

        let (display_name, email) = info_map.get(&dir_name).cloned().unwrap_or_else(|| {
            let label = if dir_name == "Default" {
                crate::i18n::tr("默认配置文件", "Default Profile").to_owned()
            } else {
                dir_name.clone()
            };
            (label, None)
        });

        let is_default = match last_used.as_deref() {
            Some(last) => last == dir_name,
            None => dir_name == "Default",
        };

        profiles.push(ChromeProfileSummary {
            browser_id: spec_id.to_owned(),
            browser_name: spec_name.to_owned(),
            profile_dir: dir_name,
            display_name,
            email,
            is_default,
            has_bookmarks,
            bookmark_count,
            has_history,
            has_top_sites,
            has_cookies,
        });
    }

    profiles.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.profile_dir.cmp(&b.profile_dir))
    });

    profiles
}

fn list_profiles_sync() -> Vec<ChromeProfileSummary> {
    #[cfg(not(target_os = "macos"))]
    {
        return Vec::new();
    }

    #[cfg(target_os = "macos")]
    {
        let mut results: Vec<(u8, ChromeProfileSummary)> = Vec::new();
        for spec in CHROMIUM_BROWSERS {
            let Some(dir) = browser_user_data_dir(spec) else {
                continue;
            };
            for profile in discover_profiles_in_dir(spec.id, spec.name, &dir) {
                results.push((spec.priority, profile));
            }
        }
        results.sort_by(|(pa, a), (pb, b)| {
            pa.cmp(pb)
                .then_with(|| b.is_default.cmp(&a.is_default))
                .then_with(|| a.profile_dir.cmp(&b.profile_dir))
        });
        results.into_iter().map(|(_, p)| p).collect()
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn list_chromium_profile_paths() -> Vec<PathBuf> {
    let mut results: Vec<(u8, bool, String, PathBuf)> = Vec::new();
    for spec in CHROMIUM_BROWSERS {
        let Some(dir) = browser_user_data_dir(spec) else {
            continue;
        };
        for profile in discover_profiles_in_dir(spec.id, spec.name, &dir) {
            let path = dir.join(&profile.profile_dir);
            if path.is_dir() {
                results.push((spec.priority, profile.is_default, profile.profile_dir, path));
            }
        }
    }
    results.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    results.into_iter().map(|(_, _, _, p)| p).collect()
}

#[cfg(target_os = "macos")]
pub(crate) fn copy_sqlite_with_wal_pub(
    src_db: &Path,
    temp_dir: &Path,
    dest_name: &str,
) -> Result<PathBuf, String> {
    copy_sqlite_with_wal(src_db, temp_dir, dest_name)
}

#[cfg(target_os = "macos")]
fn copy_sqlite_with_wal(src_db: &Path, temp_dir: &Path, dest_name: &str) -> Result<PathBuf, String> {
    let dest = temp_dir.join(dest_name);
    fs::copy(src_db, &dest).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to copy database file: {e}")
        } else {
            format!("复制数据库副本失败：{e}")
        }
    })?;

    for suffix in ["-wal", "-shm"] {
        let mut sidecar_src = src_db.as_os_str().to_os_string();
        sidecar_src.push(suffix);
        let sidecar_src_path = PathBuf::from(sidecar_src);
        if sidecar_src_path.is_file() {
            let mut sidecar_dest = dest.as_os_str().to_os_string();
            sidecar_dest.push(suffix);
            let _ = fs::copy(&sidecar_src_path, PathBuf::from(sidecar_dest));
        }
    }

    Ok(dest)
}

#[cfg(target_os = "macos")]
unsafe fn take_c_string(ptr: *mut c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let s = CStr::from_ptr(ptr).to_string_lossy().into_owned();
    keyline_chrome_free_string(ptr);
    Some(s)
}

#[cfg(target_os = "macos")]
fn read_sqlite_json(
    db_path: &Path,
    limit: usize,
    reader: unsafe extern "C" fn(*const c_char, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int,
) -> Result<serde_json::Value, String> {
    let c_path = CString::new(db_path.to_string_lossy().as_bytes()).map_err(|_| {
        crate::i18n::tr("数据库路径包含无效字符。", "Database path contains invalid characters.")
            .to_owned()
    })?;
    let mut out_json: *mut c_char = std::ptr::null_mut();
    let mut out_err: *mut c_char = std::ptr::null_mut();
    let rc = unsafe { reader(c_path.as_ptr(), limit as c_int, &mut out_json, &mut out_err) };
    let err_str = unsafe { take_c_string(out_err) };
    let json_str = unsafe { take_c_string(out_json) };

    if rc != 0 {
        return Err(err_str.unwrap_or_else(|| {
            crate::i18n::tr(
                "读取 Chrome SQLite 数据库失败。",
                "Failed to read Chrome SQLite database.",
            )
            .into()
        }));
    }
    let raw = json_str.ok_or_else(|| {
        crate::i18n::tr("Chrome 数据库返回空结果。", "Chrome database returned an empty result.")
            .to_owned()
    })?;
    serde_json::from_str(&raw).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to parse database JSON: {e}")
        } else {
            format!("解析数据库 JSON 失败：{e}")
        }
    })
}

#[cfg(target_os = "macos")]
fn read_history_from_profile(
    profile_path: &Path,
    limit: usize,
) -> Result<Vec<ChromeImportedHistoryItem>, String> {
    let src = profile_path.join("History");
    if !src.is_file() {
        return Ok(Vec::new());
    }
    let tmp = tempfile::tempdir().map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to create temporary directory: {e}")
        } else {
            format!("创建临时目录失败：{e}")
        }
    })?;
    let copy = copy_sqlite_with_wal(&src, tmp.path(), "History")?;
    let json = read_sqlite_json(&copy, limit.clamp(10, 5000), keyline_chrome_read_history_json)?;
    let Some(arr) = json.as_array() else {
        return Ok(Vec::new());
    };

    let mut seen = HashSet::new();
    let mut items = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(raw_url) = entry.get("url").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some(url) = sanitize_http_url(raw_url) else {
            continue;
        };
        if !seen.insert(url.clone()) {
            continue;
        }
        let raw_title = entry
            .get("title")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let title = if raw_title.is_empty() {
            extract_host_from_url(&url).unwrap_or_else(|| url.clone())
        } else {
            raw_title.to_owned()
        };
        let visit_count = entry
            .get("visitCount")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(1)
            .max(1);
        let last_visit_ms = entry
            .get("lastVisitUtc")
            .and_then(serde_json::Value::as_i64)
            .and_then(chrome_time_to_unix_ms)
            .unwrap_or(0);

        items.push(ChromeImportedHistoryItem {
            title,
            url,
            visit_count,
            last_visit_ms,
        });
    }
    Ok(items)
}

#[cfg(target_os = "macos")]
fn read_top_sites_from_profile(
    profile_path: &Path,
    limit: usize,
) -> Result<Vec<ChromeImportedTopSite>, String> {
    let src = profile_path.join("Top Sites");
    if !src.is_file() {
        return Ok(Vec::new());
    }
    let tmp = tempfile::tempdir().map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to create temporary directory: {e}")
        } else {
            format!("创建临时目录失败：{e}")
        }
    })?;
    let copy = copy_sqlite_with_wal(&src, tmp.path(), "TopSites")?;
    let json = read_sqlite_json(&copy, limit.clamp(1, 50), keyline_chrome_read_top_sites_json)?;
    let Some(arr) = json.as_array() else {
        return Ok(Vec::new());
    };

    let mut seen = HashSet::new();
    let mut items = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(raw_url) = entry.get("url").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some(url) = sanitize_http_url(raw_url) else {
            continue;
        };
        if !seen.insert(url.clone()) {
            continue;
        }
        let raw_title = entry
            .get("title")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let title = if raw_title.is_empty() {
            extract_host_from_url(&url).unwrap_or_else(|| url.clone())
        } else {
            raw_title.to_owned()
        };
        let rank = entry.get("rank").and_then(serde_json::Value::as_i64).unwrap_or(0);
        items.push(ChromeImportedTopSite { title, url, rank });
    }
    Ok(items)
}

#[cfg(target_os = "macos")]
fn derive_chrome_aes_key(password: &[u8]) -> Result<[u8; 16], String> {
    let mut key = [0u8; 16];
    let rc = unsafe { keyline_chrome_derive_aes128_key(password.as_ptr(), password.len(), key.as_mut_ptr()) };
    if rc != 0 {
        return Err(crate::i18n::tr(
            "派生 Chrome 解密密钥失败。",
            "Failed to derive Chrome decryption key.",
        )
        .into());
    }
    Ok(key)
}

#[cfg(target_os = "macos")]
fn decrypt_v10_cookie(key: &[u8; 16], encrypted_value: &[u8], host_key: &str, db_version: i64) -> Option<String> {
    if encrypted_value.len() <= 3 {
        return None;
    }
    let prefix = &encrypted_value[..3];
    if prefix != b"v10" && prefix != b"v11" {
        return None;
    }
    let cipher = &encrypted_value[3..];
    if cipher.is_empty() {
        return None;
    }
    let mut plain_ptr: *mut u8 = std::ptr::null_mut();
    let mut plain_len: usize = 0;
    let rc = unsafe {
        keyline_chrome_decrypt_aes128_cbc(
            key.as_ptr(),
            cipher.as_ptr(),
            cipher.len(),
            &mut plain_ptr,
            &mut plain_len,
        )
    };
    if rc != 0 || plain_ptr.is_null() {
        if !plain_ptr.is_null() {
            unsafe { keyline_chrome_free_bytes(plain_ptr) };
        }
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(plain_ptr, plain_len) }.to_vec();
    unsafe { keyline_chrome_free_bytes(plain_ptr) };

    strip_chrome_v24_host_prefix(&bytes, host_key, db_version)
}

#[cfg(target_os = "macos")]
enum KeychainPasswordOutcome {
    Found(Vec<u8>),
    Denied,
    NotFound,
    Error(i32),
}

#[cfg(target_os = "macos")]
fn read_keychain_secret(service: &str, account: &str) -> KeychainPasswordOutcome {
    let Ok(c_service) = CString::new(service) else {
        return KeychainPasswordOutcome::Error(-50);
    };
    let Ok(c_account) = CString::new(account) else {
        return KeychainPasswordOutcome::Error(-50);
    };
    let mut bytes_ptr: *mut u8 = std::ptr::null_mut();
    let mut bytes_len: usize = 0;
    let mut os_status: i32 = 0;

    let rc = unsafe {
        keyline_chrome_get_keychain_password(
            c_service.as_ptr(),
            c_account.as_ptr(),
            &mut bytes_ptr,
            &mut bytes_len,
            &mut os_status,
        )
    };

    if rc == 0 && !bytes_ptr.is_null() && bytes_len > 0 {
        let secret = unsafe { std::slice::from_raw_parts(bytes_ptr, bytes_len) }.to_vec();
        unsafe { keyline_chrome_free_bytes(bytes_ptr) };
        return KeychainPasswordOutcome::Found(secret);
    }

    if !bytes_ptr.is_null() {
        unsafe { keyline_chrome_free_bytes(bytes_ptr) };
    }

    match os_status {
        -128 | -25293 | -25308 => KeychainPasswordOutcome::Denied,
        -25300 => KeychainPasswordOutcome::NotFound,
        other => KeychainPasswordOutcome::Error(other),
    }
}

#[cfg(target_os = "macos")]
struct CookieImportOutcome {
    status: String,
    imported: usize,
    skipped: usize,
    domains: usize,
    message: Option<String>,
}

#[cfg(target_os = "macos")]
fn import_cookies_from_profile(
    spec: &ChromiumBrowserSpec,
    profile_path: &Path,
    cookie_scope: &str,
    allowed_domains: &HashSet<String>,
) -> CookieImportOutcome {
    let Some(cookie_db_src) = resolve_profile_cookie_path(profile_path) else {
        return CookieImportOutcome {
            status: "not_found".into(),
            imported: 0,
            skipped: 0,
            domains: 0,
            message: Some(if crate::i18n::is_en() {
                format!("Cookies database not found in {}.", spec.name)
            } else {
                format!("未在 {} 中找到 Cookies 数据库。", spec.name)
            }),
        };
    };

    let tmp = match tempfile::tempdir() {
        Ok(d) => d,
        Err(e) => {
            return CookieImportOutcome {
                status: "error".into(),
                imported: 0,
                skipped: 0,
                domains: 0,
                message: Some(if crate::i18n::is_en() {
                    format!("Failed to prepare temporary file: {e}")
                } else {
                    format!("准备临时文件失败：{e}")
                }),
            };
        }
    };
    let copy = match copy_sqlite_with_wal(&cookie_db_src, tmp.path(), "Cookies") {
        Ok(p) => p,
        Err(e) => {
            return CookieImportOutcome {
                status: "error".into(),
                imported: 0,
                skipped: 0,
                domains: 0,
                message: Some(e),
            };
        }
    };

    let parsed = match read_sqlite_json(&copy, 12_000, keyline_chrome_read_cookies_json) {
        Ok(v) => v,
        Err(e) => {
            return CookieImportOutcome {
                status: "error".into(),
                imported: 0,
                skipped: 0,
                domains: 0,
                message: Some(e),
            };
        }
    };

    let db_version = parsed
        .get("dbVersion")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let rows = parsed
        .get("cookies")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();

    if rows.is_empty() {
        return CookieImportOutcome {
            status: "empty".into(),
            imported: 0,
            skipped: 0,
            domains: 0,
            message: Some(
                crate::i18n::tr(
                    "该配置文件中没有可导入的站点 Cookie。",
                    "No importable site cookies found in this profile.",
                )
                .into(),
            ),
        };
    }

    let filter_by_domains = cookie_scope == "domains" && !allowed_domains.is_empty();
    let now_unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Check whether any candidate row actually requires Keychain decryption before prompting!
    let mut needs_keychain = false;
    let mut candidate_rows = Vec::new();
    for row in rows {
        let host_key = row
            .get("hostKey")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        let name = row
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        if host_key.is_empty() || name.is_empty() {
            continue;
        }
        if filter_by_domains && !cookie_matches_domains(host_key, allowed_domains) {
            continue;
        }
        let expires_utc = row
            .get("expiresUtc")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        if expires_utc > 0 {
            if let Some(exp_secs) = chrome_cookie_expiry_to_unix_secs(expires_utc) {
                if exp_secs <= now_unix_secs {
                    continue;
                }
            }
        }
        let plain_val = row
            .get("value")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let enc_b64 = row
            .get("encryptedValueB64")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if plain_val.is_empty() && !enc_b64.is_empty() {
            needs_keychain = true;
        }
        candidate_rows.push(row);
    }

    if candidate_rows.is_empty() {
        return CookieImportOutcome {
            status: "empty".into(),
            imported: 0,
            skipped: 0,
            domains: 0,
            message: Some(if filter_by_domains {
                crate::i18n::tr(
                    "所选站点域名下暂未找到有效登录态 Cookie。",
                    "No valid sign-in cookies found for the selected site domains.",
                )
                .into()
            } else {
                crate::i18n::tr(
                    "未找到未过期的有效登录态 Cookie。",
                    "No unexpired valid sign-in cookies found.",
                )
                .into()
            }),
        };
    }

    let aes_key = if needs_keychain {
        match read_keychain_secret(spec.keychain_service, spec.keychain_account) {
            KeychainPasswordOutcome::Found(secret) => match derive_chrome_aes_key(&secret) {
                Ok(key) => Some(key),
                Err(e) => {
                    return CookieImportOutcome {
                        status: "error".into(),
                        imported: 0,
                        skipped: candidate_rows.len(),
                        domains: 0,
                        message: Some(e),
                    };
                }
            },
            KeychainPasswordOutcome::Denied => {
                return CookieImportOutcome {
                    status: "keychain_denied".into(),
                    imported: 0,
                    skipped: candidate_rows.len(),
                    domains: 0,
                    message: Some(if crate::i18n::is_en() {
                        format!(
                            "macOS Keychain access was not granted ({}), so sign-in cookie import was skipped; bookmarks and history are unaffected.",
                            spec.keychain_service
                        )
                    } else {
                        format!(
                            "未获得 macOS 钥匙串授权（{}），已跳过登录态导入；书签与历史记录不受影响。",
                            spec.keychain_service
                        )
                    }),
                };
            }
            KeychainPasswordOutcome::NotFound => {
                return CookieImportOutcome {
                    status: "not_found".into(),
                    imported: 0,
                    skipped: candidate_rows.len(),
                    domains: 0,
                    message: Some(if crate::i18n::is_en() {
                        format!(
                            "Key {} was not found in the system Keychain, so encrypted cookie import was skipped.",
                            spec.keychain_service
                        )
                    } else {
                        format!(
                            "系统钥匙串中未找到 {} 密钥，已跳过加密登录态导入。",
                            spec.keychain_service
                        )
                    }),
                };
            }
            KeychainPasswordOutcome::Error(code) => {
                return CookieImportOutcome {
                    status: "error".into(),
                    imported: 0,
                    skipped: candidate_rows.len(),
                    domains: 0,
                    message: Some(if crate::i18n::is_en() {
                        format!(
                            "Failed to read system Keychain (status {code}), so sign-in cookie import was skipped."
                        )
                    } else {
                        format!(
                            "读取系统钥匙串失败（状态码 {code}），已跳过登录态导入。"
                        )
                    }),
                };
            }
        }
    } else {
        None
    };

    let mut decrypted_payload = Vec::with_capacity(candidate_rows.len());
    let mut pre_skipped = 0usize;

    for row in candidate_rows {
        let host_key = row
            .get("hostKey")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        let name = row
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        let path = row
            .get("path")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("/");
        let plain_val = row
            .get("value")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let enc_b64 = row
            .get("encryptedValueB64")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");

        let resolved_value = if !plain_val.is_empty() {
            Some(plain_val.to_owned())
        } else if !enc_b64.is_empty() {
            if let Some(ref key) = aes_key {
                STANDARD
                    .decode(enc_b64)
                    .ok()
                    .and_then(|bytes| decrypt_v10_cookie(key, &bytes, host_key, db_version))
            } else {
                None
            }
        } else {
            Some(String::new())
        };

        let Some(value) = resolved_value else {
            pre_skipped += 1;
            continue;
        };

        let expires_utc = row
            .get("expiresUtc")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        let expires_unix_sec = if expires_utc > 0 {
            chrome_cookie_expiry_to_unix_secs(expires_utc)
        } else {
            None
        };
        let is_secure = row
            .get("isSecure")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let is_http_only = row
            .get("isHttpOnly")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let same_site = match row.get("sameSite").and_then(serde_json::Value::as_i64).unwrap_or(-1) {
            1 => "lax",
            2 => "strict",
            _ => "",
        };

        decrypted_payload.push(serde_json::json!({
            "domain": host_key,
            "name": name,
            "value": value,
            "path": path,
            "expiresUnixSec": expires_unix_sec,
            "isSecure": is_secure,
            "isHttpOnly": is_http_only,
            "sameSite": same_site,
        }));
    }

    if decrypted_payload.is_empty() {
        return CookieImportOutcome {
            status: "empty".into(),
            imported: 0,
            skipped: pre_skipped,
            domains: 0,
            message: Some(
                crate::i18n::tr(
                    "未能解密出可写入的 Cookie。",
                    "Could not decrypt any cookies to import.",
                )
                .into(),
            ),
        };
    }

    let payload_str = match serde_json::to_string(&decrypted_payload) {
        Ok(s) => s,
        Err(e) => {
            return CookieImportOutcome {
                status: "error".into(),
                imported: 0,
                skipped: pre_skipped + decrypted_payload.len(),
                domains: 0,
                message: Some(if crate::i18n::is_en() {
                    format!("Failed to serialize cookie data: {e}")
                } else {
                    format!("序列化 Cookie 数据失败：{e}")
                }),
            };
        }
    };
    let c_payload = match CString::new(payload_str) {
        Ok(c) => c,
        Err(_) => {
            return CookieImportOutcome {
                status: "error".into(),
                imported: 0,
                skipped: pre_skipped + decrypted_payload.len(),
                domains: 0,
                message: Some(
                    crate::i18n::tr(
                        "Cookie 内容包含非法 NUL 字符。",
                        "Cookie content contains an invalid NUL character.",
                    )
                    .into(),
                ),
            };
        }
    };

    let (tx, rx) = bounded::<Result<serde_json::Value, String>>(1);
    let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
    unsafe {
        keyline_browser_import_cookies(c_payload.as_ptr(), ctx, cookie_import_trampoline);
    }

    match rx.recv_timeout(Duration::from_secs(30)) {
        Ok(Ok(summary)) => {
            let imported = summary
                .get("importedCount")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0) as usize;
            let skipped = summary
                .get("skippedCount")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0) as usize
                + pre_skipped;
            let domains = summary
                .get("domainCount")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0) as usize;
            CookieImportOutcome {
                status: if imported > 0 { "imported" } else { "empty" }.into(),
                imported,
                skipped,
                domains,
                message: None,
            }
        }
        Ok(Err(err)) => CookieImportOutcome {
            status: "error".into(),
            imported: 0,
            skipped: pre_skipped + decrypted_payload.len(),
            domains: 0,
            message: Some(err),
        },
        Err(RecvTimeoutError::Timeout) => CookieImportOutcome {
            status: "error".into(),
            imported: 0,
            skipped: pre_skipped + decrypted_payload.len(),
            domains: 0,
            message: Some(
                crate::i18n::tr(
                    "写入内置浏览器登录态超时（30 秒）。",
                    "Timed out writing sign-in cookies to the built-in browser (30s).",
                )
                .into(),
            ),
        },
        Err(RecvTimeoutError::Disconnected) => CookieImportOutcome {
            status: "error".into(),
            imported: 0,
            skipped: pre_skipped + decrypted_payload.len(),
            domains: 0,
            message: Some(
                crate::i18n::tr(
                    "写入内置浏览器登录态通道中断。",
                    "Channel disconnected while writing sign-in cookies to the built-in browser.",
                )
                .into(),
            ),
        },
    }
}

fn execute_import_sync(
    app: &tauri::AppHandle,
    req: ChromeImportRequest,
) -> Result<ChromeImportResult, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, req);
        return Err(crate::i18n::tr(
            "当前平台暂未实现从 Chrome 导入浏览器数据。",
            "Importing browser data from Chrome is not implemented on this platform.",
        )
        .into());
    }

    #[cfg(target_os = "macos")]
    {
        let spec = find_browser_spec(req.browser_id.trim()).ok_or_else(|| {
            if crate::i18n::is_en() {
                format!("Unsupported source browser: {}", req.browser_id)
            } else {
                format!("不支持的源浏览器：{}", req.browser_id)
            }
        })?;
        let profile_dir = validate_profile_dir_name(&req.profile_dir)?;
        let user_data_dir = browser_user_data_dir(spec).ok_or_else(|| {
            crate::i18n::tr(
                "无法定位系统 Application Support 目录。",
                "Unable to locate the system Application Support directory.",
            )
            .to_owned()
        })?;
        let profile_path = user_data_dir.join(profile_dir);
        if !profile_path.is_dir() {
            return Err(if crate::i18n::is_en() {
                format!("{} profile directory not found: {}", spec.name, profile_dir)
            } else {
                format!("找不到 {} 配置文件目录：{}", spec.name, profile_dir)
            });
        }

        let profile_name = discover_profiles_in_dir(spec.id, spec.name, &user_data_dir)
            .into_iter()
            .find(|p| p.profile_dir == profile_dir)
            .map(|p| p.display_name)
            .unwrap_or_else(|| profile_dir.to_owned());

        let mut warnings = Vec::new();
        let mut bookmarks = Vec::new();
        let mut top_sites = Vec::new();
        let mut history = Vec::new();

        if req.import_bookmarks {
            let bookmarks_file = profile_path.join("Bookmarks");
            if bookmarks_file.is_file() {
                match fs::read_to_string(&bookmarks_file)
                    .map_err(|e| {
                        if crate::i18n::is_en() {
                            format!("Failed to read bookmarks file: {e}")
                        } else {
                            format!("读取书签文件失败：{e}")
                        }
                    })
                    .and_then(|raw| parse_chrome_bookmarks_json(&raw))
                {
                    Ok(items) => bookmarks = items,
                    Err(err) => warnings.push(err),
                }
            }
        }

        if req.import_top_sites {
            match read_top_sites_from_profile(&profile_path, 24) {
                Ok(items) => top_sites = items,
                Err(err) => warnings.push(err),
            }
        }

        if req.import_history {
            match read_history_from_profile(&profile_path, req.history_limit) {
                Ok(items) => history = items,
                Err(err) => warnings.push(err),
            }
        }

        // Also ingest cached favicons from this profile's Favicons SQLite DB (non-fatal, no Keychain needed).
        let mut favicon_urls: Vec<String> = Vec::with_capacity(
            bookmarks.len() + top_sites.len() + history.len().min(200),
        );
        for bm in &bookmarks {
            favicon_urls.push(bm.url.clone());
        }
        for site in &top_sites {
            favicon_urls.push(site.url.clone());
        }
        for item in history.iter().take(200) {
            favicon_urls.push(item.url.clone());
        }
        if !favicon_urls.is_empty() {
            let _ = crate::browser_favicons::ingest_chromium_profile_favicons(
                app,
                &profile_path,
                &favicon_urls,
            );
        }

        let cookie_outcome = if req.import_cookies {
            let mut domain_set: HashSet<String> = req
                .cookie_domains
                .iter()
                .map(|d| normalize_domain(d))
                .filter(|d| !d.is_empty())
                .collect();

            if req.cookie_scope == "domains" {
                for bm in &bookmarks {
                    if let Some(host) = extract_host_from_url(&bm.url) {
                        domain_set.insert(host);
                    }
                }
                for site in &top_sites {
                    if let Some(host) = extract_host_from_url(&site.url) {
                        domain_set.insert(host);
                    }
                }
            }

            import_cookies_from_profile(spec, &profile_path, &req.cookie_scope, &domain_set)
        } else {
            CookieImportOutcome {
                status: "skipped".into(),
                imported: 0,
                skipped: 0,
                domains: 0,
                message: None,
            }
        };

        Ok(ChromeImportResult {
            browser_name: spec.name.to_owned(),
            profile_name,
            bookmarks,
            top_sites,
            history,
            cookies_status: cookie_outcome.status,
            cookies_imported: cookie_outcome.imported,
            cookies_skipped: cookie_outcome.skipped,
            cookies_domains: cookie_outcome.domains,
            cookies_message: cookie_outcome.message,
            warnings,
        })
    }
}

#[tauri::command]
pub(crate) async fn browser_chrome_list_profiles() -> Result<Vec<ChromeProfileSummary>, String> {
    tauri::async_runtime::spawn_blocking(list_profiles_sync)
        .await
        .map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to detect Chrome profiles: {e}")
            } else {
                format!("检测 Chrome 配置文件失败：{e}")
            }
        })
}

#[tauri::command]
pub(crate) async fn browser_chrome_import(
    app: tauri::AppHandle,
    request: ChromeImportRequest,
) -> Result<ChromeImportResult, String> {
    tauri::async_runtime::spawn_blocking(move || execute_import_sync(&app, request))
        .await
        .map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to import Chrome data: {e}")
            } else {
                format!("导入 Chrome 数据失败：{e}")
            }
        })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_chrome_timestamps_accurately() {
        // 2024-01-01T00:00:00Z -> Unix 1704067200s -> Chrome micros = (1704067200 + 11644473600) * 1_000_000
        let chrome_us = (1_704_067_200i64 + CHROME_EPOCH_OFFSET_SECS) * 1_000_000 + 456_000;
        assert_eq!(chrome_time_to_unix_ms(chrome_us), Some(1_704_067_200_456));
        assert_eq!(chrome_time_to_unix_ms(0), None);
        assert_eq!(chrome_time_to_unix_ms(-5), None);

        assert_eq!(
            chrome_cookie_expiry_to_unix_secs(chrome_us),
            Some(1_704_067_200)
        );
        // Far future date clamped to year 2100
        let far_future = (9_000_000_000i64 + CHROME_EPOCH_OFFSET_SECS) * 1_000_000;
        assert_eq!(
            chrome_cookie_expiry_to_unix_secs(far_future),
            Some(MAX_COOKIE_UNIX_SECS)
        );
    }

    #[test]
    fn parses_nested_chrome_bookmarks_and_filters_unsafe_urls() {
        let sample = r#"{
            "checksum": "abc",
            "roots": {
                "bookmark_bar": {
                    "type": "folder",
                    "name": "Bookmarks Bar",
                    "children": [
                        {
                            "type": "url",
                            "name": "GitHub",
                            "url": "https://github.com/",
                            "date_added": "13348540800000000"
                        },
                        {
                            "type": "url",
                            "name": "Internal Settings",
                            "url": "chrome://settings"
                        },
                        {
                            "type": "url",
                            "name": "Bookmarklet",
                            "url": "javascript:alert(1)"
                        },
                        {
                            "type": "folder",
                            "name": "工作",
                            "children": [
                                {
                                    "type": "url",
                                    "name": "飞书文档",
                                    "url": "https://www.feishu.cn/docs"
                                },
                                {
                                    "type": "url",
                                    "name": "GitHub Duplicate",
                                    "url": "https://github.com/"
                                }
                            ]
                        }
                    ]
                },
                "other": {
                    "type": "folder",
                    "name": "Other Bookmarks",
                    "children": [
                        {
                            "type": "url",
                            "name": "",
                            "url": "https://linear.app/team"
                        }
                    ]
                }
            }
        }"#;

        let items = parse_chrome_bookmarks_json(sample).expect("parse bookmarks");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].title, "GitHub");
        assert_eq!(items[0].bucket, "bookmark_bar");
        assert_eq!(items[0].folder_path, vec!["书签栏"]);
        assert!(items[0].added_at_ms.is_some());

        assert_eq!(items[1].title, "飞书文档");
        assert_eq!(items[1].folder_path, vec!["书签栏", "工作"]);

        assert_eq!(items[2].title, "linear.app");
        assert_eq!(items[2].bucket, "other");
        assert_eq!(items[2].folder_path, vec!["其他书签"]);
    }

    #[test]
    fn matches_cookie_domains_safely_without_suffix_confusion() {
        let mut allowed = HashSet::new();
        allowed.insert("github.com".to_owned());
        allowed.insert("feishu.cn".to_owned());

        assert!(cookie_matches_domains(".github.com", &allowed));
        assert!(cookie_matches_domains("github.com", &allowed));
        assert!(cookie_matches_domains("gist.github.com", &allowed));
        assert!(cookie_matches_domains(".passport.feishu.cn", &allowed));
        assert!(!cookie_matches_domains("evilgithub.com", &allowed));
        assert!(!cookie_matches_domains(".notfeishu.cn", &allowed));
    }

    #[test]
    fn discovers_profiles_from_local_state_and_default_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("Local State"),
            r#"{
                "profile": {
                    "last_used": "Profile 1",
                    "info_cache": {
                        "Default": { "name": "个人", "user_name": "me@example.com" },
                        "Profile 1": { "name": "工作", "user_name": "work@company.com" }
                    }
                }
            }"#,
        )
        .unwrap();

        fs::create_dir_all(dir.path().join("Default")).unwrap();
        fs::write(
            dir.path().join("Default/Bookmarks"),
            r#"{"roots":{"bookmark_bar":{"type":"folder","children":[{"type":"url","name":"A","url":"https://a.com"}]}}}"#,
        )
        .unwrap();

        fs::create_dir_all(dir.path().join("Profile 1")).unwrap();
        fs::write(dir.path().join("Profile 1/History"), b"stub").unwrap();
        fs::write(dir.path().join("Profile 1/Cookies"), b"stub").unwrap();

        let profiles = discover_profiles_in_dir("google-chrome", "Google Chrome", dir.path());
        assert_eq!(profiles.len(), 2);
        // last_used ("Profile 1") sorted first
        assert_eq!(profiles[0].profile_dir, "Profile 1");
        assert_eq!(profiles[0].display_name, "工作");
        assert!(profiles[0].is_default);
        assert!(profiles[0].has_cookies);
        assert!(profiles[0].has_history);

        assert_eq!(profiles[1].profile_dir, "Default");
        assert_eq!(profiles[1].bookmark_count, 1);
        assert!(!profiles[1].is_default);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn decrypts_v10_cookies_for_both_legacy_and_chrome_130_v24_formats() {
        let key = derive_chrome_aes_key(b"test-safe-storage-secret").expect("derive key");

        // 1. Pre-v24 plaintext
        let plain_legacy = b"session_token_abc123";
        let mut cipher_ptr: *mut u8 = std::ptr::null_mut();
        let mut cipher_len: usize = 0;
        let rc = unsafe {
            keyline_chrome_encrypt_aes128_cbc_for_test(
                key.as_ptr(),
                plain_legacy.as_ptr(),
                plain_legacy.len(),
                &mut cipher_ptr,
                &mut cipher_len,
            )
        };
        assert_eq!(rc, 0);
        let mut blob_legacy = b"v10".to_vec();
        blob_legacy.extend_from_slice(unsafe { std::slice::from_raw_parts(cipher_ptr, cipher_len) });
        unsafe { keyline_chrome_free_bytes(cipher_ptr) };

        let decoded_legacy = decrypt_v10_cookie(&key, &blob_legacy, ".github.com", 21);
        assert_eq!(decoded_legacy.as_deref(), Some("session_token_abc123"));

        // 2. Chrome 130+ v24 format: SHA256(host_key) || value
        let host = ".github.com";
        let mut plain_v24 = Sha256::digest(host.as_bytes()).to_vec();
        plain_v24.extend_from_slice(b"gho_super_secret_v24");

        let mut cipher2_ptr: *mut u8 = std::ptr::null_mut();
        let mut cipher2_len: usize = 0;
        let rc2 = unsafe {
            keyline_chrome_encrypt_aes128_cbc_for_test(
                key.as_ptr(),
                plain_v24.as_ptr(),
                plain_v24.len(),
                &mut cipher2_ptr,
                &mut cipher2_len,
            )
        };
        assert_eq!(rc2, 0);
        let mut blob_v24 = b"v10".to_vec();
        blob_v24.extend_from_slice(unsafe { std::slice::from_raw_parts(cipher2_ptr, cipher2_len) });
        unsafe { keyline_chrome_free_bytes(cipher2_ptr) };

        let decoded_v24 = decrypt_v10_cookie(&key, &blob_v24, host, 24);
        assert_eq!(decoded_v24.as_deref(), Some("gho_super_secret_v24"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_history_and_top_sites_from_real_sqlite_via_ffi() {
        let dir = tempfile::tempdir().expect("tempdir");
        let history_db = dir.path().join("History");
        let top_sites_db = dir.path().join("Top Sites");

        let status = std::process::Command::new("/usr/bin/sqlite3")
            .arg(&history_db)
            .arg(
                "CREATE TABLE urls (url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER, hidden INTEGER); \
                 INSERT INTO urls VALUES ('https://github.com/keyline', 'Keyline Repo', 12, 13348540800000000, 0); \
                 INSERT INTO urls VALUES ('chrome://extensions', 'Extensions', 5, 13348540900000000, 0); \
                 INSERT INTO urls VALUES ('https://hidden.example.com', 'Hidden', 1, 13348540900000000, 1);",
            )
            .status()
            .expect("run sqlite3");
        assert!(status.success());

        let status2 = std::process::Command::new("/usr/bin/sqlite3")
            .arg(&top_sites_db)
            .arg(
                "CREATE TABLE top_sites (url TEXT, title TEXT, url_rank INTEGER); \
                 INSERT INTO top_sites VALUES ('https://www.feishu.cn/', '飞书', 0); \
                 INSERT INTO top_sites VALUES ('https://linear.app/', 'Linear', 1);",
            )
            .status()
            .expect("run sqlite3 top_sites");
        assert!(status2.success());

        let history = read_history_from_profile(dir.path(), 50).expect("read history");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].title, "Keyline Repo");
        assert_eq!(history[0].visit_count, 12);

        let top_sites = read_top_sites_from_profile(dir.path(), 10).expect("read top sites");
        assert_eq!(top_sites.len(), 2);
        assert_eq!(top_sites[0].title, "飞书");
        assert_eq!(top_sites[1].title, "Linear");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn constructs_nshttpcookie_preserving_secure_httponly_and_samesite() {
        let payload = serde_json::json!({
            "domain": ".github.com",
            "name": "user_session",
            "value": "tok_12345",
            "path": "/",
            "expiresUnixSec": 1_900_000_000i64,
            "isSecure": true,
            "isHttpOnly": true,
            "sameSite": "lax"
        })
        .to_string();
        let c_payload = CString::new(payload).unwrap();
        let mut is_secure = 0;
        let mut is_httponly = 0;
        let mut has_lax = 0;
        let rc = unsafe {
            keyline_chrome_validate_cookie_for_test(
                c_payload.as_ptr(),
                &mut is_secure,
                &mut is_httponly,
                &mut has_lax,
            )
        };
        assert_eq!(rc, 0);
        assert_eq!(is_secure, 1);
        assert_eq!(is_httponly, 1);
        assert_eq!(has_lax, 1);
    }
}
