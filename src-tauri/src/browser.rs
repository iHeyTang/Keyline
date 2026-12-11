use std::{
    thread,
    time::{Duration, Instant},
};

use crossbeam_channel::{bounded, RecvTimeoutError};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_void, CStr, CString};

#[cfg(target_os = "macos")]
use base64::{engine::general_purpose::STANDARD, Engine};

pub(crate) const CONTROLLED_BROWSER_HUD_LABEL: &str = "controlled-browser";
pub(crate) const CONTROLLED_BROWSER_PAGE_LABEL: &str = "controlled-browser-page";

#[cfg(target_os = "macos")]
type EvalCallback = extern "C" fn(*mut c_void, *const c_char, *const c_char);
#[cfg(target_os = "macos")]
type SnapshotCallback = extern "C" fn(*mut c_void, *const u8, usize, *const c_char);

#[cfg(target_os = "macos")]
extern "C" {
    fn keyline_wkwebview_eval(
        wk_webview: *mut c_void,
        script_utf8: *const c_char,
        ctx: *mut c_void,
        cb: EvalCallback,
    );
    fn keyline_wkwebview_snapshot_png(
        wk_webview: *mut c_void,
        ctx: *mut c_void,
        cb: SnapshotCallback,
    );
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
        Err("内置浏览器未能生成截图。".into())
    };
    let _ = tx.try_send(outcome);
}

pub(crate) fn is_url_safe(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("网页地址不能为空。".into());
    }
    if trimmed == "about:blank" {
        return Url::parse("about:blank").map_err(|e| e.to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| format!("无效的网页地址：{trimmed}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(format!(
            "出于安全限制，内置受控浏览器仅允许访问 http:// 或 https:// 页面（收到 {other}:）。"
        )),
    }
}

fn run_on_main_sync<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = bounded::<Result<T, String>>(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.try_send(f(&handle));
    })
    .map_err(|e| format!("无法调度主线程窗口操作：{e}"))?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|err| match err {
            RecvTimeoutError::Timeout => "主线程窗口操作超时。".to_owned(),
            RecvTimeoutError::Disconnected => "主线程窗口操作已中断。".to_owned(),
        })?
}

fn focus_window_main(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    let _ = window.show();
    #[cfg(target_os = "macos")]
    {
        if crate::platform::focus_interactive_window(window).is_err() {
            let _ = window.set_focus();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window.set_focus();
    }
}

fn build_hud_window_main(app: &AppHandle) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(
        app,
        CONTROLLED_BROWSER_HUD_LABEL,
        WebviewUrl::default(),
    )
    .title("Keyline 受控浏览器")
    .inner_size(560.0, 740.0)
    .min_inner_size(440.0, 520.0)
    .center()
    .visible(false)
    .focused(false)
    .disable_drag_drop_handler();

    #[cfg(target_os = "macos")]
    {
        let window = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0))
            .transparent(false)
            .build()
            .map_err(|e| format!("无法创建受控浏览器控制窗：{e}"))?;
        if let Err(err) = crate::platform::configure_workspace_glass(&window) {
            let _ = window.destroy();
            return Err(format!("无法配置受控浏览器窗口样式：{err}"));
        }
        Ok(window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder
            .build()
            .map_err(|e| format!("无法创建受控浏览器控制窗：{e}"))
    }
}

pub(crate) fn open_hud_window(app: &AppHandle) -> Result<(), String> {
    run_on_main_sync(app, |handle| {
        let window = match handle.get_webview_window(CONTROLLED_BROWSER_HUD_LABEL) {
            Some(existing) => existing,
            None => build_hud_window_main(handle)?,
        };
        focus_window_main(&window);
        Ok(())
    })
}

fn build_page_window_main(
    app: &AppHandle,
    url: Url,
    visible: bool,
) -> Result<WebviewWindow, String> {
    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(
        app,
        CONTROLLED_BROWSER_PAGE_LABEL,
        WebviewUrl::External(url),
    )
    .title("Keyline 内置浏览窗口")
    .inner_size(1160.0, 820.0)
    .min_inner_size(640.0, 480.0)
    .center()
    .visible(visible)
    .focused(visible);

    #[cfg(target_os = "windows")]
    {
        if let Ok(data_dir) = app.path().app_data_dir() {
            let profile_dir = data_dir.join("agent").join("webview-profile");
            let _ = std::fs::create_dir_all(&profile_dir);
            builder = builder.data_directory(profile_dir);
        }
    }

    let window = builder
        .build()
        .map_err(|e| format!("无法打开 Keyline 内置浏览窗口：{e}"))?;
    if visible {
        focus_window_main(&window);
    }
    Ok(window)
}

pub(crate) fn webview_eval(app: &AppHandle, script: &str) -> Result<Value, String> {
    let window = app
        .get_webview_window(CONTROLLED_BROWSER_PAGE_LABEL)
        .ok_or_else(|| "Keyline 内置浏览窗口尚未打开，请先调用 browser_open。".to_owned())?;

    #[cfg(target_os = "macos")]
    {
        let c_script = CString::new(script)
            .map_err(|_| "脚本内容包含无效的 NUL 字符。".to_owned())?;
        let (tx, rx) = bounded::<Result<Value, String>>(1);
        window
            .with_webview(move |wv| {
                let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
                unsafe {
                    keyline_wkwebview_eval(wv.inner(), c_script.as_ptr(), ctx, eval_trampoline);
                }
            })
            .map_err(|e| format!("无法访问内置浏览窗口 WebView：{e}"))?;
        let result = rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|err| match err {
                RecvTimeoutError::Timeout => "内置浏览窗口脚本执行超时（10 秒）。".to_owned(),
                RecvTimeoutError::Disconnected => "内置浏览窗口脚本执行通道已断开。".to_owned(),
            })??;
        Ok(json!({ "result": result }))
    }

    #[cfg(not(target_os = "macos"))]
    {
        window
            .eval(script)
            .map_err(|e| format!("无法在内置浏览窗口中执行脚本：{e}"))?;
        Ok(json!({
            "result": null,
            "fallback": true,
            "note": "当前平台内置 WebView 仅支持单向执行脚本，建议在设置中选择 Chrome/Edge (CDP) 以获得完整双向 DOM 采集。"
        }))
    }
}

pub(crate) fn webview_screenshot(app: &AppHandle) -> Result<Value, String> {
    let window = app
        .get_webview_window(CONTROLLED_BROWSER_PAGE_LABEL)
        .ok_or_else(|| "Keyline 内置浏览窗口尚未打开。".to_owned())?;

    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = bounded::<Result<Vec<u8>, String>>(1);
        window
            .with_webview(move |wv| {
                let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
                unsafe {
                    keyline_wkwebview_snapshot_png(wv.inner(), ctx, snapshot_trampoline);
                }
            })
            .map_err(|e| format!("无法访问内置浏览窗口 WebView：{e}"))?;
        let bytes = rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|err| match err {
                RecvTimeoutError::Timeout => "内置浏览窗口截图超时（10 秒）。".to_owned(),
                RecvTimeoutError::Disconnected => "内置浏览窗口截图通道已断开。".to_owned(),
            })??;
        Ok(json!({
            "base64": STANDARD.encode(&bytes),
            "mimeType": "image/png"
        }))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Err("当前平台暂不支持内置 WebView 原生截图，请切换至托管 Chrome/Edge (CDP)。".into())
    }
}

fn read_webview_location(app: &AppHandle, fallback_url: &str) -> (String, String) {
    let url = app
        .get_webview_window(CONTROLLED_BROWSER_PAGE_LABEL)
        .and_then(|w| w.url().ok())
        .map(|u| u.to_string())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| fallback_url.to_owned());
    #[cfg(target_os = "macos")]
    {
        if let Ok(val) = webview_eval(
            app,
            "(() => JSON.stringify({ url: String(location.href || ''), title: String(document.title || '') }))()",
        ) {
            if let Some(raw) = val.get("result").and_then(Value::as_str) {
                if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
                    let eval_url = parsed
                        .get("url")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&url)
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
    (url, String::new())
}

fn wait_for_webview_settle(app: &AppHandle, max_wait: Duration) {
    thread::sleep(Duration::from_millis(320));
    #[cfg(target_os = "macos")]
    {
        let deadline = Instant::now() + max_wait;
        while Instant::now() < deadline {
            if let Ok(val) = webview_eval(app, "document.readyState") {
                if let Some(state) = val.get("result").and_then(Value::as_str) {
                    if state == "complete" || state == "interactive" {
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(180));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, max_wait);
}

pub(crate) fn webview_open(app: &AppHandle, raw_url: &str, visible: bool) -> Result<Value, String> {
    let parsed_url = is_url_safe(raw_url)?;
    let url_str = parsed_url.to_string();
    let target_url = parsed_url.clone();

    run_on_main_sync(app, move |handle| {
        if let Some(existing) = handle.get_webview_window(CONTROLLED_BROWSER_PAGE_LABEL) {
            existing
                .navigate(target_url)
                .map_err(|e| format!("内置浏览窗口导航失败：{e}"))?;
            if visible {
                focus_window_main(&existing);
            }
            Ok(())
        } else {
            let _ = build_page_window_main(handle, target_url, visible)?;
            Ok(())
        }
    })?;

    wait_for_webview_settle(app, Duration::from_secs(5));
    let (final_url, title) = read_webview_location(app, &url_str);
    Ok(json!({
        "url": final_url,
        "title": title,
    }))
}

pub(crate) fn webview_navigate(
    app: &AppHandle,
    action: &str,
    url: Option<&str>,
) -> Result<Value, String> {
    match action {
        "url" => webview_open(app, url.unwrap_or_default(), true),
        "back" | "forward" | "reload" => {
            let script = match action {
                "back" => "window.history.back(); 'ok'",
                "forward" => "window.history.forward(); 'ok'",
                _ => "window.location.reload(); 'ok'",
            };
            let _ = webview_eval(app, script)?;
            wait_for_webview_settle(app, Duration::from_secs(3));
            let (final_url, title) = read_webview_location(app, "");
            Ok(json!({
                "url": final_url,
                "title": title,
            }))
        }
        other => Err(format!("不支持的导航动作：{other}")),
    }
}

pub(crate) fn webview_focus(app: &AppHandle) -> Result<Value, String> {
    run_on_main_sync(app, |handle| {
        let Some(window) = handle.get_webview_window(CONTROLLED_BROWSER_PAGE_LABEL) else {
            return Err("Keyline 内置浏览窗口尚未打开。".into());
        };
        focus_window_main(&window);
        Ok(json!({ "ok": true }))
    })
}

pub(crate) fn webview_close(app: &AppHandle) -> Result<Value, String> {
    run_on_main_sync(app, |handle| {
        if let Some(window) = handle.get_webview_window(CONTROLLED_BROWSER_PAGE_LABEL) {
            let _ = window.close();
        }
        Ok(json!({ "ok": true }))
    })
}

#[tauri::command]
pub(crate) async fn browser_open_hud(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_hud_window(&app))
        .await
        .map_err(|e| format!("无法打开受控浏览器窗口：{e}"))?
}

#[tauri::command]
pub(crate) async fn browser_focus_webview(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || webview_focus(&app).map(|_| ()))
        .await
        .map_err(|e| format!("无法切换至内置浏览窗口：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::is_url_safe;

    #[test]
    fn validates_safe_browser_urls() {
        assert!(is_url_safe("https://example.com/login?next=/dashboard").is_ok());
        assert!(is_url_safe("http://127.0.0.1:8080/app").is_ok());
        assert!(is_url_safe("about:blank").is_ok());
        assert!(is_url_safe("file:///etc/passwd").is_err());
        assert!(is_url_safe("javascript:alert(1)").is_err());
        assert!(is_url_safe("data:text/html,<h1>x</h1>").is_err());
        assert!(is_url_safe("").is_err());
    }
}
