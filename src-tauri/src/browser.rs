pub(crate) mod dispatch;
#[cfg(any(target_os = "windows", test))]
pub(crate) mod viewport;

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "macos")]
use crossbeam_channel::RecvTimeoutError;
use crossbeam_channel::{bounded, unbounded, Sender};
use serde_json::{json, Value};
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{AppHandle, Emitter, Url};

#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_int, c_void, CStr, CString};

#[cfg(target_os = "macos")]
use base64::{engine::general_purpose::STANDARD, Engine};

#[cfg(target_os = "macos")]
type BrowserEventCallback = extern "C" fn(*const c_char);
#[cfg(target_os = "macos")]
type EvalCallback = extern "C" fn(*mut c_void, *const c_char, *const c_char);
#[cfg(target_os = "macos")]
type SnapshotCallback = extern "C" fn(*mut c_void, *const u8, usize, *const c_char);
#[cfg(target_os = "macos")]
type BookmarkMenuCallback = extern "C" fn(*mut c_void, *const c_char);

#[cfg(target_os = "macos")]
extern "C" {
    fn keyline_browser_set_event_callback(cb: BrowserEventCallback);
    fn keyline_browser_create_tab(
        host_wkwebview: *mut c_void,
        tab_id_utf8: *const c_char,
        url_utf8: *const c_char,
        profile_id_utf8: *const c_char,
        preview: c_int,
    );
    fn keyline_browser_navigate_tab(
        tab_id_utf8: *const c_char,
        action_utf8: *const c_char,
        url_utf8: *const c_char,
    );
    fn keyline_browser_close_tab(tab_id_utf8: *const c_char);
    fn keyline_browser_close_all_tabs();
    fn keyline_browser_list_tabs(ctx: *mut c_void, cb: EvalCallback);
    fn keyline_browser_sync_viewport(
        host_wkwebview: *mut c_void,
        visible: c_int,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        active_tab_id_utf8: *const c_char,
    );
    fn keyline_browser_eval_tab(
        tab_id_utf8: *const c_char,
        script_utf8: *const c_char,
        ctx: *mut c_void,
        cb: EvalCallback,
    );
    fn keyline_browser_snapshot_tab(
        tab_id_utf8: *const c_char,
        ctx: *mut c_void,
        cb: SnapshotCallback,
    );
    fn keyline_browser_snapshot_poster(
        tab_id_utf8: *const c_char,
        ctx: *mut c_void,
        cb: SnapshotCallback,
    );
    fn keyline_browser_popup_bookmark_menu(
        host_wkwebview: *mut c_void,
        x: f64,
        y: f64,
        folder_json_utf8: *const c_char,
        ctx: *mut c_void,
        cb: BookmarkMenuCallback,
    );
}

static NATIVE_EVENT_TX: OnceLock<Sender<String>> = OnceLock::new();

#[allow(dead_code)]
pub(crate) fn emit_native_event(raw_json: String) {
    if let Some(tx) = NATIVE_EVENT_TX.get() {
        let _ = tx.send(raw_json);
    }
}

#[cfg(target_os = "macos")]
extern "C" fn native_event_trampoline(event_json_utf8: *const c_char) {
    if event_json_utf8.is_null() {
        return;
    }
    let raw = unsafe { CStr::from_ptr(event_json_utf8) }
        .to_string_lossy()
        .into_owned();
    if let Some(tx) = NATIVE_EVENT_TX.get() {
        let _ = tx.send(raw);
    }
}

#[cfg(target_os = "macos")]
extern "C" fn eval_trampoline(
    ctx: *mut c_void,
    result_json_utf8: *const c_char,
    error_utf8: *const c_char,
) {
    if ctx.is_null() {
        return;
    }
    let tx = unsafe { Box::from_raw(ctx as *mut crossbeam_channel::Sender<Result<Value, String>>) };
    let outcome = if !error_utf8.is_null() {
        let msg = unsafe { CStr::from_ptr(error_utf8) }
            .to_string_lossy()
            .into_owned();
        Err(msg)
    } else if !result_json_utf8.is_null() {
        let raw = unsafe { CStr::from_ptr(result_json_utf8) }
            .to_string_lossy()
            .into_owned();
        match serde_json::from_str::<Value>(&raw) {
            Ok(parsed) => Ok(parsed),
            Err(_) => Ok(Value::String(raw)),
        }
    } else {
        Ok(Value::Null)
    };
    let _ = tx.try_send(outcome);
}

#[cfg(target_os = "macos")]
extern "C" fn snapshot_trampoline(
    ctx: *mut c_void,
    png_bytes: *const u8,
    len: usize,
    error_utf8: *const c_char,
) {
    if ctx.is_null() {
        return;
    }
    let tx =
        unsafe { Box::from_raw(ctx as *mut crossbeam_channel::Sender<Result<Vec<u8>, String>>) };
    let outcome = if !error_utf8.is_null() {
        let msg = unsafe { CStr::from_ptr(error_utf8) }
            .to_string_lossy()
            .into_owned();
        Err(msg)
    } else if !png_bytes.is_null() && len > 0 {
        let bytes = unsafe { std::slice::from_raw_parts(png_bytes, len) }.to_vec();
        Ok(bytes)
    } else {
        Err(crate::i18n::tr(
            "内置浏览器未能生成截图。",
            "The built-in browser failed to capture a screenshot.",
        )
        .into())
    };
    let _ = tx.try_send(outcome);
}

#[cfg(target_os = "macos")]
extern "C" fn bookmark_menu_trampoline(ctx: *mut c_void, result_json_utf8: *const c_char) {
    if ctx.is_null() {
        return;
    }
    let tx = unsafe {
        Box::from_raw(ctx as *mut crossbeam_channel::Sender<Option<serde_json::Value>>)
    };
    let outcome = if result_json_utf8.is_null() {
        None
    } else {
        let raw = unsafe { CStr::from_ptr(result_json_utf8) }
            .to_string_lossy()
            .into_owned();
        serde_json::from_str::<Value>(&raw).ok()
    };
    let _ = tx.try_send(outcome);
}

#[derive(Default)]
struct BrowserSidecarQueue {
    ordered: VecDeque<Value>,
    meta_by_tab: HashMap<String, Value>,
    meta_order: VecDeque<String>,
}

impl BrowserSidecarQueue {
    fn push(&mut self, event: Value) {
        if event.get("type").and_then(Value::as_str) == Some("meta") {
            if let Some(tab_id) = event.get("tabId").and_then(Value::as_str) {
                let key = tab_id.to_owned();
                let is_new = !self.meta_by_tab.contains_key(&key);
                self.meta_by_tab.insert(key.clone(), event);
                if is_new {
                    self.meta_order.push_back(key);
                }
                return;
            }
        }
        self.ordered.push_back(event);
    }

    fn pop(&mut self) -> Option<Value> {
        if let Some(event) = self.ordered.pop_front() {
            return Some(event);
        }
        while let Some(tab_id) = self.meta_order.pop_front() {
            if let Some(event) = self.meta_by_tab.remove(&tab_id) {
                return Some(event);
            }
        }
        None
    }
}

pub(crate) fn initialize(app: &AppHandle) {
    if NATIVE_EVENT_TX.get().is_some() {
        return;
    }
    let (tx, rx) = unbounded::<String>();
    if NATIVE_EVENT_TX.set(tx).is_err() {
        return;
    }
    #[cfg(target_os = "macos")]
    unsafe {
        keyline_browser_set_event_callback(native_event_trampoline);
    }

    // Decouple sidecar RPC forwarding onto a dedicated thread with per-tab meta coalescing
    // so keyboard shortcuts and live tab metadata are never head-of-line blocked.
    let sidecar_queue = Arc::new((Mutex::new(BrowserSidecarQueue::default()), Condvar::new()));
    let sidecar_worker_queue = Arc::clone(&sidecar_queue);
    let sidecar_handle = app.clone();
    let _ = thread::Builder::new()
        .name("keyline-browser-sidecar-sync".into())
        .spawn(move || {
            let (lock, cvar) = &*sidecar_worker_queue;
            loop {
                let next = {
                    let mut guard = match lock.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    loop {
                        if let Some(ev) = guard.pop() {
                            break ev;
                        }
                        guard = match cvar.wait(guard) {
                            Ok(g) => g,
                            Err(e) => e.into_inner(),
                        };
                    }
                };
                crate::agent::notify_browser_native_event(&sidecar_handle, next);
            }
        });

    let handle = app.clone();
    let _ = thread::Builder::new()
        .name("keyline-browser-events".into())
        .spawn(move || {
            let enqueue_sidecar = |event: Value| {
                let (lock, cvar) = &*sidecar_queue;
                if let Ok(mut guard) = lock.lock() {
                    guard.push(event);
                    cvar.notify_one();
                }
            };
            while let Ok(raw) = rx.recv() {
                let Ok(event) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "shortcut" => {
                        #[cfg(target_os = "windows")]
                        if matches!(
                            event.get("key").and_then(Value::as_str),
                            Some("l" | "k" | "1" | "2" | "3" | "4" | "5" | "6")
                        ) {
                            use tauri::Manager;
                            if let Some(win) = handle.get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL) {
                                let _ = win.set_focus();
                            }
                        }
                        let _ = handle.emit_to(
                            crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                            "browser-shortcut",
                            event,
                        );
                    }
                    "meta" => {
                        let _ = handle.emit_to(
                            crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                            "browser-tab-meta",
                            event.clone(),
                        );
                        enqueue_sidecar(event);
                    }
                    "passkey_unsupported" => {
                        let _ = handle.emit_to(
                            crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                            "browser-passkey-unsupported",
                            event,
                        );
                    }
                    "new_tab" | "tab_closed" | "user_interact" | "user_edit" => {
                        enqueue_sidecar(event);
                    }
                    "favicon_hint" => {
                        let page_url = event
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_owned();
                        let candidates: Vec<String> = event
                            .get("candidates")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(|s| s.trim().to_owned())
                                    .filter(|s| !s.is_empty())
                                    .collect()
                            })
                            .unwrap_or_default();
                        if !page_url.is_empty() {
                            crate::browser_favicons::ingest_from_page_hints(
                                &handle,
                                page_url,
                                candidates,
                            );
                        }
                    }
                    _ => {}
                }
            }
        });
}

pub(crate) fn is_url_safe(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return Url::parse("about:blank").map_err(|e| e.to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| {
        if crate::i18n::is_en() {
            format!("Invalid web address: {trimmed}")
        } else {
            format!("无效的网页地址：{trimmed}")
        }
    })?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(if crate::i18n::is_en() {
            format!(
                "For security reasons, the Keyline built-in browser only allows http:// or https:// pages (received {other}:)."
            )
        } else {
            format!(
                "出于安全限制，Keyline 内置浏览器仅允许访问 http:// 或 https:// 页面（收到 {other}:）。"
            )
        }),
    }
}

pub(crate) fn tab_eval(app: &AppHandle, tab_id: &str, script: &str) -> Result<Value, String> {
    tab_eval_with_timeout(app, tab_id, script, Duration::from_secs(10))
}

fn tab_eval_with_timeout(app: &AppHandle, tab_id: &str, script: &str, timeout: Duration) -> Result<Value, String> {
    if tab_id.trim().is_empty() {
        return Err(crate::i18n::tr("缺少目标页签 ID（tabId）。", "Missing target tab ID (tabId).").into());
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let c_tab_id = CString::new(tab_id).map_err(|_| {
            crate::i18n::tr("页签 ID 包含无效字符。", "Tab ID contains invalid characters.").to_owned()
        })?;
        let c_script = CString::new(script).map_err(|_| {
            crate::i18n::tr(
                "脚本内容包含无效的 NUL 字符。",
                "Script content contains an invalid NUL character.",
            )
            .to_owned()
        })?;
        let (tx, rx) = bounded::<Result<Value, String>>(1);
        let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
        unsafe {
            keyline_browser_eval_tab(c_tab_id.as_ptr(), c_script.as_ptr(), ctx, eval_trampoline);
        }
        let result = rx
            .recv_timeout(timeout)
            .map_err(|err| match err {
                RecvTimeoutError::Timeout => crate::i18n::tr(
                    "内置浏览器脚本执行超时（10 秒）。",
                    "Built-in browser script execution timed out (10s).",
                )
                .to_owned(),
                RecvTimeoutError::Disconnected => crate::i18n::tr(
                    "内置浏览器脚本执行通道已断开。",
                    "Built-in browser script execution channel disconnected.",
                )
                .to_owned(),
            })??;
        Ok(json!({ "result": result }))
    }

    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::tab_eval(app, tab_id, script, timeout)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, tab_id, script);
        Err(crate::i18n::tr(
            "当前平台暂未实现内嵌多页签 WebView 脚本执行。",
            "Embedded multi-tab WebView script execution is not implemented on this platform.",
        )
        .into())
    }
}

pub(crate) fn tab_screenshot(app: &AppHandle, tab_id: &str) -> Result<Value, String> {
    if tab_id.trim().is_empty() {
        return Err(crate::i18n::tr("缺少目标页签 ID（tabId）。", "Missing target tab ID (tabId).").into());
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let c_tab_id = CString::new(tab_id).map_err(|_| {
            crate::i18n::tr("页签 ID 包含无效字符。", "Tab ID contains invalid characters.").to_owned()
        })?;
        let (tx, rx) = bounded::<Result<Vec<u8>, String>>(1);
        let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
        unsafe {
            keyline_browser_snapshot_tab(c_tab_id.as_ptr(), ctx, snapshot_trampoline);
        }
        let bytes = rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|err| match err {
                RecvTimeoutError::Timeout => crate::i18n::tr(
                    "内置浏览器截图超时（10 秒）。",
                    "Built-in browser screenshot timed out (10s).",
                )
                .to_owned(),
                RecvTimeoutError::Disconnected => crate::i18n::tr(
                    "内置浏览器截图通道已断开。",
                    "Built-in browser screenshot channel disconnected.",
                )
                .to_owned(),
            })??;
        Ok(json!({
            "base64": STANDARD.encode(&bytes),
            "mimeType": "image/png"
        }))
    }

    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::tab_screenshot(app, tab_id)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, tab_id);
        Err(crate::i18n::tr(
            "当前平台暂未实现内嵌多页签 WebView 截图。",
            "Embedded multi-tab WebView screenshots are not implemented on this platform.",
        )
        .into())
    }
}

fn read_tab_location(app: &AppHandle, tab_id: &str, fallback_url: &str) -> (String, String) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if let Ok(val) = tab_eval(
            app,
            tab_id,
            "(() => JSON.stringify({ url: String(location.href || ''), title: String(document.title || '') }))()",
        ) {
            if let Some(raw) = val.get("result").and_then(Value::as_str) {
                if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
                    let eval_url = parsed
                        .get("url")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(fallback_url)
                        .to_owned();
                    let eval_title = parsed
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    return (eval_url, eval_title);
                }
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = (app, tab_id);
    (fallback_url.to_owned(), String::new())
}

fn wait_for_tab_settle(app: &AppHandle, tab_id: &str, max_wait: Duration) {
    thread::sleep(Duration::from_millis(260));
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let deadline = Instant::now() + max_wait;
        while Instant::now() < deadline {
            if let Ok(val) = tab_eval(app, tab_id, "document.readyState") {
                if let Some(state) = val.get("result").and_then(Value::as_str) {
                    if state == "complete" || state == "interactive" {
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(160));
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = (app, tab_id, max_wait);
}

pub(crate) fn tab_create(
    app: &AppHandle,
    tab_id: &str,
    raw_url: &str,
    wait_for_settle: bool,
    profile_id: Option<&str>,
    preview: bool,
) -> Result<Value, String> {
    if tab_id.trim().is_empty() {
        return Err(crate::i18n::tr("缺少目标页签 ID（tabId）。", "Missing target tab ID (tabId).").into());
    }
    let parsed_url = is_url_safe(raw_url)?;
    let url_str = parsed_url.to_string();

    #[cfg(target_os = "macos")]
    {
        let workspace = app
            .get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
            .ok_or_else(|| {
                crate::i18n::tr(
                    "Keyline 主工作台窗口未初始化。",
                    "Keyline main Workspace window is not initialized.",
                )
                .to_owned()
            })?;
        let c_tab_id = CString::new(tab_id).map_err(|_| {
            crate::i18n::tr("页签 ID 包含无效字符。", "Tab ID contains invalid characters.").to_owned()
        })?;
        let c_url = CString::new(url_str.as_str()).map_err(|_| {
            crate::i18n::tr("URL 包含无效字符。", "URL contains invalid characters.").to_owned()
        })?;
        let c_profile = profile_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(CString::new)
            .transpose()
            .map_err(|_| {
                crate::i18n::tr(
                    "Profile ID 包含无效字符。",
                    "Profile ID contains invalid characters.",
                )
                .to_owned()
            })?;
        let (tx, rx) = bounded(1);
        let timeout = Duration::from_secs(5);
        let deadline = Instant::now() + timeout;
        workspace
            .with_webview(move |wv| {
                if Instant::now() >= deadline {
                    return;
                }
                unsafe {
                    keyline_browser_create_tab(
                        wv.inner(),
                        c_tab_id.as_ptr(),
                        c_url.as_ptr(),
                        c_profile
                            .as_ref()
                            .map_or(std::ptr::null(), |s| s.as_ptr()),
                        if preview { 1 } else { 0 },
                    );
                }
                let _ = tx.try_send(());
            })
            .map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Unable to access Keyline main window WebView: {e}")
                } else {
                    format!("无法访问 Keyline 主窗口 WebView：{e}")
                }
            })?;
        rx.recv_deadline(deadline).map_err(|_| {
            crate::i18n::tr("等待原生浏览器创建页签超时。", "Timed out creating the native browser tab.").to_owned()
        })?;
    }

    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::tab_create(app, tab_id, parsed_url, profile_id, preview)?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, profile_id, preview);
        return Err(crate::i18n::tr(
            "当前平台暂未实现内嵌多页签 WebView。",
            "Embedded multi-tab WebView is not implemented on this platform.",
        )
        .into());
    }

    if wait_for_settle && url_str != "about:blank" {
        wait_for_tab_settle(app, tab_id, Duration::from_secs(5));
        let (final_url, title) = read_tab_location(app, tab_id, &url_str);
        return Ok(json!({
            "tabId": tab_id,
            "url": final_url,
            "title": title,
        }));
    }

    Ok(json!({
        "tabId": tab_id,
        "url": url_str,
        "title": "",
    }))
}

pub(crate) fn tab_navigate(
    app: &AppHandle,
    tab_id: &str,
    action: &str,
    url: Option<&str>,
    wait_for_settle: bool,
) -> Result<Value, String> {
    if tab_id.trim().is_empty() {
        return Err(crate::i18n::tr("缺少目标页签 ID（tabId）。", "Missing target tab ID (tabId).").into());
    }
    let normalized_url = if action == "url" {
        Some(is_url_safe(url.unwrap_or_default())?.to_string())
    } else {
        None
    };

    #[cfg(target_os = "macos")]
    {
        let c_tab_id = CString::new(tab_id).map_err(|_| {
            crate::i18n::tr("页签 ID 包含无效字符。", "Tab ID contains invalid characters.").to_owned()
        })?;
        let c_action = CString::new(action).map_err(|_| {
            crate::i18n::tr(
                "导航动作包含无效字符。",
                "Navigation action contains invalid characters.",
            )
            .to_owned()
        })?;
        let c_url = normalized_url
            .as_deref()
            .map(|u| {
                CString::new(u).map_err(|_| {
                    crate::i18n::tr("URL 包含无效字符。", "URL contains invalid characters.")
                        .to_owned()
                })
            })
            .transpose()?;
        unsafe {
            keyline_browser_navigate_tab(
                c_tab_id.as_ptr(),
                c_action.as_ptr(),
                c_url.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            );
        }
    }

    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::tab_navigate(
            app,
            tab_id,
            action,
            normalized_url.as_deref(),
        )?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, action, normalized_url);
        return Err(crate::i18n::tr(
            "当前平台暂未实现内嵌多页签 WebView 导航。",
            "Embedded multi-tab WebView navigation is not implemented on this platform.",
        )
        .into());
    }

    let fallback = normalized_url.as_deref().unwrap_or("");
    if wait_for_settle && action != "stop" {
        wait_for_tab_settle(app, tab_id, Duration::from_secs(4));
        let (final_url, title) = read_tab_location(app, tab_id, fallback);
        return Ok(json!({
            "tabId": tab_id,
            "url": final_url,
            "title": title,
        }));
    }

    Ok(json!({
        "tabId": tab_id,
        "url": fallback,
        "title": "",
    }))
}

pub(crate) fn tab_close(app: &AppHandle, tab_id: &str) -> Result<Value, String> {
    let _ = app;
    if tab_id.trim().is_empty() {
        return Ok(json!({ "ok": true }));
    }
    #[cfg(target_os = "macos")]
    {
        let c_tab_id = CString::new(tab_id).map_err(|_| {
            crate::i18n::tr("页签 ID 包含无效字符。", "Tab ID contains invalid characters.").to_owned()
        })?;
        wait_for_native_close(app, move || unsafe { keyline_browser_close_tab(c_tab_id.as_ptr()) })?;
    }
    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::close_tabs(app, Some(tab_id))?;
    }
    Ok(json!({ "ok": true }))
}

pub(crate) fn tab_close_all(app: &AppHandle) -> Result<Value, String> {
    let _ = app;
    #[cfg(target_os = "macos")]
    wait_for_native_close(app, || unsafe { keyline_browser_close_all_tabs() })?;
    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::close_tabs(app, None)?;
    }
    Ok(json!({ "ok": true }))
}

#[cfg(target_os = "macos")]
fn wait_for_native_close(app: &AppHandle, close: impl FnOnce() + Send + 'static) -> Result<(), String> {
    let (tx, rx) = bounded(1);
    let deadline = Instant::now() + Duration::from_secs(5);
    app.run_on_main_thread(move || {
        if Instant::now() >= deadline {
            return;
        }
        close();
        let _ = tx.try_send(());
    }).map_err(|err| err.to_string())?;
    rx.recv_deadline(deadline).map_err(|_| {
        crate::i18n::tr("等待原生浏览器关闭页签超时，请重试。", "Timed out closing native browser tabs. Please try again.").to_owned()
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn tab_list() -> Result<Value, String> {
    let (tx, rx) = bounded::<Result<Value, String>>(1);
    let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
    unsafe { keyline_browser_list_tabs(ctx, eval_trampoline) };
    rx.recv_timeout(Duration::from_secs(5)).map_err(|_| {
        crate::i18n::tr("读取原生浏览器页签超时。", "Timed out listing native browser tabs.").to_owned()
    })?
}

pub(crate) fn reveal_tab(app: &AppHandle, payload: Value) -> Result<Value, String> {
    if payload.get("reason").and_then(Value::as_str) == Some("present") {
        // A partner's optional preview must never summon the app or steal focus.
        app.emit_to(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL, "browser-present-tab", payload)
            .map_err(|e| e.to_string())?;
        return Ok(json!({ "ok": true }));
    }
    let handle = app.clone();
    let payload_for_main = payload.clone();
    let (tx, rx) = bounded::<Result<(), String>>(1);
    app.run_on_main_thread(move || {
        let res = crate::launcher::show_agent_workspace_window(&handle, None)
            .map_err(|e| e.to_string());
        let _ = handle.emit_to(
            crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
            "browser-reveal-tab",
            payload_for_main,
        );
        let _ = tx.try_send(res);
    })
    .map_err(|e| {
        if crate::i18n::is_en() {
            format!("Unable to open the built-in browser view: {e}")
        } else {
            format!("无法唤起内置浏览器视图：{e}")
        }
    })?;
    let _ = rx.recv_timeout(Duration::from_secs(5));
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub(crate) fn browser_viewport_sync(
    app: AppHandle,
    visible: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    active_tab_id: Option<String>,
    dispatch_disabled: Option<bool>,
    bookmarked: Option<bool>,
) -> Result<(), String> {
    dispatch::sync(visible && active_tab_id.is_some(), dispatch_disabled.unwrap_or(false), bookmarked.unwrap_or(false));
    #[cfg(target_os = "macos")]
    {
        let Some(workspace) = app.get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
        else {
            return Ok(());
        };
        let c_active = active_tab_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .and_then(|s| CString::new(s).ok());
        let visible_flag: c_int = if visible { 1 } else { 0 };
        workspace
            .with_webview(move |wv| unsafe {
                keyline_browser_sync_viewport(
                    wv.inner(),
                    visible_flag,
                    x,
                    y,
                    width,
                    height,
                    c_active.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                );
            })
            .map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Failed to sync built-in browser viewport: {e}")
                } else {
                    format!("同步内置浏览器视口失败：{e}")
                }
            })?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        crate::platform::webview_browser::sync_viewport(
            &app,
            visible,
            x,
            y,
            width,
            height,
            active_tab_id.as_deref(),
        )
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, visible, x, y, width, height, active_tab_id);
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn browser_capture_poster(
    app: AppHandle,
    tab_id: String,
) -> Result<Value, String> {
    let trimmed = tab_id.trim().to_owned();
    if trimmed.is_empty() {
        return Err("Missing tabId".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let _ = app;
            let c_tab_id = CString::new(trimmed).map_err(|_| "Invalid tabId".to_owned())?;
            let (tx, rx) = bounded::<Result<Vec<u8>, String>>(1);
            let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
            unsafe {
                keyline_browser_snapshot_poster(c_tab_id.as_ptr(), ctx, snapshot_trampoline);
            }
            let bytes = rx
                .recv_timeout(Duration::from_millis(1500))
                .map_err(|_| "Poster snapshot timed out".to_owned())??;
            Ok(json!({
                "base64": STANDARD.encode(&bytes),
                "mimeType": "image/jpeg"
            }))
        }

        #[cfg(target_os = "windows")]
        {
            crate::platform::webview_browser::tab_screenshot(&app, &trimmed)
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = (app, trimmed);
            Err("Poster snapshot unsupported on this platform".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BookmarkMenuSelection {
    pub url: String,
    pub open_in_new_tab: bool,
}

#[tauri::command]
pub(crate) async fn browser_popup_bookmark_menu(
    app: AppHandle,
    x: f64,
    y: f64,
    folder: Value,
) -> Result<Option<BookmarkMenuSelection>, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let workspace = app
                .get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
                .ok_or_else(|| {
                    crate::i18n::tr(
                        "Keyline 主工作台窗口未初始化。",
                        "Keyline main Workspace window is not initialized.",
                    )
                    .to_owned()
                })?;
            let mut folder = folder;
            crate::browser_favicons::attach_menu_icon_paths(&app, &mut folder);
            let serialized = serde_json::to_string(&folder).map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Failed to serialize bookmark menu: {e}")
                } else {
                    format!("序列化书签菜单失败：{e}")
                }
            })?;
            let c_folder = CString::new(serialized).map_err(|_| {
                crate::i18n::tr(
                    "书签菜单数据包含非法字符。",
                    "Bookmark menu data contains invalid characters.",
                )
                .to_owned()
            })?;

            let (tx, rx) = bounded::<Option<Value>>(1);
            workspace
                .with_webview(move |wv| {
                    let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
                    unsafe {
                        keyline_browser_popup_bookmark_menu(
                            wv.inner(),
                            x,
                            y,
                            c_folder.as_ptr(),
                            ctx,
                            bookmark_menu_trampoline,
                        );
                    }
                })
                .map_err(|err| {
                    if crate::i18n::is_en() {
                        format!("Unable to open bookmark menu: {err}")
                    } else {
                        format!("无法弹出书签菜单：{err}")
                    }
                })?;

            let selected = rx.recv().ok().flatten();
            let Some(val) = selected else {
                return Ok(None);
            };
            let raw_url = val
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if raw_url.is_empty() {
                return Ok(None);
            }
            let safe_url = is_url_safe(raw_url)?.to_string();
            let open_in_new_tab = val
                .get("openInNewTab")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(Some(BookmarkMenuSelection {
                url: safe_url,
                open_in_new_tab,
            }))
        })
        .await
        .map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to open bookmark menu: {e}")
            } else {
                format!("弹出书签菜单失败：{e}")
            }
        })?
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, x, y, folder);
        // A cancelled native menu returns None. Unsupported platforms must open the drawer.
        Err(crate::i18n::tr("请使用书签侧栏。", "Use the bookmarks drawer.").into())
    }
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WinBrowserAccelerator {
    ForwardToHost(&'static str),
    Reload,
    Back,
    Forward,
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn classify_windows_browser_accelerator(
    vk: u16,
    ctrl: bool,
    shift: bool,
    alt: bool,
) -> Option<WinBrowserAccelerator> {
    // Win32 virtual-key codes (kept numeric here so macOS unit tests can run directly).
    const VK_LEFT: u16 = 0x25;
    const VK_RIGHT: u16 = 0x27;
    const VK_1: u16 = 0x31;
    const VK_2: u16 = 0x32;
    const VK_3: u16 = 0x33;
    const VK_4: u16 = 0x34;
    const VK_5: u16 = 0x35;
    const VK_6: u16 = 0x36;
    const VK_D: u16 = 0x44;
    const VK_K: u16 = 0x4B;
    const VK_L: u16 = 0x4C;
    const VK_R: u16 = 0x52;
    const VK_T: u16 = 0x54;
    const VK_W: u16 = 0x57;
    const VK_F5: u16 = 0x74;

    if ctrl && !shift && !alt {
        return match vk {
            VK_L => Some(WinBrowserAccelerator::ForwardToHost("l")),
            VK_T => Some(WinBrowserAccelerator::ForwardToHost("t")),
            VK_W => Some(WinBrowserAccelerator::ForwardToHost("w")),
            VK_K => Some(WinBrowserAccelerator::ForwardToHost("k")),
            VK_R | VK_F5 => Some(WinBrowserAccelerator::Reload),
            VK_1 => Some(WinBrowserAccelerator::ForwardToHost("1")),
            VK_2 => Some(WinBrowserAccelerator::ForwardToHost("2")),
            VK_3 => Some(WinBrowserAccelerator::ForwardToHost("3")),
            VK_4 => Some(WinBrowserAccelerator::ForwardToHost("4")),
            VK_5 => Some(WinBrowserAccelerator::ForwardToHost("5")),
            VK_6 => Some(WinBrowserAccelerator::ForwardToHost("6")),
            _ => None,
        };
    }
    if ctrl && shift && !alt && vk == VK_R {
        return Some(WinBrowserAccelerator::Reload);
    }
    if !ctrl && !shift && !alt && vk == VK_F5 {
        return Some(WinBrowserAccelerator::Reload);
    }
    if !ctrl && !shift && alt {
        return match vk {
            VK_LEFT => Some(WinBrowserAccelerator::Back),
            VK_RIGHT => Some(WinBrowserAccelerator::Forward),
            VK_D => Some(WinBrowserAccelerator::ForwardToHost("l")),
            _ => None,
        };
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{
        classify_windows_browser_accelerator, is_url_safe, BrowserSidecarQueue,
        WinBrowserAccelerator,
    };
    use serde_json::json;

    #[test]
    fn classifies_windows_browser_accelerators_without_hijacking_altgr() {
        assert_eq!(
            classify_windows_browser_accelerator(0x4C, true, false, false),
            Some(WinBrowserAccelerator::ForwardToHost("l"))
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x54, true, false, false),
            Some(WinBrowserAccelerator::ForwardToHost("t"))
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x57, true, false, false),
            Some(WinBrowserAccelerator::ForwardToHost("w"))
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x4B, true, false, false),
            Some(WinBrowserAccelerator::ForwardToHost("k"))
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x31, true, false, false),
            Some(WinBrowserAccelerator::ForwardToHost("1"))
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x36, true, false, false),
            Some(WinBrowserAccelerator::ForwardToHost("6"))
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x52, true, false, false),
            Some(WinBrowserAccelerator::Reload)
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x52, true, true, false),
            Some(WinBrowserAccelerator::Reload)
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x74, false, false, false),
            Some(WinBrowserAccelerator::Reload)
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x74, true, false, false),
            Some(WinBrowserAccelerator::Reload)
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x25, false, false, true),
            Some(WinBrowserAccelerator::Back)
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x27, false, false, true),
            Some(WinBrowserAccelerator::Forward)
        );
        assert_eq!(
            classify_windows_browser_accelerator(0x44, false, false, true),
            Some(WinBrowserAccelerator::ForwardToHost("l"))
        );
        // AltGr on Windows reports Ctrl+Alt; never hijack those combinations.
        assert_eq!(classify_windows_browser_accelerator(0x4C, true, false, true), None);
        assert_eq!(classify_windows_browser_accelerator(0x44, true, false, true), None);
        assert_eq!(classify_windows_browser_accelerator(0x31, true, true, false), None);
    }

    #[test]
    fn validates_safe_browser_urls() {
        assert!(is_url_safe("https://example.com/login?next=/dashboard").is_ok());
        assert!(is_url_safe("http://127.0.0.1:8080/app").is_ok());
        assert!(is_url_safe("about:blank").is_ok());
        assert!(is_url_safe("").is_ok());
        assert!(is_url_safe("file:///etc/passwd").is_err());
        assert!(is_url_safe("javascript:alert(1)").is_err());
        assert!(is_url_safe("data:text/html,<h1>x</h1>").is_err());
    }

    #[test]
    fn coalesces_meta_events_per_tab_while_preserving_ordered_events() {
        let mut q = BrowserSidecarQueue::default();
        q.push(json!({ "type": "meta", "tabId": "t1", "title": "Loading 1" }));
        q.push(json!({ "type": "meta", "tabId": "t2", "title": "Tab 2" }));
        q.push(json!({ "type": "meta", "tabId": "t1", "title": "Final 1" }));
        q.push(json!({ "type": "new_tab", "url": "https://example.com" }));

        // Ordered events drain first, then coalesced latest meta per tab in insertion order
        let first = q.pop().unwrap();
        assert_eq!(first.get("type").and_then(|v| v.as_str()), Some("new_tab"));

        let second = q.pop().unwrap();
        assert_eq!(second.get("tabId").and_then(|v| v.as_str()), Some("t1"));
        assert_eq!(second.get("title").and_then(|v| v.as_str()), Some("Final 1"));

        let third = q.pop().unwrap();
        assert_eq!(third.get("tabId").and_then(|v| v.as_str()), Some("t2"));
        assert_eq!(third.get("title").and_then(|v| v.as_str()), Some("Tab 2"));

        assert!(q.pop().is_none());
    }
}
