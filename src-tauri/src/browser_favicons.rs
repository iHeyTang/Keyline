use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::{
    sync::Arc,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[cfg(any(target_os = "macos", target_os = "windows", test))]
use std::collections::HashSet;
#[cfg(target_os = "macos")]
use serde_json::{json, Value};
#[cfg(any(target_os = "macos", target_os = "windows", test))]
use sha2::{Digest, Sha256};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri::Emitter;
use tauri::{AppHandle, Manager, Url};

#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_int, CStr, CString};

const INDEX_VERSION: u32 = 1;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const FAILED_ORIGIN_TTL_MS: i64 = 6 * 60 * 60 * 1000;
#[cfg(any(target_os = "macos", target_os = "windows", test))]
const MAX_ICON_BYTES: usize = 512 * 1024;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MAX_HTML_BYTES: usize = 128 * 1024;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MAX_CONCURRENT_FETCHES: usize = 4;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MAX_NETWORK_ORIGINS_PER_WAVE: usize = 120;

#[cfg(target_os = "macos")]
extern "C" {
    fn keyline_favicon_free_bytes(ptr: *mut u8);
    fn keyline_favicon_free_string(ptr: *mut c_char);
    fn keyline_favicon_normalize_png(
        raw_bytes: *const u8,
        raw_len: usize,
        out_png: *mut *mut u8,
        out_png_len: *mut usize,
    ) -> c_int;
    fn keyline_favicon_http_get(
        url_utf8: *const c_char,
        timeout_ms: c_int,
        max_bytes: usize,
        allow_truncate: c_int,
        use_wk_cookies: c_int,
        out_status: *mut c_int,
        out_content_type: *mut *mut c_char,
        out_final_url: *mut *mut c_char,
        out_body: *mut *mut u8,
        out_body_len: *mut usize,
    ) -> c_int;
    fn keyline_chrome_free_string(ptr: *mut c_char);
    fn keyline_chrome_read_favicons_json(
        db_path_utf8: *const c_char,
        targets_json_utf8: *const c_char,
        out_json: *mut *mut c_char,
        out_error: *mut *mut c_char,
    ) -> c_int;
}

fn default_index_version() -> u32 {
    INDEX_VERSION
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FaviconIndex {
    #[serde(default = "default_index_version")]
    version: u32,
    #[serde(default)]
    origins: HashMap<String, String>,
    #[serde(default)]
    pages: HashMap<String, String>,
    #[serde(default)]
    failed_origins: HashMap<String, i64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaviconBatchPayload {
    pub blobs: HashMap<String, String>,
    pub origins: HashMap<String, String>,
    pub pages: HashMap<String, String>,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl FaviconBatchPayload {
    fn is_empty(&self) -> bool {
        self.origins.is_empty() && self.pages.is_empty()
    }
}

struct FaviconStore {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    root_dir: PathBuf,
    blobs_dir: PathBuf,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    index_path: PathBuf,
    index: FaviconIndex,
    #[cfg(target_os = "macos")]
    chromium_checked_origins: HashSet<String>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    in_flight_origins: HashSet<String>,
}

static FAVICON_STORE: OnceLock<Mutex<FaviconStore>> = OnceLock::new();
#[cfg(target_os = "macos")]
static CHROMIUM_SCAN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn canonical_page_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    let port = parsed
        .port()
        .map(|p| format!(":{p}"))
        .unwrap_or_default();
    let raw_path = parsed.path();
    let path = if raw_path.is_empty() {
        "/"
    } else if raw_path.len() > 1 && raw_path.ends_with('/') {
        &raw_path[..raw_path.len() - 1]
    } else {
        raw_path
    };
    let query = parsed
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    Some(format!("{scheme}://{host}{port}{path}{query}"))
}

pub(crate) fn origin_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    let port = parsed
        .port()
        .map(|p| format!(":{p}"))
        .unwrap_or_default();
    Some(format!("{scheme}://{host}{port}"))
}

fn is_ip_or_localhost(host: &str) -> bool {
    if host == "localhost" || host.starts_with('[') {
        return true;
    }
    host.chars().all(|c| c.is_ascii_digit() || c == '.')
}

pub(crate) fn origin_variants(origin: &str) -> Vec<String> {
    let mut variants = Vec::with_capacity(4);
    variants.push(origin.to_owned());

    let Ok(parsed) = Url::parse(origin) else {
        return variants;
    };
    let scheme = parsed.scheme();
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return variants;
    };
    let port = parsed.port();
    let port_suffix = port.map(|p| format!(":{p}")).unwrap_or_default();

    let alt_host = if is_ip_or_localhost(&host) || !host.contains('.') {
        None
    } else if let Some(stripped) = host.strip_prefix("www.") {
        if stripped.contains('.') {
            Some(stripped.to_owned())
        } else {
            None
        }
    } else {
        Some(format!("www.{host}"))
    };

    if let Some(ref alt) = alt_host {
        variants.push(format!("{scheme}://{alt}{port_suffix}"));
    }

    if port.is_none() {
        let alt_scheme = if scheme == "https" { "http" } else { "https" };
        variants.push(format!("{alt_scheme}://{host}"));
        if let Some(ref alt) = alt_host {
            variants.push(format!("{alt_scheme}://{alt}"));
        }
    }

    variants
}

impl FaviconStore {
    fn open(root_dir: PathBuf) -> Self {
        let blobs_dir = root_dir.join("blobs");
        let index_path = root_dir.join("index.json");
        let _ = fs::create_dir_all(&blobs_dir);

        let index = fs::read_to_string(&index_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<FaviconIndex>(&raw).ok())
            .unwrap_or_else(|| FaviconIndex {
                version: INDEX_VERSION,
                ..FaviconIndex::default()
            });

        Self {
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            root_dir,
            blobs_dir,
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            index_path,
            index,
            #[cfg(target_os = "macos")]
            chromium_checked_origins: HashSet::new(),
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            in_flight_origins: HashSet::new(),
        }
    }

    fn blob_path(&self, hash: &str) -> PathBuf {
        self.blobs_dir.join(format!("{hash}.png"))
    }

    fn has_valid_blob(&self, hash: &str) -> bool {
        if hash.len() < 8 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return false;
        }
        self.blob_path(hash).is_file()
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn persist_index(&self) {
        let _ = fs::create_dir_all(&self.root_dir);
        if let Ok(serialized) = serde_json::to_string(&self.index) {
            let tmp = self.root_dir.join("index.json.tmp");
            if fs::write(&tmp, serialized).is_ok() {
                let _ = fs::rename(&tmp, &self.index_path);
            }
        }
    }

    fn resolve_hash_for_url(&self, raw_url: &str) -> Option<(String, String, Option<String>)> {
        let canonical = canonical_page_url(raw_url)?;
        let origin = origin_key(raw_url)?;

        if let Some(hash) = self.index.pages.get(&canonical) {
            if self.has_valid_blob(hash) {
                return Some((canonical, origin, Some(hash.clone())));
            }
        }

        for variant in origin_variants(&origin) {
            if let Some(hash) = self.index.origins.get(&variant) {
                if self.has_valid_blob(hash) {
                    return Some((canonical, origin, Some(hash.clone())));
                }
            }
        }

        Some((canonical, origin, None))
    }

    #[cfg(target_os = "macos")]
    fn resolve_blob_path_for_url(&self, raw_url: &str) -> Option<PathBuf> {
        let (_, _, hash) = self.resolve_hash_for_url(raw_url)?;
        hash.map(|h| self.blob_path(&h))
    }

    #[cfg(any(target_os = "macos", target_os = "windows", test))]
    fn store_normalized_png(
        &mut self,
        origin: &str,
        canonical_page: Option<&str>,
        exact_page: bool,
        png_bytes: &[u8],
    ) -> Option<(String, bool)> {
        if png_bytes.is_empty() {
            return None;
        }
        let digest = Sha256::digest(png_bytes);
        let hash = hex_prefix_24(&digest);
        let dest = self.blob_path(&hash);
        if !dest.is_file() {
            let _ = fs::create_dir_all(&self.blobs_dir);
            let tmp = self.blobs_dir.join(format!("{hash}.tmp"));
            if fs::write(&tmp, png_bytes).is_err() {
                return None;
            }
            if fs::rename(&tmp, &dest).is_err() {
                let _ = fs::remove_file(&tmp);
                return None;
            }
        }

        let mut changed = false;
        self.index.failed_origins.remove(origin);

        if exact_page {
            if let Some(page) = canonical_page {
                if !self.index.origins.contains_key(origin) {
                    self.index.origins.insert(origin.to_owned(), hash.clone());
                    changed = true;
                }
                let origin_hash = self.index.origins.get(origin).map(String::as_str);
                if origin_hash != Some(hash.as_str()) {
                    if self.index.pages.get(page).map(String::as_str) != Some(hash.as_str()) {
                        self.index.pages.insert(page.to_owned(), hash.clone());
                        changed = true;
                    }
                } else if self.index.pages.remove(page).is_some() {
                    changed = true;
                }
            }
        } else if self.index.origins.get(origin).map(String::as_str) != Some(hash.as_str()) {
            self.index.origins.insert(origin.to_owned(), hash.clone());
            changed = true;
        }

        Some((hash, changed))
    }

    fn build_payload_for_keys(
        &self,
        origins: &HashMap<String, String>,
        pages: &HashMap<String, String>,
    ) -> FaviconBatchPayload {
        let mut blobs = HashMap::new();
        for hash in origins.values().chain(pages.values()) {
            if blobs.contains_key(hash) {
                continue;
            }
            if let Ok(bytes) = fs::read(self.blob_path(hash)) {
                if !bytes.is_empty() {
                    blobs.insert(
                        hash.clone(),
                        format!("data:image/png;base64,{}", STANDARD.encode(bytes)),
                    );
                }
            }
        }
        let filtered_origins: HashMap<String, String> = origins
            .iter()
            .filter(|(_, h)| blobs.contains_key(*h))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let filtered_pages: HashMap<String, String> = pages
            .iter()
            .filter(|(_, h)| blobs.contains_key(*h))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();

        FaviconBatchPayload {
            blobs,
            origins: filtered_origins,
            pages: filtered_pages,
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn is_failed_recently(&self, origin: &str, now_ms: i64) -> bool {
        self.index
            .failed_origins
            .get(origin)
            .map(|ts| now_ms.saturating_sub(*ts) < FAILED_ORIGIN_TTL_MS)
            .unwrap_or(false)
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn mark_origin_failed(&mut self, origin: &str, now_ms: i64) {
        if !self.index.origins.contains_key(origin) {
            self.index.failed_origins.insert(origin.to_owned(), now_ms);
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn hex_prefix_24(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let take = bytes.len().min(12);
    let mut out = String::with_capacity(take * 2);
    for &b in &bytes[..take] {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn get_store(app: &AppHandle) -> Result<&'static Mutex<FaviconStore>, String> {
    if let Some(store) = FAVICON_STORE.get() {
        return Ok(store);
    }
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| {
            if crate::i18n::is_en() {
                format!("Unable to get app data directory: {e}")
            } else {
                format!("无法获取应用数据目录：{e}")
            }
        })?
        .join("browser-favicons");
    let _ = FAVICON_STORE.set(Mutex::new(FaviconStore::open(root)));
    FAVICON_STORE.get().ok_or_else(|| {
        crate::i18n::tr(
            "无法初始化浏览器图标缓存。",
            "Unable to initialize browser favicon cache.",
        )
        .to_owned()
    })
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn emit_favicons_updated(app: &AppHandle, payload: &FaviconBatchPayload) {
    if payload.is_empty() {
        return;
    }
    let _ = app.emit_to(
        crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
        "browser-favicons-updated",
        payload,
    );
}

#[cfg(any(target_os = "windows", test))]
fn normalize_favicon_to_png_rust(raw_bytes: &[u8]) -> Option<Vec<u8>> {
    if raw_bytes.is_empty() || raw_bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    let decoded = image::load_from_memory(raw_bytes).ok()?;
    let width = decoded.width();
    let height = decoded.height();
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    let rgba = if width == height && width <= 64 {
        decoded.to_rgba8()
    } else {
        const TARGET: u32 = 64;
        let scaled = decoded.resize(TARGET, TARGET, image::imageops::FilterType::Lanczos3);
        let scaled_rgba = scaled.to_rgba8();
        let mut canvas = image::RgbaImage::from_pixel(TARGET, TARGET, image::Rgba([0, 0, 0, 0]));
        let offset_x = i64::from((TARGET.saturating_sub(scaled_rgba.width())) / 2);
        let offset_y = i64::from((TARGET.saturating_sub(scaled_rgba.height())) / 2);
        image::imageops::overlay(&mut canvas, &scaled_rgba, offset_x, offset_y);
        canvas
    };
    let mut out = std::io::Cursor::new(Vec::new());
    rgba.write_to(&mut out, image::ImageFormat::Png).ok()?;
    let bytes = out.into_inner();
    if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    Some(bytes)
}

#[cfg(target_os = "windows")]
pub(crate) fn normalize_favicon_to_png(raw_bytes: &[u8]) -> Option<Vec<u8>> {
    normalize_favicon_to_png_rust(raw_bytes)
}

#[cfg(target_os = "macos")]
pub(crate) fn normalize_favicon_to_png(raw_bytes: &[u8]) -> Option<Vec<u8>> {
    if raw_bytes.is_empty() || raw_bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    let mut out_ptr: *mut u8 = std::ptr::null_mut();
    let mut out_len: usize = 0;
    let rc = unsafe {
        keyline_favicon_normalize_png(
            raw_bytes.as_ptr(),
            raw_bytes.len(),
            &mut out_ptr,
            &mut out_len,
        )
    };
    if rc != 0 || out_ptr.is_null() || out_len == 0 {
        if !out_ptr.is_null() {
            unsafe { keyline_favicon_free_bytes(out_ptr) };
        }
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(out_ptr, out_len) }.to_vec();
    unsafe { keyline_favicon_free_bytes(out_ptr) };
    Some(bytes)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct HttpResponse {
    status: i32,
    content_type: String,
    final_url: String,
    body: Vec<u8>,
}

#[cfg(target_os = "windows")]
fn to_wide_null(input: &str) -> Vec<u16> {
    input.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
struct WinHttpHandle(*mut core::ffi::c_void);

#[cfg(target_os = "windows")]
impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Networking::WinHttp::WinHttpCloseHandle(self.0);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn winhttp_query_wide_header(handle: *mut core::ffi::c_void, info_level: u32) -> String {
    use windows_sys::Win32::Networking::WinHttp::WinHttpQueryHeaders;
    let mut byte_len: u32 = 0;
    unsafe {
        let _ = WinHttpQueryHeaders(
            handle,
            info_level,
            std::ptr::null(),
            std::ptr::null_mut(),
            &mut byte_len,
            std::ptr::null_mut(),
        );
    }
    if byte_len < 2 || byte_len > 16 * 1024 {
        return String::new();
    }
    let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
    let ok = unsafe {
        WinHttpQueryHeaders(
            handle,
            info_level,
            std::ptr::null(),
            buf.as_mut_ptr().cast(),
            &mut byte_len,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return String::new();
    }
    let units = (byte_len as usize / 2).min(buf.len());
    let slice = &buf[..units];
    let trimmed = slice
        .iter()
        .position(|&c| c == 0)
        .map_or(slice, |idx| &slice[..idx]);
    String::from_utf16_lossy(trimmed)
}

#[cfg(target_os = "windows")]
fn winhttp_query_final_url(handle: *mut core::ffi::c_void, fallback: &str) -> String {
    use windows_sys::Win32::Networking::WinHttp::{WinHttpQueryOption, WINHTTP_OPTION_URL};
    let mut byte_len: u32 = 0;
    unsafe {
        let _ = WinHttpQueryOption(handle, WINHTTP_OPTION_URL, std::ptr::null_mut(), &mut byte_len);
    }
    if byte_len < 2 || byte_len > 16 * 1024 {
        return fallback.to_owned();
    }
    let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
    let ok = unsafe {
        WinHttpQueryOption(
            handle,
            WINHTTP_OPTION_URL,
            buf.as_mut_ptr().cast(),
            &mut byte_len,
        )
    };
    if ok == 0 {
        return fallback.to_owned();
    }
    let units = (byte_len as usize / 2).min(buf.len());
    let slice = &buf[..units];
    let trimmed = slice
        .iter()
        .position(|&c| c == 0)
        .map_or(slice, |idx| &slice[..idx]);
    let resolved = String::from_utf16_lossy(trimmed);
    if resolved.trim().is_empty() {
        fallback.to_owned()
    } else {
        resolved
    }
}

#[cfg(target_os = "windows")]
fn http_get(
    url: &str,
    timeout_ms: i32,
    max_bytes: usize,
    allow_truncate: bool,
    use_wk_cookies: bool,
) -> Option<HttpResponse> {
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders, WinHttpReadData,
        WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption, WinHttpSetTimeouts,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
        WINHTTP_DECOMPRESSION_FLAG_DEFLATE, WINHTTP_DECOMPRESSION_FLAG_GZIP, WINHTTP_FLAG_SECURE,
        WINHTTP_OPTION_DECOMPRESSION, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_QUERY_STATUS_CODE,
    };

    let _ = use_wk_cookies;
    let parsed = Url::parse(url.trim()).ok()?;
    let is_https = match parsed.scheme() {
        "https" => true,
        "http" => false,
        _ => return None,
    };
    let host = parsed.host_str()?;
    let port = parsed.port_or_known_default()?;
    let mut path_and_query = parsed.path().to_owned();
    if path_and_query.is_empty() {
        path_and_query.push('/');
    }
    if let Some(q) = parsed.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }

    let agent_w = to_wide_null("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Keyline/1.0");
    let host_w = to_wide_null(host);
    let verb_w = to_wide_null("GET");
    let path_w = to_wide_null(&path_and_query);

    let session_raw = unsafe {
        let h = WinHttpOpen(
            agent_w.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        );
        if h.is_null() {
            WinHttpOpen(
                agent_w.as_ptr(),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                std::ptr::null(),
                std::ptr::null(),
                0,
            )
        } else {
            h
        }
    };
    if session_raw.is_null() {
        return None;
    }
    let session = WinHttpHandle(session_raw);

    let clamped_timeout = timeout_ms.clamp(500, 15_000);
    unsafe {
        let _ = WinHttpSetTimeouts(
            session.0,
            clamped_timeout,
            clamped_timeout,
            clamped_timeout,
            clamped_timeout,
        );
    }

    let connect_raw = unsafe { WinHttpConnect(session.0, host_w.as_ptr(), port, 0) };
    if connect_raw.is_null() {
        return None;
    }
    let connect = WinHttpHandle(connect_raw);

    let flags = if is_https { WINHTTP_FLAG_SECURE } else { 0 };
    let request_raw = unsafe {
        WinHttpOpenRequest(
            connect.0,
            verb_w.as_ptr(),
            path_w.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            flags,
        )
    };
    if request_raw.is_null() {
        return None;
    }
    let request = WinHttpHandle(request_raw);

    let decompression = WINHTTP_DECOMPRESSION_FLAG_GZIP | WINHTTP_DECOMPRESSION_FLAG_DEFLATE;
    unsafe {
        let _ = WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_DECOMPRESSION,
            std::ptr::addr_of!(decompression).cast(),
            std::mem::size_of_val(&decompression) as u32,
        );
    }

    let sent = unsafe {
        WinHttpSendRequest(
            request.0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            0,
            0,
            0,
        )
    };
    if sent == 0 {
        return None;
    }
    if unsafe { WinHttpReceiveResponse(request.0, std::ptr::null_mut()) } == 0 {
        return None;
    }

    let mut status_code: u32 = 0;
    let mut status_size = std::mem::size_of::<u32>() as u32;
    let has_status = unsafe {
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            std::ptr::null(),
            std::ptr::addr_of_mut!(status_code).cast(),
            &mut status_size,
            std::ptr::null_mut(),
        )
    };
    if has_status == 0 {
        return None;
    }

    let content_type = winhttp_query_wide_header(request.0, WINHTTP_QUERY_CONTENT_TYPE);
    let final_url = winhttp_query_final_url(request.0, url);

    let mut body = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let mut read = 0u32;
        let ok = unsafe {
            WinHttpReadData(
                request.0,
                chunk.as_mut_ptr().cast(),
                chunk.len() as u32,
                &mut read,
            )
        };
        if ok == 0 {
            return None;
        }
        if read == 0 {
            break;
        }
        let read_usize = read as usize;
        if body.len().saturating_add(read_usize) > max_bytes {
            if allow_truncate {
                let remaining = max_bytes.saturating_sub(body.len());
                body.extend_from_slice(&chunk[..remaining]);
                break;
            }
            return None;
        }
        body.extend_from_slice(&chunk[..read_usize]);
        if body.len() >= max_bytes && allow_truncate {
            break;
        }
    }

    Some(HttpResponse {
        status: status_code as i32,
        content_type,
        final_url,
        body,
    })
}

#[cfg(target_os = "macos")]
fn http_get(
    url: &str,
    timeout_ms: i32,
    max_bytes: usize,
    allow_truncate: bool,
    use_wk_cookies: bool,
) -> Option<HttpResponse> {
    let c_url = CString::new(url).ok()?;
    let mut status: c_int = 0;
    let mut ct_ptr: *mut c_char = std::ptr::null_mut();
    let mut final_url_ptr: *mut c_char = std::ptr::null_mut();
    let mut body_ptr: *mut u8 = std::ptr::null_mut();
    let mut body_len: usize = 0;

    let rc = unsafe {
        keyline_favicon_http_get(
            c_url.as_ptr(),
            timeout_ms as c_int,
            max_bytes,
            if allow_truncate { 1 } else { 0 },
            if use_wk_cookies { 1 } else { 0 },
            &mut status,
            &mut ct_ptr,
            &mut final_url_ptr,
            &mut body_ptr,
            &mut body_len,
        )
    };

    let content_type = if !ct_ptr.is_null() {
        let s = unsafe { CStr::from_ptr(ct_ptr) }
            .to_string_lossy()
            .into_owned();
        unsafe { keyline_favicon_free_string(ct_ptr) };
        s
    } else {
        String::new()
    };

    let final_url = if !final_url_ptr.is_null() {
        let s = unsafe { CStr::from_ptr(final_url_ptr) }
            .to_string_lossy()
            .into_owned();
        unsafe { keyline_favicon_free_string(final_url_ptr) };
        s
    } else {
        url.to_owned()
    };

    let body = if !body_ptr.is_null() && body_len > 0 {
        let v = unsafe { std::slice::from_raw_parts(body_ptr, body_len) }.to_vec();
        unsafe { keyline_favicon_free_bytes(body_ptr) };
        v
    } else {
        if !body_ptr.is_null() {
            unsafe { keyline_favicon_free_bytes(body_ptr) };
        }
        Vec::new()
    };

    if rc != 0 {
        return None;
    }

    Some(HttpResponse {
        status: status as i32,
        content_type,
        final_url,
        body,
    })
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn percent_decode_bytes(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
pub(crate) fn decode_image_data_uri(uri: &str) -> Option<Vec<u8>> {
    let trimmed = uri.trim();
    let rest = trimmed
        .strip_prefix("data:")
        .or_else(|| trimmed.strip_prefix("DATA:"))?;
    let (meta, payload) = rest.split_once(',')?;
    let meta_lower = meta.to_ascii_lowercase();
    if !meta_lower.starts_with("image/") {
        return None;
    }
    let bytes = if meta_lower.contains(";base64") {
        let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        STANDARD.decode(cleaned).ok()?
    } else {
        percent_decode_bytes(payload)
    };
    if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    Some(bytes)
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg(any(target_os = "macos", target_os = "windows", test))]
pub(crate) struct HtmlIconCandidate {
    pub url: String,
    pub is_touch: bool,
    pub is_svg: bool,
    pub size_score: u32,
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn unescape_html_attr(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn parse_html_tag_attrs(tag_body: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    let bytes = tag_body.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = tag_body[name_start..i].to_ascii_lowercase();
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len || bytes[i] != b'=' {
            attrs.insert(name, String::new());
            continue;
        }
        i += 1;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            attrs.insert(name, String::new());
            break;
        }
        let val = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let val_start = i;
            while i < len && bytes[i] != quote {
                i += 1;
            }
            let slice = &tag_body[val_start..i];
            if i < len && bytes[i] == quote {
                i += 1;
            }
            unescape_html_attr(slice)
        } else {
            let val_start = i;
            while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            unescape_html_attr(&tag_body[val_start..i])
        };
        attrs.insert(name, val);
    }

    attrs
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn parse_sizes_score(raw: &str) -> u32 {
    let mut best = 0u32;
    for token in raw.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if let Some((w_str, h_str)) = lower.split_once('x') {
            if let (Ok(w), Ok(h)) = (w_str.parse::<u32>(), h_str.parse::<u32>()) {
                let dim = w.max(h);
                if dim > best {
                    best = dim;
                }
            }
        }
    }
    best
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn size_bucket_rank(dim: u32) -> u8 {
    if (32..=64).contains(&dim) {
        4
    } else if (65..=128).contains(&dim) {
        3
    } else if (16..=31).contains(&dim) {
        2
    } else if dim > 128 {
        1
    } else {
        0
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
pub(crate) fn extract_html_icon_candidates(html: &str, page_url: &str) -> Vec<HtmlIconCandidate> {
    let head_slice = match html
        .to_ascii_lowercase()
        .find("</head>")
    {
        Some(idx) => &html[..idx],
        None => html,
    };

    let mut base_url = Url::parse(page_url).ok();
    let mut candidates: Vec<HtmlIconCandidate> = Vec::new();

    let bytes = head_slice.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        // Skip HTML comments
        if i + 4 <= len && &bytes[i..i + 4] == b"<!--" {
            if let Some(end_rel) = head_slice[i + 4..].find("-->") {
                i = i + 4 + end_rel + 3;
                continue;
            }
            break;
        }

        // Find end of tag (respecting quotes)
        let tag_start = i + 1;
        let mut j = tag_start;
        let mut quote: u8 = 0;
        while j < len {
            let b = bytes[j];
            if quote != 0 {
                if b == quote {
                    quote = 0;
                }
            } else if b == b'"' || b == b'\'' {
                quote = b;
            } else if b == b'>' {
                break;
            }
            j += 1;
        }
        if j >= len {
            break;
        }

        let tag_inner = head_slice[tag_start..j].trim();
        i = j + 1;

        let mut split_idx = 0;
        for (idx, ch) in tag_inner.char_indices() {
            if ch.is_ascii_whitespace() || ch == '/' {
                break;
            }
            split_idx = idx + ch.len_utf8();
        }
        let tag_name = &tag_inner[..split_idx];
        let attr_str = &tag_inner[split_idx..];

        if tag_name.eq_ignore_ascii_case("base") {
            let attrs = parse_html_tag_attrs(attr_str);
            if let Some(href) = attrs.get("href").map(|s| s.trim()).filter(|s| !s.is_empty()) {
                if let Some(ref current_base) = base_url {
                    if let Ok(resolved) = current_base.join(href) {
                        if matches!(resolved.scheme(), "http" | "https") {
                            base_url = Some(resolved);
                        }
                    }
                } else if let Ok(parsed) = Url::parse(href) {
                    if matches!(parsed.scheme(), "http" | "https") {
                        base_url = Some(parsed);
                    }
                }
            }
            continue;
        }

        if !tag_name.eq_ignore_ascii_case("link") {
            continue;
        }

        let attrs = parse_html_tag_attrs(attr_str);
        let Some(rel_raw) = attrs.get("rel") else {
            continue;
        };
        let Some(href_raw) = attrs.get("href").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
            continue;
        };

        let rel_tokens: Vec<String> = rel_raw
            .split_whitespace()
            .map(|t| t.to_ascii_lowercase())
            .collect();
        if rel_tokens.iter().any(|t| t == "mask-icon") {
            continue;
        }
        let is_standard_icon = rel_tokens.iter().any(|t| t == "icon");
        let is_touch_icon = rel_tokens
            .iter()
            .any(|t| t == "apple-touch-icon" || t == "apple-touch-icon-precomposed");
        if !is_standard_icon && !is_touch_icon {
            continue;
        }

        let resolved_url = if href_raw.to_ascii_lowercase().starts_with("data:image/") {
            href_raw.to_owned()
        } else if let Some(ref base) = base_url {
            match base.join(href_raw) {
                Ok(u) if matches!(u.scheme(), "http" | "https") => u.to_string(),
                _ => continue,
            }
        } else {
            match Url::parse(href_raw) {
                Ok(u) if matches!(u.scheme(), "http" | "https") => u.to_string(),
                _ => continue,
            }
        };

        let type_lower = attrs
            .get("type")
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let url_lower = resolved_url.to_ascii_lowercase();
        let is_svg = type_lower.contains("svg")
            || url_lower.starts_with("data:image/svg+xml")
            || url_lower.split(['?', '#']).next().unwrap_or("").ends_with(".svg");
        let size_score = attrs
            .get("sizes")
            .map(|s| parse_sizes_score(s))
            .unwrap_or(0);

        candidates.push(HtmlIconCandidate {
            url: resolved_url,
            is_touch: !is_standard_icon && is_touch_icon,
            is_svg,
            size_score,
        });
    }

    candidates.sort_by(|a, b| {
        a.is_touch
            .cmp(&b.is_touch)
            .then_with(|| a.is_svg.cmp(&b.is_svg))
            .then_with(|| size_bucket_rank(b.size_score).cmp(&size_bucket_rank(a.size_score)))
            .then_with(|| b.size_score.cmp(&a.size_score))
    });

    let mut seen = HashSet::new();
    candidates.retain(|c| seen.insert(c.url.clone()));
    candidates.truncate(6);
    candidates
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn fetch_and_normalize_icon_url(url: &str, allow_cookie_retry: bool) -> Option<Vec<u8>> {
    if url.to_ascii_lowercase().starts_with("data:") {
        let raw = decode_image_data_uri(url)?;
        return normalize_favicon_to_png(&raw);
    }

    let try_once = |with_cookies: bool| -> (Option<Vec<u8>>, bool) {
        let Some(resp) = http_get(url, 4000, MAX_ICON_BYTES, false, with_cookies) else {
            return (None, false);
        };
        let ct_lower = resp.content_type.to_ascii_lowercase();
        let looks_like_auth_or_html = resp.status == 401
            || resp.status == 403
            || ct_lower.contains("text/html")
            || ct_lower.contains("application/xhtml");
        if resp.status >= 200 && resp.status < 300 && !resp.body.is_empty() && !looks_like_auth_or_html {
            if let Some(png) = normalize_favicon_to_png(&resp.body) {
                return (Some(png), false);
            }
        }
        (None, looks_like_auth_or_html)
    };

    let (first, should_retry_cookies) = try_once(false);
    if first.is_some() {
        return first;
    }
    #[cfg(target_os = "macos")]
    if allow_cookie_retry && should_retry_cookies {
        let (second, _) = try_once(true);
        return second;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (allow_cookie_retry, should_retry_cookies);
    None
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn fetch_favicon_for_origin(origin: &str, sample_url: &str) -> Option<Vec<u8>> {
    // 1. Fast path: try <origin>/favicon.ico first.
    let default_ico = format!("{origin}/favicon.ico");
    if let Some(png) = fetch_and_normalize_icon_url(&default_ico, false) {
        return Some(png);
    }

    // 2. Discover <link rel="icon"> from HTML <head> (try sample_url first, fallback to origin root).
    let mut html_urls = Vec::with_capacity(2);
    if !sample_url.is_empty() {
        html_urls.push(sample_url.to_owned());
    }
    let root_url = format!("{origin}/");
    if html_urls.first().map(String::as_str) != Some(root_url.as_str()) {
        html_urls.push(root_url);
    }

    let mut tried_icon_urls: HashSet<String> = HashSet::new();
    tried_icon_urls.insert(default_ico.clone());

    for page_url in html_urls {
        #[allow(unused_mut)]
        let mut resp = http_get(&page_url, 4500, MAX_HTML_BYTES, true, false);
        #[cfg(target_os = "macos")]
        {
            let need_cookie_retry = match &resp {
                Some(r) => {
                    r.status == 401
                        || r.status == 403
                        || origin_key(&r.final_url).as_deref() != Some(origin)
                }
                None => false,
            };
            if need_cookie_retry {
                if let Some(authed) = http_get(&page_url, 4500, MAX_HTML_BYTES, true, true) {
                    if authed.status >= 200 && authed.status < 400 && !authed.body.is_empty() {
                        resp = Some(authed);
                    }
                }
            }
        }

        let Some(resp) = resp else {
            continue;
        };
        if resp.status < 200 || resp.status >= 400 || resp.body.is_empty() {
            continue;
        }

        let effective_url = if resp.final_url.is_empty() {
            page_url.as_str()
        } else {
            resp.final_url.as_str()
        };

        let html = String::from_utf8_lossy(&resp.body);
        let candidates = extract_html_icon_candidates(&html, effective_url);
        for cand in candidates.into_iter().take(4) {
            if !tried_icon_urls.insert(cand.url.clone()) {
                continue;
            }
            if let Some(png) = fetch_and_normalize_icon_url(&cand.url, true) {
                return Some(png);
            }
        }

        // If the page redirected to a different origin (e.g. bare -> www or http -> https), try its /favicon.ico.
        if let Some(final_origin) = origin_key(effective_url) {
            if final_origin != origin {
                let final_ico = format!("{final_origin}/favicon.ico");
                if tried_icon_urls.insert(final_ico.clone()) {
                    if let Some(png) = fetch_and_normalize_icon_url(&final_ico, true) {
                        return Some(png);
                    }
                }
            }
        }
    }

    // 3. Final fallback on macOS: retry <origin>/favicon.ico with WKWebView cookies (for intranet SSO apps).
    #[cfg(target_os = "macos")]
    {
        fetch_and_normalize_icon_url(&default_ico, true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[cfg(target_os = "macos")]
fn read_chromium_favicons_from_db(
    favicons_db_path: &Path,
    targets: &[Value],
) -> Result<Value, String> {
    if !favicons_db_path.is_file() || targets.is_empty() {
        return Ok(json!({ "icons": {}, "matches": [] }));
    }
    let tmp = tempfile::tempdir().map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to create temporary favicon directory: {e}")
        } else {
            format!("创建图标临时目录失败：{e}")
        }
    })?;
    let copy = crate::browser_import::copy_sqlite_with_wal_pub(
        favicons_db_path,
        tmp.path(),
        "Favicons",
    )?;
    let c_path = CString::new(copy.to_string_lossy().as_bytes()).map_err(|_| {
        crate::i18n::tr("Favicons 路径包含无效字符。", "Favicons path contains invalid characters.")
            .to_owned()
    })?;
    let targets_str = serde_json::to_string(targets).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to serialize favicon query targets: {e}")
        } else {
            format!("序列化图标查询目标失败：{e}")
        }
    })?;
    let c_targets = CString::new(targets_str).map_err(|_| {
        crate::i18n::tr(
            "图标查询目标包含非法字符。",
            "Favicon query targets contain invalid characters.",
        )
        .to_owned()
    })?;

    let mut out_json: *mut c_char = std::ptr::null_mut();
    let mut out_err: *mut c_char = std::ptr::null_mut();
    let rc = unsafe {
        keyline_chrome_read_favicons_json(
            c_path.as_ptr(),
            c_targets.as_ptr(),
            &mut out_json,
            &mut out_err,
        )
    };

    let err_str = if !out_err.is_null() {
        let s = unsafe { CStr::from_ptr(out_err) }
            .to_string_lossy()
            .into_owned();
        unsafe { keyline_chrome_free_string(out_err) };
        Some(s)
    } else {
        None
    };

    let json_str = if !out_json.is_null() {
        let s = unsafe { CStr::from_ptr(out_json) }
            .to_string_lossy()
            .into_owned();
        unsafe { keyline_chrome_free_string(out_json) };
        Some(s)
    } else {
        None
    };

    if rc != 0 {
        return Err(err_str.unwrap_or_else(|| {
            crate::i18n::tr(
                "读取 Chrome Favicons 数据库失败。",
                "Failed to read Chrome Favicons database.",
            )
            .into()
        }));
    }
    let raw = json_str.ok_or_else(|| {
        crate::i18n::tr(
            "Chrome Favicons 查询返回空结果。",
            "Chrome Favicons query returned an empty result.",
        )
        .to_owned()
    })?;
    serde_json::from_str(&raw).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to parse Chrome Favicons result: {e}")
        } else {
            format!("解析 Chrome Favicons 结果失败：{e}")
        }
    })
}

#[cfg(target_os = "macos")]
fn build_chromium_query_targets(urls: &[String]) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for raw in urls {
        let Some(canonical) = canonical_page_url(raw) else {
            continue;
        };
        let Some(origin) = origin_key(raw) else {
            continue;
        };
        if !seen.insert(canonical.clone()) {
            continue;
        }
        targets.push(json!({
            "url": raw.trim(),
            "canonicalUrl": canonical,
            "origin": origin,
            "originVariants": origin_variants(&origin),
        }));
    }
    targets
}

#[cfg(target_os = "macos")]
fn ingest_chromium_query_result(
    store_mutex: &Mutex<FaviconStore>,
    result: &Value,
) -> (FaviconBatchPayload, HashSet<String>) {
    let icons_obj = result.get("icons").and_then(Value::as_object);
    let matches_arr = result.get("matches").and_then(Value::as_array);
    let (Some(icons_obj), Some(matches_arr)) = (icons_obj, matches_arr) else {
        return (FaviconBatchPayload::default(), HashSet::new());
    };

    // Decode & normalize each deduplicated icon_id once outside the store lock.
    let mut normalized_by_icon_id: HashMap<String, Vec<u8>> = HashMap::new();
    for (icon_id, b64_val) in icons_obj {
        let Some(b64) = b64_val.as_str() else {
            continue;
        };
        let Ok(raw_bytes) = STANDARD.decode(b64) else {
            continue;
        };
        if let Some(png_bytes) = normalize_favicon_to_png(&raw_bytes) {
            normalized_by_icon_id.insert(icon_id.clone(), png_bytes);
        }
    }

    if normalized_by_icon_id.is_empty() {
        return (FaviconBatchPayload::default(), HashSet::new());
    }

    let mut matched_canonicals = HashSet::new();
    let mut added_origins: HashMap<String, String> = HashMap::new();
    let mut added_pages: HashMap<String, String> = HashMap::new();

    let Ok(mut store) = store_mutex.lock() else {
        return (FaviconBatchPayload::default(), HashSet::new());
    };

    let mut dirty = false;
    for entry in matches_arr {
        let Some(canonical) = entry.get("canonicalUrl").and_then(Value::as_str) else {
            continue;
        };
        let Some(origin) = entry.get("origin").and_then(Value::as_str) else {
            continue;
        };
        let Some(icon_id) = entry.get("iconId").and_then(Value::as_str) else {
            continue;
        };
        let exact = entry
            .get("exact")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let Some(png_bytes) = normalized_by_icon_id.get(icon_id) else {
            continue;
        };

        if let Some((hash, changed)) =
            store.store_normalized_png(origin, Some(canonical), exact, png_bytes)
        {
            if changed {
                dirty = true;
            }
            matched_canonicals.insert(canonical.to_owned());
            if let Some(origin_hash) = store.index.origins.get(origin) {
                added_origins.insert(origin.to_owned(), origin_hash.clone());
            }
            if exact && store.index.pages.contains_key(canonical) {
                added_pages.insert(canonical.to_owned(), hash);
            }
        }
    }

    if dirty {
        store.persist_index();
    }

    let payload = store.build_payload_for_keys(&added_origins, &added_pages);
    (payload, matched_canonicals)
}

/// Ingests favicons from a specific Chrome/Chromium profile directory (called during Chrome import).
#[cfg(target_os = "macos")]
pub(crate) fn ingest_chromium_profile_favicons(
    app: &AppHandle,
    profile_path: &Path,
    urls: &[String],
) -> usize {
    if urls.is_empty() {
        return 0;
    }
    let favicons_db = profile_path.join("Favicons");
    if !favicons_db.is_file() {
        return 0;
    }
    let Ok(store_mutex) = get_store(app) else {
        return 0;
    };
    let targets = build_chromium_query_targets(urls);
    if targets.is_empty() {
        return 0;
    }
    let Ok(result) = read_chromium_favicons_from_db(&favicons_db, &targets) else {
        return 0;
    };
    let (payload, matched) = ingest_chromium_query_result(store_mutex, &result);
    emit_favicons_updated(app, &payload);
    matched.len()
}

#[cfg(target_os = "macos")]
fn hydrate_missing_from_local_chromium_sync(
    app: &AppHandle,
    urls: &[String],
    force_refresh: bool,
) {
    if urls.is_empty() {
        return;
    }
    let scan_lock = CHROMIUM_SCAN_LOCK.get_or_init(|| Mutex::new(()));
    let _scan_guard = match scan_lock.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    let Ok(store_mutex) = get_store(app) else {
        return;
    };

    let chromium_urls: Vec<String> = {
        let Ok(mut store) = store_mutex.lock() else {
            return;
        };
        let mut to_check = Vec::new();
        let mut seen_origins = HashSet::new();
        let mut newly_checked = Vec::new();
        for raw in urls {
            let Some((_, origin, cached)) = store.resolve_hash_for_url(raw) else {
                continue;
            };
            if cached.is_some() && !force_refresh {
                continue;
            }
            if force_refresh || !store.chromium_checked_origins.contains(&origin) {
                to_check.push(raw.clone());
                if seen_origins.insert(origin.clone()) {
                    newly_checked.push(origin);
                }
            }
        }
        for origin in newly_checked {
            store.chromium_checked_origins.insert(origin);
        }
        to_check
    };

    if chromium_urls.is_empty() {
        return;
    }

    let profile_paths = crate::browser_import::list_chromium_profile_paths();
    let mut remaining_urls = chromium_urls;
    for profile_path in profile_paths {
        if remaining_urls.is_empty() {
            break;
        }
        let favicons_db = profile_path.join("Favicons");
        if !favicons_db.is_file() {
            continue;
        }
        let targets = build_chromium_query_targets(&remaining_urls);
        if targets.is_empty() {
            break;
        }
        if let Ok(result) = read_chromium_favicons_from_db(&favicons_db, &targets) {
            let (payload, matched_canonicals) = ingest_chromium_query_result(store_mutex, &result);
            if !payload.is_empty() {
                emit_favicons_updated(app, &payload);
            }
            if !matched_canonicals.is_empty() {
                remaining_urls.retain(|u| {
                    canonical_page_url(u)
                        .map(|c| !matched_canonicals.contains(&c))
                        .unwrap_or(false)
                });
            }
        }
    }
}

/// Hydrates missing URLs in background: on macOS checks local Chromium Favicons DBs first,
/// then fetches via native HTTP(S) (URLSession on macOS, WinHTTP on Windows).
fn spawn_background_hydration(app: AppHandle, urls: Vec<String>, force_refresh: bool) {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, urls, force_refresh);
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if urls.is_empty() {
            return;
        }
        let _ = thread::Builder::new()
            .name("keyline-favicon-hydrate".into())
            .spawn(move || {
                let Ok(store_mutex) = get_store(&app) else {
                    return;
                };

                // Step 1 (macOS): Hydrate missing URLs from local Chromium Favicons DBs first (offline, instant).
                #[cfg(target_os = "macos")]
                hydrate_missing_from_local_chromium_sync(&app, &urls, force_refresh);

                // Step 2: For any origins STILL missing, claim them for bounded-concurrency HTTP(S) fetch.
                let now_ms = now_unix_ms();
                let network_targets: Vec<(String, String)> = {
                    let Ok(mut store) = store_mutex.lock() else {
                        return;
                    };
                    let mut out = Vec::new();
                    let mut seen = HashSet::new();
                    for raw in &urls {
                        if out.len() >= MAX_NETWORK_ORIGINS_PER_WAVE {
                            break;
                        }
                        let Some((_, origin, cached)) = store.resolve_hash_for_url(raw) else {
                            continue;
                        };
                        if cached.is_some() && !force_refresh {
                            continue;
                        }
                        if !seen.insert(origin.clone()) {
                            continue;
                        }
                        if !force_refresh && store.is_failed_recently(&origin, now_ms) {
                            continue;
                        }
                        if !store.in_flight_origins.insert(origin.clone()) {
                            continue;
                        }
                        out.push((origin, raw.clone()));
                    }
                    out
                };

                if network_targets.is_empty() {
                    return;
                }

                let worker_count = MAX_CONCURRENT_FETCHES.min(network_targets.len()).max(1);
                let queue = Arc::new(Mutex::new(network_targets));
                let pending_emit = Arc::new(Mutex::new((
                    HashMap::<String, String>::new(),
                    Instant::now(),
                )));

                let mut handles = Vec::with_capacity(worker_count);
                for _ in 0..worker_count {
                    let app_clone = app.clone();
                    let queue_clone = Arc::clone(&queue);
                    let emit_buf = Arc::clone(&pending_emit);

                    let handle = thread::spawn(move || loop {
                        let next_item = {
                            let Ok(mut q) = queue_clone.lock() else {
                                break;
                            };
                            q.pop()
                        };
                        let Some((origin, sample_url)) = next_item else {
                            break;
                        };

                        let fetched = fetch_favicon_for_origin(&origin, &sample_url);
                        let mut stored_hash: Option<String> = None;

                        if let Ok(mut store) = store_mutex.lock() {
                            store.in_flight_origins.remove(&origin);
                            if let Some(ref png_bytes) = fetched {
                                if let Some((hash, changed)) =
                                    store.store_normalized_png(&origin, None, false, png_bytes)
                                {
                                    stored_hash = Some(hash);
                                    if changed {
                                        store.persist_index();
                                    }
                                }
                            } else {
                                store.mark_origin_failed(&origin, now_unix_ms());
                                store.persist_index();
                            }
                        }

                        if let Some(hash) = stored_hash {
                            let flush_map = {
                                let Ok(mut buf) = emit_buf.lock() else {
                                    continue;
                                };
                                buf.0.insert(origin, hash);
                                if buf.0.len() >= 4
                                    || buf.1.elapsed() >= Duration::from_millis(250)
                                {
                                    buf.1 = Instant::now();
                                    Some(std::mem::take(&mut buf.0))
                                } else {
                                    None
                                }
                            };
                            if let Some(map) = flush_map {
                                if let Ok(store) = store_mutex.lock() {
                                    let payload =
                                        store.build_payload_for_keys(&map, &HashMap::new());
                                    emit_favicons_updated(&app_clone, &payload);
                                }
                            }
                        }
                    });
                    handles.push(handle);
                }

                for h in handles {
                    let _ = h.join();
                }

                // Flush remaining newly fetched favicons.
                let leftover = pending_emit
                    .lock()
                    .ok()
                    .map(|mut buf| std::mem::take(&mut buf.0))
                    .unwrap_or_default();
                if !leftover.is_empty() {
                    if let Ok(store) = store_mutex.lock() {
                        let payload = store.build_payload_for_keys(&leftover, &HashMap::new());
                        emit_favicons_updated(&app, &payload);
                    }
                }
            });
    }
}

/// Called when a live WebView2 tab on Windows provides its authenticated favicon PNG stream.
#[cfg(target_os = "windows")]
pub(crate) fn ingest_native_favicon_png(app: &AppHandle, page_url: String, raw_png: Vec<u8>) {
    let Some(canonical) = canonical_page_url(&page_url) else {
        return;
    };
    let Some(origin) = origin_key(&page_url) else {
        return;
    };
    if raw_png.is_empty() || raw_png.len() > MAX_ICON_BYTES {
        return;
    }
    let app_clone = app.clone();
    let _ = thread::Builder::new()
        .name("keyline-favicon-win".into())
        .spawn(move || {
            let Some(png_bytes) = normalize_favicon_to_png(&raw_png) else {
                return;
            };
            let Ok(store_mutex) = get_store(&app_clone) else {
                return;
            };
            let payload = {
                let Ok(mut store) = store_mutex.lock() else {
                    return;
                };
                if let Some((hash, changed)) =
                    store.store_normalized_png(&origin, Some(&canonical), true, &png_bytes)
                {
                    if changed {
                        store.persist_index();
                    }
                    let mut origins = HashMap::new();
                    let mut pages = HashMap::new();
                    if let Some(origin_hash) = store.index.origins.get(&origin) {
                        origins.insert(origin.clone(), origin_hash.clone());
                    }
                    if store.index.pages.contains_key(&canonical) {
                        pages.insert(canonical.clone(), hash);
                    }
                    Some(store.build_payload_for_keys(&origins, &pages))
                } else {
                    None
                }
            };
            if let Some(payload) = payload {
                emit_favicons_updated(&app_clone, &payload);
            }
        });
}

/// Called when a live WebView tab finishes navigating and reports discovered `<link rel="icon">` URLs.
pub(crate) fn ingest_from_page_hints(
    app: &AppHandle,
    page_url: String,
    candidates: Vec<String>,
) {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, page_url, candidates);
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let Some(canonical) = canonical_page_url(&page_url) else {
            return;
        };
        let Some(origin) = origin_key(&page_url) else {
            return;
        };

        let app_clone = app.clone();
        let _ = thread::Builder::new()
            .name("keyline-favicon-hint".into())
            .spawn(move || {
                let Ok(store_mutex) = get_store(&app_clone) else {
                    return;
                };

                {
                    let Ok(mut store) = store_mutex.lock() else {
                        return;
                    };
                    store.index.failed_origins.remove(&origin);
                    if !store.in_flight_origins.insert(origin.clone()) {
                        return;
                    }
                }

                let mut icon_png: Option<Vec<u8>> = None;
                let mut tried = HashSet::new();

                for cand in candidates.into_iter().take(6) {
                    let trimmed = cand.trim();
                    if trimmed.is_empty() || !tried.insert(trimmed.to_owned()) {
                        continue;
                    }
                    if let Some(png) = fetch_and_normalize_icon_url(trimmed, true) {
                        icon_png = Some(png);
                        break;
                    }
                }

                if icon_png.is_none() {
                    let default_ico = format!("{origin}/favicon.ico");
                    if tried.insert(default_ico.clone()) {
                        icon_png = fetch_and_normalize_icon_url(&default_ico, true);
                    }
                }

                let payload = {
                    let Ok(mut store) = store_mutex.lock() else {
                        return;
                    };
                    store.in_flight_origins.remove(&origin);
                    if let Some(ref png_bytes) = icon_png {
                        if let Some((hash, changed)) =
                            store.store_normalized_png(&origin, Some(&canonical), true, png_bytes)
                        {
                            if changed {
                                store.persist_index();
                            }
                            let mut origins = HashMap::new();
                            let mut pages = HashMap::new();
                            if let Some(origin_hash) = store.index.origins.get(&origin) {
                                origins.insert(origin.clone(), origin_hash.clone());
                            }
                            if store.index.pages.contains_key(&canonical) {
                                pages.insert(canonical.clone(), hash);
                            }
                            Some(store.build_payload_for_keys(&origins, &pages))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                };

                if let Some(payload) = payload {
                    emit_favicons_updated(&app_clone, &payload);
                }
            });
    }
}

#[cfg(target_os = "macos")]
fn enrich_menu_folder_recursive(
    node: &mut Value,
    store: &FaviconStore,
    missing_urls: &mut Vec<String>,
) {
    if let Some(folders) = node.get_mut("folders").and_then(Value::as_array_mut) {
        for sub in folders {
            enrich_menu_folder_recursive(sub, store, missing_urls);
        }
    }
    if let Some(bookmarks) = node.get_mut("bookmarks").and_then(Value::as_array_mut) {
        for bm in bookmarks {
            let Some(url) = bm.get("url").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            if let Some(path) = store.resolve_blob_path_for_url(&url) {
                if let Some(obj) = bm.as_object_mut() {
                    obj.insert(
                        "iconPath".to_owned(),
                        Value::String(path.to_string_lossy().into_owned()),
                    );
                }
            } else {
                missing_urls.push(url);
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn collect_menu_bookmark_urls_recursive(node: &Value, out: &mut Vec<String>) {
    if let Some(folders) = node.get("folders").and_then(Value::as_array) {
        for sub in folders {
            collect_menu_bookmark_urls_recursive(sub, out);
        }
    }
    if let Some(bookmarks) = node.get("bookmarks").and_then(Value::as_array) {
        for bm in bookmarks {
            if let Some(url) = bm.get("url").and_then(Value::as_str) {
                if !url.trim().is_empty() {
                    out.push(url.to_owned());
                }
            }
        }
    }
}

/// Enriches a bookmark folder tree with local disk `iconPath` entries for instant macOS NSMenu icons,
/// runs an inline local Chromium Favicons DB check if any folder item hasn't been checked yet,
/// and triggers background HTTP hydration for any remaining uncached URLs.
#[cfg(target_os = "macos")]
pub(crate) fn attach_menu_icon_paths(app: &AppHandle, folder: &mut Value) {
    let Ok(store_mutex) = get_store(app) else {
        return;
    };

    {
        let mut all_urls = Vec::new();
        collect_menu_bookmark_urls_recursive(folder, &mut all_urls);
        let needs_local_chromium = if let Ok(store) = store_mutex.lock() {
            all_urls.iter().any(|u| {
                store
                    .resolve_hash_for_url(u)
                    .map(|(_, origin, cached)| {
                        cached.is_none() && !store.chromium_checked_origins.contains(&origin)
                    })
                    .unwrap_or(false)
            })
        } else {
            false
        };
        if needs_local_chromium {
            hydrate_missing_from_local_chromium_sync(app, &all_urls, false);
        } else if let Some(lock) = CHROMIUM_SCAN_LOCK.get() {
            // If startup Chromium scan is actively finishing right now, wait briefly so menu gets fresh icons.
            if let Ok(_guard) = lock.lock() {}
        }
    }

    let mut missing_urls = Vec::new();
    if let Ok(store) = store_mutex.lock() {
        enrich_menu_folder_recursive(folder, &store, &mut missing_urls);
    }
    if !missing_urls.is_empty() {
        spawn_background_hydration(app.clone(), missing_urls, false);
    }
}

#[tauri::command]
pub(crate) async fn browser_favicons_resolve(
    app: AppHandle,
    urls: Vec<String>,
    force_refresh: Option<bool>,
) -> Result<FaviconBatchPayload, String> {
    let force = force_refresh.unwrap_or(false);
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store_mutex = get_store(&app_clone)?;
        let mut origins_map = HashMap::new();
        let mut pages_map = HashMap::new();
        let mut missing_urls = Vec::new();

        {
            let store = store_mutex.lock().map_err(|_| {
                crate::i18n::tr(
                    "无法访问浏览器图标缓存锁。",
                    "Unable to acquire browser favicon cache lock.",
                )
                .to_owned()
            })?;
            for raw in &urls {
                let Some((canonical, origin, hash_opt)) = store.resolve_hash_for_url(raw) else {
                    continue;
                };
                if let Some(hash) = hash_opt {
                    if store.index.pages.get(&canonical).map(String::as_str) == Some(hash.as_str())
                    {
                        pages_map.insert(canonical, hash);
                    } else {
                        origins_map.insert(origin, hash);
                    }
                    if force {
                        missing_urls.push(raw.clone());
                    }
                } else {
                    missing_urls.push(raw.clone());
                }
            }

            let payload = store.build_payload_for_keys(&origins_map, &pages_map);
            drop(store);

            if !missing_urls.is_empty() {
                spawn_background_hydration(app_clone, missing_urls, force);
            }
            Ok(payload)
        }
    })
    .await
    .map_err(|e| {
        if crate::i18n::is_en() {
            format!("Failed to resolve browser favicons: {e}")
        } else {
            format!("解析浏览器图标失败：{e}")
        }
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_canonical_urls_and_origin_variants() {
        assert_eq!(
            canonical_page_url("HTTPS://GitHub.COM:443/user/repo/#readme").as_deref(),
            Some("https://github.com/user/repo")
        );
        assert_eq!(
            canonical_page_url("https://github.com/").as_deref(),
            Some("https://github.com/")
        );
        assert_eq!(
            origin_key("https://GitHub.com:443/a/b").as_deref(),
            Some("https://github.com")
        );
        assert_eq!(
            origin_key("http://127.0.0.1:8080/app").as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert_eq!(origin_key("chrome://settings"), None);

        let variants = origin_variants("https://feishu.cn");
        assert_eq!(
            variants,
            vec![
                "https://feishu.cn",
                "https://www.feishu.cn",
                "http://feishu.cn",
                "http://www.feishu.cn"
            ]
        );

        let local_variants = origin_variants("http://127.0.0.1:3000");
        assert_eq!(local_variants, vec!["http://127.0.0.1:3000"]);
    }

    #[test]
    fn extracts_and_ranks_html_favicon_links() {
        let html = r##"
        <!doctype html>
        <html>
          <head>
            <!-- <link rel="icon" href="/ignored-comment.png"> -->
            <link rel="stylesheet" href="/app.css">
            <link rel="mask-icon" href="/safari-pinned-tab.svg" color="#000">
            <link rel="icon" type="image/svg+xml" href="/logo.svg">
            <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch.png">
            <link rel="icon" type="image/png" sizes="16x16" href="/fav-16.png">
            <link rel="shortcut icon" sizes="32x32" href="/fav-32.png?v=1&amp;t=2">
          </head>
          <body>
            <link rel="icon" href="/body-should-be-ignored.png">
          </body>
        </html>
        "##;

        let cands = extract_html_icon_candidates(html, "https://example.com/app/dashboard");
        assert_eq!(cands.len(), 4);
        // 32x32 standard raster PNG wins first, then 16x16 standard PNG, then SVG standard icon, then apple-touch-icon.
        assert_eq!(cands[0].url, "https://example.com/fav-32.png?v=1&t=2");
        assert_eq!(cands[1].url, "https://example.com/fav-16.png");
        assert_eq!(cands[2].url, "https://example.com/logo.svg");
        assert_eq!(cands[3].url, "https://example.com/apple-touch.png");
    }

    #[test]
    fn respects_base_href_and_inline_data_uri() {
        let html = r#"
        <head>
          <base href="https://cdn.example.com/static/">
          <link rel="icon" href="icons/app.png">
          <link rel="icon" href="data:image/png;base64,iVBORw0KGgo=">
        </head>
        "#;
        let cands = extract_html_icon_candidates(html, "https://app.example.com/page");
        assert_eq!(cands.len(), 2);
        assert_eq!(cands[0].url, "https://cdn.example.com/static/icons/app.png");
        assert_eq!(cands[1].url, "data:image/png;base64,iVBORw0KGgo=");
    }

    #[test]
    fn decodes_base64_and_percent_encoded_data_uris() {
        let png = decode_image_data_uri("data:image/png;base64,iVBORw0KGgo=").expect("b64");
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");

        let svg = decode_image_data_uri("data:image/svg+xml,%3Csvg%3E%3C/svg%3E").expect("svg");
        assert_eq!(svg, b"<svg></svg>");

        assert!(decode_image_data_uri("data:text/html,<script>alert(1)</script>").is_none());
    }

    #[test]
    fn rust_normalizer_handles_square_nonsquare_large_and_invalid_inputs() {
        let make_png = |w: u32, h: u32, rgba: [u8; 4]| -> Vec<u8> {
            let img = image::RgbaImage::from_pixel(w, h, image::Rgba(rgba));
            let mut buf = std::io::Cursor::new(Vec::new());
            img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
            buf.into_inner()
        };

        let sq32 = normalize_favicon_to_png_rust(&make_png(32, 32, [10, 132, 255, 255]))
            .expect("32x32 square");
        let dec32 = image::load_from_memory_with_format(&sq32, image::ImageFormat::Png).unwrap();
        assert_eq!((dec32.width(), dec32.height()), (32, 32));

        let wide = normalize_favicon_to_png_rust(&make_png(60, 30, [255, 80, 0, 255]))
            .expect("60x30 wide");
        let dec_wide = image::load_from_memory_with_format(&wide, image::ImageFormat::Png).unwrap();
        assert_eq!((dec_wide.width(), dec_wide.height()), (64, 64));

        let large = normalize_favicon_to_png_rust(&make_png(256, 256, [30, 200, 90, 255]))
            .expect("256x256 large");
        let dec_large =
            image::load_from_memory_with_format(&large, image::ImageFormat::Png).unwrap();
        assert_eq!((dec_large.width(), dec_large.height()), (64, 64));

        assert!(normalize_favicon_to_png_rust(b"<html><body>404</body></html>").is_none());
        assert!(normalize_favicon_to_png_rust(&[]).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn normalizes_and_stores_valid_png_and_rejects_html() {
        // Generate a tiny 24x24 solid RGBA PNG using the `image` crate (already in dependencies).
        let img = image::RgbaImage::from_pixel(24, 24, image::Rgba([10, 132, 255, 255]));
        let mut buf = std::io::Cursor::new(Vec::new());
        img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        let raw_png = buf.into_inner();

        let normalized = normalize_favicon_to_png(&raw_png).expect("valid png");
        assert_eq!(&normalized[..8], b"\x89PNG\r\n\x1a\n");

        // Non-square 60x30 PNG should be normalized into a square 64x64 PNG.
        let wide = image::RgbaImage::from_pixel(60, 30, image::Rgba([255, 80, 0, 255]));
        let mut wide_buf = std::io::Cursor::new(Vec::new());
        wide.write_to(&mut wide_buf, image::ImageFormat::Png).unwrap();
        let normalized_wide = normalize_favicon_to_png(&wide_buf.into_inner()).expect("wide png");
        let decoded = image::load_from_memory_with_format(&normalized_wide, image::ImageFormat::Png)
            .expect("decode normalized");
        assert_eq!(decoded.width(), 64);
        assert_eq!(decoded.height(), 64);

        // HTML error page masquerading as /favicon.ico must be rejected.
        assert!(normalize_favicon_to_png(b"<html><body>404 Not Found</body></html>").is_none());
    }

    #[test]
    fn store_deduplicates_blobs_and_distinguishes_page_overrides() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = FaviconStore::open(dir.path().to_path_buf());

        let img_a = image::RgbaImage::from_pixel(32, 32, image::Rgba([1, 2, 3, 255]));
        let mut buf_a = std::io::Cursor::new(Vec::new());
        img_a.write_to(&mut buf_a, image::ImageFormat::Png).unwrap();
        let png_a = buf_a.into_inner();

        let img_b = image::RgbaImage::from_pixel(32, 32, image::Rgba([9, 8, 7, 255]));
        let mut buf_b = std::io::Cursor::new(Vec::new());
        img_b.write_to(&mut buf_b, image::ImageFormat::Png).unwrap();
        let png_b = buf_b.into_inner();

        let (hash_a, changed_a) = store
            .store_normalized_png(
                "https://docs.example.com",
                Some("https://docs.example.com/doc/1"),
                true,
                &png_a,
            )
            .unwrap();
        assert!(changed_a);

        // Same origin, different page icon (e.g. Docs vs Sheets) -> page override stored!
        let (hash_b, changed_b) = store
            .store_normalized_png(
                "https://docs.example.com",
                Some("https://docs.example.com/sheet/2"),
                true,
                &png_b,
            )
            .unwrap();
        assert!(changed_b);
        assert_ne!(hash_a, hash_b);

        let (_, _, resolved_doc) = store
            .resolve_hash_for_url("https://docs.example.com/doc/1")
            .unwrap();
        let (_, _, resolved_sheet) = store
            .resolve_hash_for_url("https://docs.example.com/sheet/2")
            .unwrap();
        let (_, _, resolved_other) = store
            .resolve_hash_for_url("https://docs.example.com/slide/3")
            .unwrap();
        assert_eq!(resolved_doc.as_deref(), Some(hash_a.as_str()));
        assert_eq!(resolved_sheet.as_deref(), Some(hash_b.as_str()));
        assert_eq!(resolved_other.as_deref(), Some(hash_a.as_str()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_chrome_favicons_sqlite_exact_and_origin_fallbacks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("Favicons");

        let make_png_hex = |rgb: [u8; 3], size: u32| -> String {
            let img = image::RgbaImage::from_pixel(size, size, image::Rgba([rgb[0], rgb[1], rgb[2], 255]));
            let mut buf = std::io::Cursor::new(Vec::new());
            img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
            buf.into_inner()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };

        let png_gitlab_16 = make_png_hex([200, 50, 20], 16);
        let png_gitlab_32 = make_png_hex([252, 109, 38], 32);
        let png_feishu_32 = make_png_hex([51, 112, 255], 32);
        let png_apollo_32 = make_png_hex([20, 180, 120], 32);

        let sql = format!(
            "CREATE TABLE favicons (id INTEGER PRIMARY KEY, url LONGVARCHAR NOT NULL, icon_type INTEGER DEFAULT 1);
             CREATE INDEX favicons_url ON favicons(url);
             CREATE TABLE favicon_bitmaps (id INTEGER PRIMARY KEY, icon_id INTEGER NOT NULL, last_updated INTEGER DEFAULT 0, image_data BLOB, width INTEGER DEFAULT 0, height INTEGER DEFAULT 0);
             CREATE INDEX favicon_bitmaps_icon_id ON favicon_bitmaps(icon_id);
             CREATE TABLE icon_mapping (id INTEGER PRIMARY KEY, page_url LONGVARCHAR NOT NULL, icon_id INTEGER);
             CREATE INDEX icon_mapping_page_url_idx ON icon_mapping(page_url);
             INSERT INTO favicons (id, url, icon_type) VALUES (1, 'https://gitlab.corp.local/favicon.ico', 1);
             INSERT INTO favicon_bitmaps (id, icon_id, last_updated, image_data, width, height) VALUES (10, 1, 100, X'{png_gitlab_16}', 16, 16);
             INSERT INTO favicon_bitmaps (id, icon_id, last_updated, image_data, width, height) VALUES (11, 1, 200, X'{png_gitlab_32}', 32, 32);
             INSERT INTO icon_mapping (id, page_url, icon_id) VALUES (100, 'https://gitlab.corp.local/team/project', 1);
             INSERT INTO favicons (id, url, icon_type) VALUES (2, 'https://www.feishu.cn/favicon.ico', 1);
             INSERT INTO favicon_bitmaps (id, icon_id, last_updated, image_data, width, height) VALUES (12, 2, 300, X'{png_feishu_32}', 32, 32);
             INSERT INTO icon_mapping (id, page_url, icon_id) VALUES (101, 'https://www.feishu.cn/drive/home', 2);
             INSERT INTO favicons (id, url, icon_type) VALUES (3, 'https://apollo.corp.local/img/logo.png', 1);
             INSERT INTO favicon_bitmaps (id, icon_id, last_updated, image_data, width, height) VALUES (13, 3, 400, X'{png_apollo_32}', 32, 32);"
        );

        let status = std::process::Command::new("/usr/bin/sqlite3")
            .arg(&db_path)
            .arg(&sql)
            .status()
            .expect("run sqlite3");
        assert!(status.success());

        let targets = build_chromium_query_targets(&[
            "https://gitlab.corp.local/team/project".to_owned(),
            "https://gitlab.corp.local/other/mr/78".to_owned(),
            "https://feishu.cn/docs/xyz".to_owned(),
            "https://apollo.corp.local/config.html".to_owned(),
            "https://missing.example.invalid/".to_owned(),
        ]);

        let raw = read_chromium_favicons_from_db(&db_path, &targets).expect("query favicons db");
        let store_mutex = Mutex::new(FaviconStore::open(dir.path().join("cache")));
        let (payload, matched) = ingest_chromium_query_result(&store_mutex, &raw);

        assert_eq!(matched.len(), 4);
        assert!(matched.contains("https://gitlab.corp.local/team/project"));
        assert!(matched.contains("https://gitlab.corp.local/other/mr/78"));
        assert!(matched.contains("https://feishu.cn/docs/xyz"));
        assert!(matched.contains("https://apollo.corp.local/config.html"));
        assert!(!matched.contains("https://missing.example.invalid/"));

        // Verify 32x32 bitmap was chosen over 16x16 for GitLab
        let gitlab_hash = payload.origins.get("https://gitlab.corp.local").expect("gitlab origin");
        let gitlab_b64 = payload
            .blobs
            .get(gitlab_hash)
            .expect("gitlab blob")
            .strip_prefix("data:image/png;base64,")
            .expect("data uri");
        let gitlab_bytes = STANDARD.decode(gitlab_b64).unwrap();
        let gitlab_img = image::load_from_memory_with_format(&gitlab_bytes, image::ImageFormat::Png).unwrap();
        assert_eq!(gitlab_img.width(), 32);
        assert_eq!(gitlab_img.height(), 32);
    }
}
