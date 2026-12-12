use std::{collections::HashMap, sync::Mutex};

use serde_json::Value;
use tauri::{
    async_runtime::{channel, Receiver},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::platform;

const PREFIX: &str = "pinned-tool-";
const MAX_LAUNCH_BYTES: usize = 24 * 1024 * 1024;
const INVALID_LAUNCH: &str = "工具窗口的启动参数无效。";

fn friendly(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[derive(Default)]
pub(super) struct PinnedTools(Mutex<HashMap<String, PinnedTool>>);

struct PinnedTool {
    tool_id: String,
    boot: Option<Receiver<Value>>,
    always_on_top: bool,
}

pub(crate) fn is_pinned_label(label: &str) -> bool {
    label.starts_with(PREFIX)
}

#[cfg(target_os = "macos")]
pub(crate) fn window_preferences(app: &AppHandle) -> Vec<(String, bool)> {
    app.state::<PinnedTools>()
        .0
        .lock()
        .map(|windows| {
            windows
                .iter()
                .map(|(label, entry)| (label.clone(), entry.always_on_top))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
pub(crate) fn sync_window_levels(app: &AppHandle) {
    let launcher_open = app
        .get_webview_window("launcher")
        .is_some_and(|launcher| launcher.is_visible().unwrap_or(false));
    platform::sync_pinned_window_levels(app, launcher_open, false);
}

fn validate_launch(launch: &Value) -> Result<(String, String, f64, f64), String> {
    let tool_id = launch
        .get("toolId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 120
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-:".contains(&byte))
        })
        .ok_or_else(|| INVALID_LAUNCH.to_owned())?
        .to_owned();
    let title = launch
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty() && !t.chars().any(char::is_control))
        .map(|t| t.chars().take(120).collect::<String>())
        .unwrap_or_else(|| "Keyline 小工具".to_owned());
    let width = launch
        .get("width")
        .and_then(Value::as_f64)
        .map(|w| w.clamp(560.0, 1280.0))
        .unwrap_or(880.0);
    let height = launch
        .get("height")
        .and_then(Value::as_f64)
        .map(|h| h.clamp(420.0, 960.0))
        .unwrap_or(620.0);
    Ok((tool_id, title, width, height))
}

pub(super) async fn open_or_toggle_tool_window(
    app: &AppHandle,
    launch: Value,
    always_on_top: bool,
) -> Result<(), String> {
    let (tool_id, title, width, height) = validate_launch(&launch)?;

    let existing_label = app
        .state::<PinnedTools>()
        .0
        .lock()
        .ok()
        .and_then(|windows| {
            windows
                .iter()
                .find(|(_, entry)| entry.tool_id == tool_id)
                .map(|(label, _)| label.clone())
        });

    if let Some(label) = existing_label {
        if let Some(existing) = app.get_webview_window(&label) {
            if existing.is_visible().unwrap_or(false) && existing.is_focused().unwrap_or(false) {
                let _ = existing.close();
                return Ok(());
            }
            let target = existing.clone();
            let _ = existing.run_on_main_thread(move || {
                let _ = target.show();
                #[cfg(target_os = "macos")]
                {
                    let _ = platform::focus_interactive_window(&target);
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = target.set_focus();
                }
            });
            return Ok(());
        } else {
            destroy(app, &label);
        }
    }

    let label = format!("{PREFIX}{}", uuid::Uuid::new_v4());
    let (boot, receive) = channel(1);
    app.state::<PinnedTools>()
        .0
        .lock()
        .map_err(friendly)?
        .insert(
            label.clone(),
            PinnedTool {
                tool_id,
                boot: Some(receive),
                always_on_top,
            },
        );

    let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::default())
        .title(title)
        .inner_size(width, height)
        .min_inner_size(520.0, 380.0)
        .center()
        .visible(false)
        .focused(false)
        .decorations(!cfg!(target_os = "macos"))
        .transparent(cfg!(target_os = "macos"))
        .accept_first_mouse(cfg!(target_os = "macos"))
        .disable_drag_drop_handler()
        .build();
    let pinned = match result {
        Ok(pinned) => pinned,
        Err(error) => {
            destroy(app, &label);
            return Err(friendly(error));
        }
    };
    if let Err(error) = show_window(&pinned).await {
        destroy(app, &label);
        let _ = pinned.destroy();
        return Err(error);
    }
    #[cfg(not(target_os = "macos"))]
    if always_on_top {
        let _ = pinned.set_always_on_top(true);
    }
    #[cfg(target_os = "macos")]
    {
        let target = pinned.clone();
        let _ = pinned.run_on_main_thread(move || {
            let _ = platform::focus_interactive_window(&target);
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = pinned.set_focus();

    if boot.send(launch).await.is_err() {
        destroy(app, &label);
        let _ = pinned.destroy();
        return Err("无法加载独立工具窗口。".into());
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn open_pinned_tool(
    window: WebviewWindow,
    launch: Value,
) -> Result<(), String> {
    if !matches!(
        window.label(),
        "launcher"
            | "context"
            | "settings"
            | super::AGENT_WORKSPACE_WINDOW_LABEL
            | super::DESKTOP_PET_WINDOW_LABEL
    ) && !is_pinned_label(window.label())
    {
        return Err("当前窗口无法打开独立工具窗口。".into());
    }
    if serde_json::to_vec(&launch)
        .map_err(friendly)?
        .len()
        > MAX_LAUNCH_BYTES
    {
        return Err("工具启动数据过大，无法打开独立窗口。".into());
    }
    let (tool_id, title, width, height) = validate_launch(&launch)?;
    let app = window.app_handle();
    let label = format!("{PREFIX}{}", uuid::Uuid::new_v4());
    let (boot, receive) = channel(1);
    app.state::<PinnedTools>()
        .0
        .lock()
        .map_err(friendly)?
        .insert(
            label.clone(),
            PinnedTool {
                tool_id,
                boot: Some(receive),
                always_on_top: false,
            },
        );

    let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::default())
        .title(title)
        .inner_size(width, height)
        .min_inner_size(520.0, 380.0)
        .center()
        .visible(false)
        .focused(false)
        .decorations(!cfg!(target_os = "macos"))
        .transparent(cfg!(target_os = "macos"))
        .accept_first_mouse(cfg!(target_os = "macos"))
        .disable_drag_drop_handler()
        .build();
    let pinned = match result {
        Ok(pinned) => pinned,
        Err(error) => {
            destroy(app, &label);
            return Err(friendly(error));
        }
    };
    if let Err(error) = show_window(&pinned).await {
        destroy(app, &label);
        let _ = pinned.destroy();
        return Err(error);
    }
    #[cfg(target_os = "macos")]
    {
        let target = pinned.clone();
        let _ = pinned.run_on_main_thread(move || {
            let _ = platform::focus_interactive_window(&target);
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = pinned.set_focus();

    if boot.send(launch).await.is_err() {
        destroy(app, &label);
        let _ = pinned.destroy();
        return Err("无法加载独立工具窗口。".into());
    }
    Ok(())
}

async fn show_window(window: &WebviewWindow) -> Result<(), String> {
    let (send, mut ready) = channel(1);
    let pinned = window.clone();
    window
        .run_on_main_thread(move || {
            let result = platform::configure_window(&pinned).and_then(|()| pinned.show());
            #[cfg(target_os = "macos")]
            if result.is_ok() {
                sync_window_levels(pinned.app_handle());
            }
            let _ = send.try_send(result.map_err(friendly));
        })
        .map_err(friendly)?;
    ready.recv().await.ok_or("无法显示独立工具窗口。")?
}

#[tauri::command]
pub(super) async fn set_pinned_always_on_top(
    window: WebviewWindow,
    enabled: bool,
) -> Result<(), String> {
    let (send, mut ready) = channel(1);
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let update = || -> Result<(), String> {
                let state = target.state::<PinnedTools>();
                let mut windows = state.0.lock().map_err(friendly)?;
                let entry = windows
                    .get_mut(target.label())
                    .ok_or("此窗口不是独立工具窗口。")?;
                #[cfg(not(target_os = "macos"))]
                target.set_always_on_top(enabled).map_err(friendly)?;
                entry.always_on_top = enabled;
                drop(windows);
                #[cfg(target_os = "macos")]
                sync_window_levels(target.app_handle());
                Ok(())
            };
            let _ = send.try_send(update());
        })
        .map_err(friendly)?;
    ready.recv().await.ok_or("无法更新窗口置顶状态。")?
}

#[tauri::command]
pub(super) async fn take_pinned_tool(window: WebviewWindow) -> Result<Value, String> {
    let mut boot = window
        .state::<PinnedTools>()
        .0
        .lock()
        .map_err(friendly)?
        .get_mut(window.label())
        .and_then(|entry| entry.boot.take())
        .ok_or("此工具窗口没有待加载的内容。")?;
    boot.recv()
        .await
        .ok_or_else(|| "无法加载独立工具窗口。".into())
}

#[tauri::command]
pub(super) fn close_pinned_tool(window: WebviewWindow) -> Result<(), String> {
    let exists = window
        .app_handle()
        .state::<PinnedTools>()
        .0
        .lock()
        .map(|w| w.contains_key(window.label()))
        .unwrap_or(false);
    if !exists {
        return Err("此窗口不是独立工具窗口。".into());
    }
    window.close().map_err(friendly)
}

pub(super) fn destroy(app: &AppHandle, label: &str) {
    let removed = app
        .state::<PinnedTools>()
        .0
        .lock()
        .ok()
        .and_then(|mut windows| windows.remove(label));
    if let Some(_entry) = removed {
        let _ = _entry.tool_id;
        #[cfg(target_os = "macos")]
        sync_window_levels(app);
    }
}
