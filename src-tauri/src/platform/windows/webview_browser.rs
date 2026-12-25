use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicIsize, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use crossbeam_channel::{bounded, RecvTimeoutError};
use serde_json::{json, Value};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, Url, WebviewUrl,
};
use webview2_com::{
    take_pwstr, AcceleratorKeyPressedEventHandler, CapturePreviewCompletedHandler,
    DocumentTitleChangedEventHandler, FaviconChangedEventHandler, GetFaviconCompletedHandler,
    HistoryChangedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2_15, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
        COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
        COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
    },
    SourceChangedEventHandler, WebMessageReceivedEventHandler,
};
use windows_sys::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::ClientToScreen,
    UI::WindowsAndMessaging::{
        GetClientRect, IsIconic, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, GWLP_HWNDPARENT,
        SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER,
        SWP_SHOWWINDOW,
    },
};
use windows_webview::{
    core::Interface,
    Win32::{
        System::Com::{IStream, STREAM_SEEK_END, STREAM_SEEK_SET},
        UI::Shell::SHCreateMemStream,
    },
};

use crate::browser::viewport::Viewport;
use crate::browser::WinBrowserAccelerator;
use crate::platform::{browser_tab_window_label, sanitize_browser_profile_id};

const MAX_FAVICON_STREAM_BYTES: u64 = 512 * 1024;
const MAX_PREVIEW_STREAM_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone)]
struct WinTabRecord {
    tab_id: String,
    window_label: String,
}

static VISIBLE_HWND: AtomicIsize = AtomicIsize::new(0);

pub(crate) fn dispatch_press_hit(point: POINT) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
    let hwnd = VISIBLE_HWND.load(Ordering::Relaxed);
    hwnd != 0 && unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) as isize } == hwnd
}

static WIN_TABS: OnceLock<Mutex<HashMap<String, WinTabRecord>>> = OnceLock::new();
static TAB_DESTROYED: Condvar = Condvar::new();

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

// Only accept the marker installed for this WebView2 instance. The page
// cannot choose another tab or dispatch a workspace command.
fn observe_interaction(win: &tauri::WebviewWindow, tab_id: String, marker: String) {
    let _ = win.with_webview(move |view| unsafe {
        let Ok(webview) = view.controller().CoreWebView2() else {
            return;
        };
        let expected = json!({ "keylineKeepTab": marker }).to_string();
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut raw = Default::default();
            args.WebMessageAsJson(&mut raw)?;
            if take_pwstr(raw) == expected {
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

// Each event carries a complete snapshot: the sidecar coalesces metadata per tab.
// HistoryChanged also fires for in-document navigation, without a page load.
fn emit_tab_meta(core: &ICoreWebView2, tab_id: &str, loading: bool) {
    let mut back = Default::default();
    let mut forward = Default::default();
    let mut source = Default::default();
    let mut title = Default::default();
    unsafe {
        if core.Source(&mut source).is_err() {
            return;
        }
        let url = take_pwstr(source);
        let title = core
            .DocumentTitle(&mut title)
            .ok()
            .map(|_| take_pwstr(title));
        let mut meta = json!({
            "type": "meta", "tabId": tab_id, "url": url, "title": title,
            "isLoading": loading, "progress": if loading { 0.35 } else { 1.0 },
        });
        if core.CanGoBack(&mut back).is_ok() {
            meta["canGoBack"] = json!(back.as_bool());
        }
        if core.CanGoForward(&mut forward).is_ok() {
            meta["canGoForward"] = json!(forward.as_bool());
        }
        crate::browser::emit_native_event(meta.to_string());
    }
}

fn capture_tab_favicon(
    core: &ICoreWebView2,
    app: AppHandle,
    last_favicon: Arc<Mutex<Option<(String, String)>>>,
) {
    unsafe {
        let mut source = Default::default();
        if core.Source(&mut source).is_err() {
            return;
        }
        let page_url = take_pwstr(source);
        if !(page_url.starts_with("http://") || page_url.starts_with("https://")) {
            return;
        }
        let Ok(core15) = core.cast::<ICoreWebView2_15>() else {
            return;
        };
        let mut uri_raw = Default::default();
        let favicon_uri = core15
            .FaviconUri(&mut uri_raw)
            .ok()
            .map(|_| take_pwstr(uri_raw))
            .unwrap_or_default();
        if favicon_uri.trim().is_empty() {
            return;
        }
        let key = (page_url.clone(), favicon_uri);
        {
            let mut guard = last_favicon.lock().unwrap_or_else(|e| e.into_inner());
            if guard.as_ref() == Some(&key) {
                return;
            }
            *guard = Some(key);
        }
        let handler = GetFaviconCompletedHandler::create(Box::new(move |status, stream| {
            if status.is_ok() {
                if let Some(stream) = stream {
                    if let Ok(png_bytes) = read_png_stream(&stream, MAX_FAVICON_STREAM_BYTES) {
                        crate::browser_favicons::ingest_native_favicon_png(
                            &app,
                            page_url.clone(),
                            png_bytes,
                        );
                    }
                }
            }
            Ok(())
        }));
        let _ = core15.GetFavicon(COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG, &handler);
    }
}

fn observe_navigation(
    win: &tauri::WebviewWindow,
    app: AppHandle,
    tab_id: String,
    loading: Arc<AtomicBool>,
    last_favicon: Arc<Mutex<Option<(String, String)>>>,
) {
    let _ = win.with_webview(move |view| unsafe {
        let Ok(core) = view.controller().CoreWebView2() else {
            return;
        };
        let mut token = 0;
        let shortcut_tab = tab_id.clone();
        let _ = view.controller().add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |sender, args| {
                use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                    GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
                };
                let Some(args) = args else { return Ok(()) };
                let mut kind = Default::default();
                args.KeyEventKind(&mut kind)?;
                if !matches!(
                    kind,
                    COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                        | COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                ) {
                    return Ok(());
                }
                let ctrl = GetKeyState(VK_CONTROL.into()) < 0;
                let shift = GetKeyState(VK_SHIFT.into()) < 0;
                let alt = GetKeyState(VK_MENU.into()) < 0;
                let mut vk = 0;
                args.VirtualKey(&mut vk)?;
                let Some(action) =
                    crate::browser::classify_windows_browser_accelerator(vk as u16, ctrl, shift, alt)
                else {
                    return Ok(());
                };
                args.SetHandled(true)?;
                match action {
                    WinBrowserAccelerator::ForwardToHost(key) => {
                        crate::browser::emit_native_event(
                            json!({
                                "type": "shortcut", "tabId": shortcut_tab, "key": key,
                            })
                            .to_string(),
                        );
                    }
                    WinBrowserAccelerator::Reload => {
                        if let Some(ctrl_view) = sender {
                            if let Ok(core) = ctrl_view.CoreWebView2() {
                                let _ = core.Reload();
                            }
                        }
                        crate::browser::emit_native_event(
                            json!({"type": "user_edit", "tabId": shortcut_tab}).to_string(),
                        );
                    }
                    WinBrowserAccelerator::Back => {
                        if let Some(ctrl_view) = sender {
                            if let Ok(core) = ctrl_view.CoreWebView2() {
                                let mut can_back = Default::default();
                                if core.CanGoBack(&mut can_back).is_ok() && can_back.as_bool() {
                                    let _ = core.GoBack();
                                    crate::browser::emit_native_event(
                                        json!({"type": "user_edit", "tabId": shortcut_tab})
                                            .to_string(),
                                    );
                                }
                            }
                        }
                    }
                    WinBrowserAccelerator::Forward => {
                        if let Some(ctrl_view) = sender {
                            if let Ok(core) = ctrl_view.CoreWebView2() {
                                let mut can_forward = Default::default();
                                if core.CanGoForward(&mut can_forward).is_ok()
                                    && can_forward.as_bool()
                                {
                                    let _ = core.GoForward();
                                    crate::browser::emit_native_event(
                                        json!({"type": "user_edit", "tabId": shortcut_tab})
                                            .to_string(),
                                    );
                                }
                            }
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        );
        let update = move |sender: Option<ICoreWebView2>| {
            if let Some(sender) = sender {
                emit_tab_meta(&sender, &tab_id, loading.load(Ordering::Relaxed));
            }
            Ok(())
        };
        let on_history = update.clone();
        let on_source = update.clone();
        let _ = core.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |sender, _| on_history(sender))),
            &mut token,
        );
        let _ = core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |sender, _| on_source(sender))),
            &mut token,
        );
        let _ = core.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |sender, _| update(sender))),
            &mut token,
        );
        if let Ok(core15) = core.cast::<ICoreWebView2_15>() {
            let app_for_favicon = app.clone();
            let last_for_favicon = Arc::clone(&last_favicon);
            let _ = core15.add_FaviconChanged(
                &FaviconChangedEventHandler::create(Box::new(move |sender, _| {
                    if let Some(sender) = sender {
                        capture_tab_favicon(
                            &sender,
                            app_for_favicon.clone(),
                            Arc::clone(&last_for_favicon),
                        );
                    }
                    Ok(())
                })),
                &mut token,
            );
        }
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
        return existing.navigate(url).map_err(|e| e.to_string());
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

    let (tx, rx) = bounded::<Result<(), String>>(1);
    let deadline = Instant::now() + Duration::from_secs(8);
    app.run_on_main_thread(move || {
        if Instant::now() >= deadline {
            return;
        }
        let tab_for_load = tab_id_owned.clone();
        let tab_for_popup = tab_id_owned.clone();
        let loading = Arc::new(AtomicBool::new(true));
        let load_state = loading.clone();
        let last_favicon = Arc::new(Mutex::new(None::<(String, String)>));
        let last_favicon_for_load = Arc::clone(&last_favicon);
        let app_for_load = app_clone.clone();
        let mut builder = crate::platform::webview_window(&app_clone, &label, WebviewUrl::External(url))
            .title("Keyline Browser Tab")
            .decorations(false)
            .shadow(false)
            .skip_taskbar(true)
            .visible(false)
            .focused(false)
            .resizable(false)
            .on_navigation(|url| crate::browser::is_url_safe(url.as_str()).is_ok())
            .on_new_window(move |url, _| {
                if matches!(url.scheme(), "http" | "https") {
                    crate::browser::emit_native_event(json!({
                        "type": "new_tab", "parentTabId": tab_for_popup, "url": url.as_str(),
                    }).to_string());
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |win, payload| {
                let is_loading = matches!(payload.event(), PageLoadEvent::Started);
                load_state.store(is_loading, Ordering::Relaxed);
                let tab = tab_for_load.clone();
                let app_for_page = app_for_load.clone();
                let last_for_page = Arc::clone(&last_favicon_for_load);
                let _ = win.with_webview(move |view| unsafe {
                    if let Ok(core) = view.controller().CoreWebView2() {
                        emit_tab_meta(&core, &tab, is_loading);
                        if !is_loading {
                            capture_tab_favicon(&core, app_for_page, last_for_page);
                        }
                    }
                });
            });

        // Keep the preview flag for reuse races. Ordinary tabs must also
        // report fresh gestures after the user hands control back. A scripted
        // click can fire trusted input/change events on form controls.
        let marker = uuid::Uuid::new_v4().to_string();
        builder = builder.initialization_script(r#"
                (() => {
                    const preview = __PREVIEW__;
                    const post = window.chrome.webview.postMessage.bind(window.chrome.webview);
                    let used = false;
                    let lastWheel = -Infinity;
                    if (preview) Object.defineProperty(window, "__keylinePreviewUsed", { get: () => used });
                    const keep = event => {
                        if ((preview && used) || !event.isTrusted) return;
                        if (event.type === "keydown" && ["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
                        if (event.type === "wheel") {
                            if (event.timeStamp - lastWheel < 300) return;
                            lastWheel = event.timeStamp;
                        }
                        used = true;
                        post({ keylineKeepTab: "__MARKER__" });
                    };
                    const types = ["pointerdown", "wheel", "keydown", "compositionstart", "drop"];
                    if (preview) types.push("beforeinput", "input", "change");
                    for (const type of types) {
                        window.addEventListener(type, keep, { capture: true, passive: true });
                    }
                })();
            "#.replace("__PREVIEW__", if preview { "true" } else { "false" })
              .replace("__MARKER__", &marker));
        if is_ephemeral {
            builder = builder.incognito(true);
        } else if let Some(dir) = data_dir {
            builder = builder.data_directory(dir);
        }

        let outcome = builder
            .build()
            .map(|win| {
                observe_navigation(
                    &win,
                    app_clone.clone(),
                    tab_id_owned.clone(),
                    loading,
                    last_favicon,
                );
                observe_interaction(&win, tab_id_owned.clone(), marker);
                attach_owner_to_workspace(&app_clone, &win);
                let hwnd = win.hwnd().ok().map(|handle| handle.0 as isize);
                let destroyed_tab = tab_id_owned.clone();
                win.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        if let Some(hwnd) = hwnd {
                            let _ = VISIBLE_HWND.compare_exchange(hwnd, 0, Ordering::Relaxed, Ordering::Relaxed);
                        }
                        tabs_map().lock().unwrap_or_else(|e| e.into_inner()).remove(&destroyed_tab);
                        TAB_DESTROYED.notify_all();
                    }
                });
                tabs_map().lock().unwrap_or_else(|e| e.into_inner()).insert(
                    tab_id_owned.clone(),
                    WinTabRecord {
                        tab_id: tab_id_owned,
                        window_label: label,
                    },
                );
                refresh_viewport(&app_clone);
                win
            })
            .map_err(|err| {
                if crate::i18n::is_en() {
                    format!("Failed to create Windows WebView2 tab: {err}")
                } else {
                    format!("创建 Windows WebView2 页签失败：{err}")
                }
            });
        // A slow WebView2 build can finish after the host worker timed out
        // and already tried to close the then-missing tab.
        match outcome {
            Ok(win) if tx.try_send(Ok(())).is_err() => {
                let _ = win.close();
            }
            Ok(_) => {}
            Err(err) => {
                let _ = tx.try_send(Err(err));
            }
        }
    })
    .map_err(|err| {
        if crate::i18n::is_en() {
            format!("Unable to create Windows browser tab on main thread: {err}")
        } else {
            format!("无法在主线程创建 Windows 浏览器页签：{err}")
        }
    })?;

    rx.recv_deadline(deadline).map_err(|_| {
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
        "back" | "forward" | "reload" | "stop" => {
            let (tx, rx) = bounded(1);
            let action = action.to_owned();
            win.with_webview(move |view| unsafe {
                let result =
                    view.controller()
                        .CoreWebView2()
                        .and_then(|core| match action.as_str() {
                            "back" => core.GoBack(),
                            "forward" => core.GoForward(),
                            "reload" => core.Reload(),
                            _ => core.Stop(),
                        });
                let _ = tx.try_send(result.map_err(|e| e.to_string()));
            })
            .map_err(|e| e.to_string())?;
            rx.recv_timeout(Duration::from_secs(5)).map_err(|_| {
                crate::i18n::tr("等待浏览器导航超时。", "Browser navigation timed out.").to_owned()
            })??;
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

// Called on the browser host worker. close() only queues a cancellable
// request. Wait off the UI thread and keep failed tabs available for retry.
pub(crate) fn close_tabs(app: &AppHandle, tab_id: Option<&str>) -> Result<(), String> {
    let records: Vec<WinTabRecord> = tabs_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|rec| tab_id.is_none_or(|id| id == rec.tab_id))
        .cloned()
        .collect();
    for rec in &records {
        if let Some(win) = app.get_webview_window(&rec.window_label) {
            win.close().map_err(|err| err.to_string())?;
        }
    }
    let pending = |tabs: &HashMap<String, WinTabRecord>| {
        records.iter().any(|rec| tabs.contains_key(&rec.tab_id))
    };
    let tabs = tabs_map().lock().unwrap_or_else(|e| e.into_inner());
    let (tabs, _) = TAB_DESTROYED
        .wait_timeout_while(tabs, Duration::from_secs(5), |tabs| pending(tabs))
        .unwrap_or_else(|e| e.into_inner());
    if pending(&tabs) {
        return Err(crate::i18n::tr(
            "等待原生浏览器关闭页签超时，请重试。",
            "Timed out closing native browser tabs. Please try again.",
        )
        .to_owned());
    }
    drop(tabs);
    if tab_id.is_none() {
        VIEWPORT.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
    Ok(())
}

pub(crate) fn tab_eval(
    app: &AppHandle,
    tab_id: &str,
    script: &str,
    timeout: Duration,
) -> Result<Value, String> {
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
                            crate::i18n::tr(
                                "WebView2 脚本执行失败",
                                "WebView2 script execution failed",
                            )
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

    let result = rx.recv_timeout(timeout).map_err(|err| match err {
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
    let root = unsafe {
        GetAncestor(
            WindowFromPoint(POINT {
                x: x as i32,
                y: y as i32,
            }),
            GA_ROOT,
        )
    };
    if root.is_null() {
        return None;
    }
    let tabs: Vec<_> = tabs_map().lock().ok()?.values().cloned().collect();
    tabs.into_iter().find_map(|tab| {
        let win = app.get_webview_window(&tab.window_label)?;
        if win.hwnd().ok()?.0 != root || !win.is_visible().ok()? {
            return None;
        }
        let origin = win.inner_position().ok()?;
        let size = win.inner_size().ok()?;
        let u = (x - f64::from(origin.x)) / f64::from(size.width);
        let v = (y - f64::from(origin.y)) / f64::from(size.height);
        ((0.0..1.0).contains(&u) && (0.0..1.0).contains(&v)).then_some((tab.tab_id, u, v))
    })
}

// Read a PNG COM IStream on WebView2's UI thread before handing owned bytes to worker threads.
fn read_png_stream(stream: &IStream, max_bytes: u64) -> Result<Vec<u8>, String> {
    let mut len = 0;
    unsafe { stream.Seek(0, STREAM_SEEK_END, Some(&mut len)) }.map_err(|e| e.to_string())?;
    if !(8..=max_bytes).contains(&len) {
        return Err(crate::i18n::tr(
            "网页截图为空或过大。",
            "Page capture is empty or too large.",
        )
        .into());
    }
    let mut bytes = vec![0u8; len as usize];
    let mut read = 0;
    unsafe {
        stream
            .Seek(0, STREAM_SEEK_SET, None)
            .map_err(|e| e.to_string())?;
        stream
            .Read(bytes.as_mut_ptr().cast(), len as u32, Some(&mut read))
            .ok()
            .map_err(|e| e.to_string())?;
    }
    if u64::from(read) != len || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(crate::i18n::tr("网页截图数据无效。", "Invalid page capture.").into());
    }
    Ok(bytes)
}

fn read_preview(stream: &IStream) -> Result<Vec<u8>, String> {
    // Base64 + RPC framing must fit in the 48 MiB transport limit.
    read_png_stream(stream, MAX_PREVIEW_STREAM_BYTES)
}

pub(crate) fn tab_screenshot(app: &AppHandle, tab_id: &str) -> Result<Value, String> {
    let win = find_tab_window(app, tab_id)?;
    let (tx, rx) = bounded(1);
    win.with_webview(move |view| unsafe {
        // Never read desktop pixels here. The requested tab can be hidden or covered.
        let Some(stream) = SHCreateMemStream(None) else {
            let _ = tx.try_send(Err(crate::i18n::tr(
                "无法创建网页截图缓冲区。",
                "Cannot create page capture buffer.",
            )
            .into()));
            return;
        };
        let reader = stream.clone();
        let completed = tx.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
            let result = status
                .map_err(|e| e.to_string())
                .and_then(|_| read_preview(&reader));
            let _ = completed.try_send(result);
            Ok(())
        }));
        let started = view.controller().CoreWebView2().and_then(|core| {
            core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &handler,
            )
        });
        if let Err(e) = started {
            let _ = tx.try_send(Err(e.to_string()));
        }
    })
    .map_err(|e| e.to_string())?;
    let png_bytes = rx.recv_timeout(Duration::from_secs(10)).map_err(|_| {
        crate::i18n::tr(
            "网页截图超时或页签已关闭。",
            "Page capture timed out or the tab was closed.",
        )
        .to_owned()
    })??;
    Ok(json!({
        "base64": BASE64_STANDARD.encode(&png_bytes),
        "mimeType": "image/png"
    }))
}

static VIEWPORT: Mutex<Option<(String, Viewport)>> = Mutex::new(None);

pub(crate) fn sync_viewport(
    app: &AppHandle,
    visible: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    active_tab_id: Option<&str>,
) -> Result<(), String> {
    let target = active_tab_id
        .map(str::trim)
        .filter(|id| visible && !id.is_empty());
    *VIEWPORT.lock().unwrap_or_else(|e| e.into_inner()) = target.map(|id| {
        (
            id.to_owned(),
            Viewport {
                x,
                y,
                width,
                height,
            },
        )
    });
    apply_viewport(app)
}

// The tab is an owned top-level window, so Windows does not move it with the
// workspace. Reuse the last logical bounds when the native owner changes.
pub(crate) fn refresh_viewport(app: &AppHandle) {
    if let Err(err) = apply_viewport(app) {
        eprintln!("Could not update the Windows browser viewport: {err}");
    }
}

fn workspace_rect(app: &AppHandle, view: Viewport) -> Option<(POINT, i32, i32)> {
    let parent = app.get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)?;
    let hwnd = parent.hwnd().ok()?.0;
    let mut client = RECT::default();
    unsafe {
        if IsWindowVisible(hwnd) == 0
            || IsIconic(hwnd) != 0
            || GetClientRect(hwnd, &mut client) == 0
        {
            return None;
        }
    }
    let (x, y, w, h) =
        view.client_rect(parent.scale_factor().ok()?, client.right, client.bottom)?;
    let mut point = POINT { x, y };
    (unsafe { ClientToScreen(hwnd, &mut point) } != 0).then_some((point, w, h))
}

// Use Win32 for both transitions. A SWP_SHOWWINDOW does not change Tao's
// cached VISIBLE flag, so a subsequent WebviewWindow::hide() could be skipped.
fn hide_tab(win: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd = win.hwnd().map_err(|e| e.to_string())?.0;
    if unsafe { IsWindowVisible(hwnd) } == 0 {
        return Ok(());
    }
    let ok = unsafe {
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE
                | SWP_NOOWNERZORDER
                | SWP_NOZORDER
                | SWP_NOSIZE
                | SWP_NOMOVE
                | SWP_HIDEWINDOW,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

fn apply_viewport(app: &AppHandle) -> Result<(), String> {
    let desired = VIEWPORT.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let target =
        desired.and_then(|(id, view)| workspace_rect(app, view).map(|bounds| (id, bounds)));
    let records: Vec<_> = tabs_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .cloned()
        .collect();
    VISIBLE_HWND.store(0, Ordering::Relaxed);
    let mut active = None;
    for rec in records {
        let Some(win) = app.get_webview_window(&rec.window_label) else {
            continue;
        };
        if let Some((_, bounds)) = target.as_ref().filter(|(id, _)| id == &rec.tab_id) {
            active = Some((win, *bounds));
        } else {
            hide_tab(&win)?;
        }
    }
    if let Some((win, (origin, w, h))) = active {
        attach_owner_to_workspace(app, &win);
        let hwnd = win.hwnd().map_err(|e| e.to_string())?.0;
        // SWP_SHOWWINDOW without a second show() avoids taking focus from the address bar.
        let ok = unsafe {
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                origin.x,
                origin.y,
                w,
                h,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER | SWP_SHOWWINDOW,
            )
        };
        if ok == 0 {
            let error = std::io::Error::last_os_error();
            let _ = hide_tab(&win);
            return Err(error.to_string());
        }
        VISIBLE_HWND.store(hwnd as isize, Ordering::Relaxed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_reads_the_webview_stream_and_rejects_invalid_output() {
        let png = crate::platform::encode_rgba_to_png(&[24, 42, 90, 255], 1, 1).unwrap();
        let stream = unsafe { SHCreateMemStream(Some(&png)) }.unwrap();
        assert_eq!(read_preview(&stream).unwrap(), png);
        assert_eq!(read_preview(&stream).unwrap(), png);
        for invalid in [&b""[..], &b"invalid image data"[..]] {
            let stream = unsafe { SHCreateMemStream(Some(invalid)) }.unwrap();
            assert!(read_preview(&stream).is_err());
        }
    }
}
