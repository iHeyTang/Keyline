use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use crossbeam_channel::{bounded, RecvTimeoutError};
use serde_json::{json, Value};
use tauri::{
    webview::PageLoadEvent, AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};
use windows_sys::Win32::{
    Foundation::POINT,
    Graphics::Gdi::ClientToScreen,
    UI::WindowsAndMessaging::{
        SetWindowLongPtrW, SetWindowPos, GWLP_HWNDPARENT, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
        SWP_NOZORDER, SWP_SHOWWINDOW,
    },
};

use crate::platform::{browser_tab_window_label, sanitize_browser_profile_id};

#[derive(Clone)]
struct WinTabRecord {
    tab_id: String,
    window_label: String,
}

use std::sync::atomic::{AtomicIsize, Ordering};
static VISIBLE_HWND: AtomicIsize = AtomicIsize::new(0);

pub(crate) fn dispatch_press_hit(point: POINT) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
    let hwnd = VISIBLE_HWND.load(Ordering::Relaxed);
    hwnd != 0 && unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) as isize } == hwnd
}

static WIN_TABS: OnceLock<Mutex<HashMap<String, WinTabRecord>>> = OnceLock::new();

fn tabs_map() -> &'static Mutex<HashMap<String, WinTabRecord>> {
    WIN_TABS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn profile_data_directory(app: &AppHandle, profile_id: &str) -> Option<PathBuf> {
    let clean = sanitize_browser_profile_id(profile_id);
    if clean.is_empty() || clean == "default" {
        return None;
    }
    app.path()
        .app_data_dir()
        .ok()
        .map(|base| base.join("browser-profiles").join(clean))
}

fn attach_owner_to_workspace(app: &AppHandle, child: &tauri::WebviewWindow) {
    let Some(parent) = app.get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL) else {
        return;
    };
    if let (Ok(parent_hwnd), Ok(child_hwnd)) = (parent.hwnd(), child.hwnd()) {
        unsafe {
            SetWindowLongPtrW(child_hwnd.0, GWLP_HWNDPARENT, parent_hwnd.0 as isize);
        }
    }
}

// The callback is bound to this WebView2 instance. Page messages never
// supply a tab ID or invoke a workspace command.
fn observe_preview(win: &tauri::WebviewWindow, tab_id: String) {
    use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};

    let _ = win.with_webview(move |view| unsafe {
        let Ok(webview) = view.controller().CoreWebView2() else { return };
        let kept = std::cell::Cell::new(false);
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            if kept.get() {
                return Ok(());
            }
            let Some(args) = args else { return Ok(()) };
            let mut raw = Default::default();
            args.WebMessageAsJson(&mut raw)?;
            if take_pwstr(raw) == r#"{"keylineKeepTab":true}"# {
                kept.set(true);
                crate::browser::emit_native_event(
                    json!({"type": "user_interact", "tabId": tab_id}).to_string(),
                );
            }
            Ok(())
        }));
        let mut token = 0;
        let _ = webview.add_WebMessageReceived(&handler, &mut token);
    });
}

pub(crate) fn tab_create(
    app: &AppHandle,
    tab_id: &str,
    url: Url,
    profile_id: Option<&str>,
    preview: bool,
) -> Result<(), String> {
    let label = browser_tab_window_label(tab_id);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.navigate(url);
        return Ok(());
    }

    let raw_profile = profile_id.unwrap_or("default").trim();
    let is_ephemeral = raw_profile.eq_ignore_ascii_case("ephemeral")
        || raw_profile.eq_ignore_ascii_case("incognito");
    let data_dir = if is_ephemeral {
        None
    } else {
        profile_data_directory(app, raw_profile)
    };
    if let Some(ref dir) = data_dir {
        let _ = std::fs::create_dir_all(dir);
    }

    let tab_id_owned = tab_id.to_owned();
    let app_clone = app.clone();
    let label_clone = label.clone();

    let (tx, rx) = bounded::<Result<(), String>>(1);
    app.run_on_main_thread(move || {
        let tab_for_load = tab_id_owned.clone();
        let mut builder = WebviewWindowBuilder::new(&app_clone, &label_clone, WebviewUrl::External(url))
            .title("Keyline Browser Tab")
            .decorations(false)
            .shadow(false)
            .skip_taskbar(true)
            .visible(false)
            .resizable(false)
            .on_page_load(move |win, payload| {
                let is_loading = matches!(payload.event(), PageLoadEvent::Started);
                let title = win.title().unwrap_or_default();
                let ev = json!({
                    "type": "meta",
                    "tabId": tab_for_load,
                    "url": payload.url().as_str(),
                    "title": title,
                    "isLoading": is_loading,
                    "progress": if is_loading { 0.35 } else { 1.0 },
                    "canGoBack": true,
                    "canGoForward": false,
                });
                crate::browser::emit_native_event(ev.to_string());
            });

        if preview {
            // Notify once. Keep a local flag as a fallback if a click and a
            // replacement race while the host is processing the message.
            builder = builder.initialization_script(r#"
                (() => {
                    let used = false;
                    Object.defineProperty(window, "__keylinePreviewUsed", { get: () => used });
                    const keep = event => {
                        if (used || !event.isTrusted) return;
                        if (event.type === "keydown" && ["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
                        used = true;
                        window.chrome.webview.postMessage({ keylineKeepTab: true });
                    };
                    for (const type of ["pointerdown", "wheel", "keydown", "beforeinput", "input",
                                        "change", "compositionstart", "drop"]) {
                        window.addEventListener(type, keep, { capture: true, passive: true });
                    }
                })();
            "#);
        }
        if is_ephemeral {
            builder = builder.incognito(true);
        } else if let Some(dir) = data_dir {
            builder = builder.data_directory(dir);
        }

        let outcome = builder
            .build()
            .map(|win| {
                if preview {
                    observe_preview(&win, tab_id_owned.clone());
                }
                attach_owner_to_workspace(&app_clone, &win);
                if let Ok(mut map) = tabs_map().lock() {
                    map.insert(
                        tab_id_owned.clone(),
                        WinTabRecord {
                            tab_id: tab_id_owned,
                            window_label: label_clone,
                        },
                    );
                }
            })
            .map_err(|err| {
                if crate::i18n::is_en() {
                    format!("Failed to create Windows WebView2 tab: {err}")
                } else {
                    format!("创建 Windows WebView2 页签失败：{err}")
                }
            });
        let _ = tx.try_send(outcome);
    })
    .map_err(|err| {
        if crate::i18n::is_en() {
            format!("Unable to create Windows browser tab on main thread: {err}")
        } else {
            format!("无法在主线程创建 Windows 浏览器页签：{err}")
        }
    })?;

    rx.recv_timeout(Duration::from_secs(8)).map_err(|_| {
        crate::i18n::tr(
            "创建 Windows WebView2 页签超时。",
            "Timed out creating Windows WebView2 tab.",
        )
        .to_owned()
    })?
}

fn find_tab_window(app: &AppHandle, tab_id: &str) -> Result<tauri::WebviewWindow, String> {
    let label = tabs_map()
        .lock()
        .ok()
        .and_then(|map| map.get(tab_id).map(|rec| rec.window_label.clone()))
        .unwrap_or_else(|| browser_tab_window_label(tab_id));
    app.get_webview_window(&label).ok_or_else(|| {
        if crate::i18n::is_en() {
            format!("Windows browser tab not found: {tab_id}")
        } else {
            format!("找不到 Windows 浏览器页签：{tab_id}")
        }
    })
}

pub(crate) fn tab_navigate(
    app: &AppHandle,
    tab_id: &str,
    action: &str,
    url: Option<&str>,
) -> Result<(), String> {
    let win = find_tab_window(app, tab_id)?;
    match action {
        "url" => {
            let parsed = crate::browser::is_url_safe(url.unwrap_or_default())?;
            win.navigate(parsed).map_err(|err| {
                if crate::i18n::is_en() {
                    format!("Windows WebView2 navigation failed: {err}")
                } else {
                    format!("Windows WebView2 导航失败：{err}")
                }
            })?;
        }
        "back" => {
            let _ = win.eval("history.back()");
        }
        "forward" => {
            let _ = win.eval("history.forward()");
        }
        "reload" => {
            let _ = win.eval("location.reload()");
        }
        "stop" => {
            let _ = win.eval("window.stop()");
        }
        other => {
            return Err(if crate::i18n::is_en() {
                format!("Unsupported browser navigation action: {other}")
            } else {
                format!("不支持的浏览器导航动作：{other}")
            });
        }
    }
    Ok(())
}

pub(crate) fn tab_close(app: &AppHandle, tab_id: &str) {
    let record = tabs_map()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(tab_id));
    let label = record
        .map(|r| r.window_label)
        .unwrap_or_else(|| browser_tab_window_label(tab_id));
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.close();
    }
}

pub(crate) fn tab_close_all(app: &AppHandle) {
    let records: Vec<WinTabRecord> = tabs_map()
        .lock()
        .ok()
        .map(|mut map| map.drain().map(|(_, v)| v).collect())
        .unwrap_or_default();
    for rec in records {
        if let Some(win) = app.get_webview_window(&rec.window_label) {
            let _ = win.close();
        }
    }
}

pub(crate) fn tab_eval(app: &AppHandle, tab_id: &str, script: &str, timeout: Duration) -> Result<Value, String> {
    let win = find_tab_window(app, tab_id)?;
    // Wrap script in an IIFE so uncaught errors and non-string primitives serialize deterministically.
    let wrapped = format!(
        "(() => {{ try {{ const __r = (function() {{ return ({script}); }})(); return JSON.stringify({{ ok: true, value: __r === undefined ? null : __r }}); }} catch (__e) {{ return JSON.stringify({{ ok: false, error: String(__e && __e.message ? __e.message : __e) }}); }} }})()"
    );
    let (tx, rx) = bounded::<Result<Value, String>>(1);
    win.eval_with_callback(wrapped, move |raw_json| {
        // WebView2 returns a JSON-encoded string when the script evaluates to a string.
        let inner = serde_json::from_str::<String>(&raw_json).unwrap_or(raw_json);
        let parsed = match serde_json::from_str::<Value>(&inner) {
            Ok(Value::Object(mut obj)) if obj.contains_key("ok") => {
                if obj.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(obj.remove("value").unwrap_or(Value::Null))
                } else {
                    Err(obj
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            crate::i18n::tr("WebView2 脚本执行失败", "WebView2 script execution failed")
                        })
                        .to_owned())
                }
            }
            Ok(other) => Ok(other),
            Err(_) => Ok(Value::String(inner)),
        };
        let _ = tx.try_send(parsed);
    })
    .map_err(|err| {
        if crate::i18n::is_en() {
            format!("Failed to invoke Windows WebView2 script: {err}")
        } else {
            format!("调用 Windows WebView2 脚本失败：{err}")
        }
    })?;

    let result = rx
        .recv_timeout(timeout)
        .map_err(|err| match err {
            RecvTimeoutError::Timeout => crate::i18n::tr(
                "Windows 内置浏览器脚本执行超时（10 秒）。",
                "Windows built-in browser script execution timed out (10s).",
            )
            .to_owned(),
            RecvTimeoutError::Disconnected => crate::i18n::tr(
                "Windows 内置浏览器脚本通道已断开。",
                "Windows built-in browser script channel disconnected.",
            )
            .to_owned(),
        })??;
    Ok(json!({ "result": result }))
}

pub(crate) fn dispatch_hit(app: &AppHandle, x: f64, y: f64) -> Option<(String, f64, f64)> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
    let root = unsafe { GetAncestor(WindowFromPoint(POINT { x: x as i32, y: y as i32 }), GA_ROOT) };
    if root.is_null() { return None; }
    let tabs: Vec<_> = tabs_map().lock().ok()?.values().cloned().collect();
    tabs.into_iter().find_map(|tab| {
        let win = app.get_webview_window(&tab.window_label)?;
        if win.hwnd().ok()?.0 != root || !win.is_visible().ok()? { return None; }
        let origin = win.inner_position().ok()?;
        let size = win.inner_size().ok()?;
        let u = (x - f64::from(origin.x)) / f64::from(size.width);
        let v = (y - f64::from(origin.y)) / f64::from(size.height);
        ((0.0..1.0).contains(&u) && (0.0..1.0).contains(&v)).then_some((tab.tab_id, u, v))
    })
}

pub(crate) fn tab_screenshot(app: &AppHandle, tab_id: &str) -> Result<Value, String> {
    let win = find_tab_window(app, tab_id)?;
    let hwnd = win
        .hwnd()
        .map_err(|err| {
            if crate::i18n::is_en() {
                format!("Failed to get Windows browser tab handle: {err}")
            } else {
                format!("获取 Windows 浏览器页签句柄失败：{err}")
            }
        })?
        .0;
    let png_bytes = super::screenshot::capture_window_rect_png(hwnd)?;
    Ok(json!({
        "base64": BASE64_STANDARD.encode(&png_bytes),
        "mimeType": "image/png"
    }))
}

pub(crate) fn sync_viewport(
    app: &AppHandle,
    visible: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    active_tab_id: Option<&str>,
) -> Result<(), String> {
    let Some(parent) = app.get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL) else {
        return Ok(());
    };
    let parent_hwnd = parent
        .hwnd()
        .map_err(|err| {
            if crate::i18n::is_en() {
                format!("Unable to get main Workspace window handle: {err}")
            } else {
                format!("无法获取主工作台窗口句柄：{err}")
            }
        })?
        .0;
    let scale = parent.scale_factor().unwrap_or(1.0).max(0.5);
    let mut origin = POINT {
        x: (x * scale).round() as i32,
        y: (y * scale).round() as i32,
    };
    unsafe {
        ClientToScreen(parent_hwnd, &mut origin);
    }
    let phys_w = (width * scale).round().max(1.0) as i32;
    let phys_h = (height * scale).round().max(1.0) as i32;
    let active_clean = active_tab_id.map(str::trim).filter(|s| !s.is_empty());
    VISIBLE_HWND.store(0, Ordering::Relaxed);

    let records: Vec<WinTabRecord> = tabs_map()
        .lock()
        .ok()
        .map(|map| map.values().cloned().collect())
        .unwrap_or_default();

    for rec in records {
        let Some(tab_win) = app.get_webview_window(&rec.window_label) else {
            continue;
        };
        let is_target = visible && active_clean == Some(rec.tab_id.as_str()) && width > 2.0 && height > 2.0;
        if is_target {
            attach_owner_to_workspace(app, &tab_win);
            if let Ok(child_hwnd) = tab_win.hwnd() {
                VISIBLE_HWND.store(child_hwnd.0 as isize, Ordering::Relaxed);
                unsafe {
                    SetWindowPos(
                        child_hwnd.0,
                        std::ptr::null_mut(),
                        origin.x,
                        origin.y,
                        phys_w,
                        phys_h,
                        SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER | SWP_SHOWWINDOW,
                    );
                }
            }
            let _ = tab_win.show();
        } else {
            let _ = tab_win.hide();
        }
    }
    Ok(())
}
