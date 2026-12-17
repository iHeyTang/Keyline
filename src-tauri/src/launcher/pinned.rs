use std::{collections::HashMap, sync::Mutex};

use serde_json::Value;
use tauri::{
    async_runtime::{channel, Receiver},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::platform;

const PREFIX: &str = "pinned-tool-";
const SHOT_PREFIX: &str = "pinned-shot-";
const MAX_LAUNCH_BYTES: usize = 24 * 1024 * 1024;
fn invalid_launch_error() -> &'static str {
    crate::i18n::tr(
        "工具窗口的启动参数无效。",
        "Invalid launch parameters for the tool window.",
    )
}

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

pub(crate) fn is_pinned_tool_label(label: &str) -> bool {
    label.starts_with(PREFIX)
}

pub(crate) fn is_pinned_shot_label(label: &str) -> bool {
    label.starts_with(SHOT_PREFIX)
}

pub(crate) fn is_pinned_label(label: &str) -> bool {
    is_pinned_tool_label(label) || is_pinned_shot_label(label)
}

fn compute_pinned_shot_size(raw_w: Option<f64>, raw_h: Option<f64>) -> (f64, f64) {
    let mut w = raw_w
        .filter(|v| v.is_finite() && *v > 1.0)
        .unwrap_or(360.0);
    let mut h = raw_h
        .filter(|v| v.is_finite() && *v > 1.0)
        .unwrap_or(240.0);
    const MIN_W: f64 = 120.0;
    const MIN_H: f64 = 80.0;
    const MAX_W: f64 = 1280.0;
    const MAX_H: f64 = 860.0;

    let scale_down = (MAX_W / w).min(MAX_H / h).min(1.0);
    w *= scale_down;
    h *= scale_down;

    if w < MIN_W || h < MIN_H {
        let scale_up = (MIN_W / w).max(MIN_H / h);
        w = (w * scale_up).min(MAX_W);
        h = (h * scale_up).min(MAX_H);
    }
    (w.round().max(MIN_W), h.round().max(MIN_H))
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
        .ok_or_else(|| invalid_launch_error().to_owned())?
        .to_owned();
    let title = launch
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty() && !t.chars().any(char::is_control))
        .map(|t| t.chars().take(120).collect::<String>())
        .unwrap_or_else(|| crate::i18n::tr("Keyline 小工具", "Keyline Micro-Tool").to_owned());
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

fn build_pinned_tool_window(
    app: &AppHandle,
    label: &str,
    title: String,
    width: f64,
    height: f64,
) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title(title)
        .inner_size(width, height)
        .min_inner_size(520.0, 380.0)
        .center()
        .visible(false)
        .focused(false)
        .disable_drag_drop_handler();
    let window = {
        #[cfg(target_os = "macos")]
        {
            builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(16.0, 22.0))
                .transparent(false)
                .accept_first_mouse(true)
                .build()?
        }
        #[cfg(not(target_os = "macos"))]
        {
            builder.decorations(true).build()?
        }
    };
    super::apply_native_theme_to_window(app, &window);
    Ok(window)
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

    let result = build_pinned_tool_window(app, &label, title, width, height);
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
        return Err(crate::i18n::tr(
            "无法加载独立工具窗口。",
            "Could not load the standalone tool window.",
        )
        .into());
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
        return Err(crate::i18n::tr(
            "当前窗口无法打开独立工具窗口。",
            "This window cannot open a standalone tool window.",
        )
        .into());
    }
    if serde_json::to_vec(&launch)
        .map_err(friendly)?
        .len()
        > MAX_LAUNCH_BYTES
    {
        return Err(crate::i18n::tr(
            "工具启动数据过大，无法打开独立窗口。",
            "Tool launch data is too large to open a standalone window.",
        )
        .into());
    }
    let (tool_id, title, width, height) = validate_launch(&launch)?;
    let always_on_top = launch
        .get("alwaysOnTop")
        .and_then(Value::as_bool)
        .unwrap_or(false);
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
                always_on_top,
            },
        );

    let result = build_pinned_tool_window(app, &label, title, width, height);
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
        return Err(crate::i18n::tr(
            "无法加载独立工具窗口。",
            "Could not load the standalone tool window.",
        )
        .into());
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn open_pinned_screenshot(
    window: WebviewWindow,
    launch: Value,
) -> Result<(), String> {
    if !matches!(
        window.label(),
        super::SCREENSHOT_WINDOW_LABEL
            | "launcher"
            | "context"
            | "settings"
            | super::AGENT_WORKSPACE_WINDOW_LABEL
            | super::DESKTOP_PET_WINDOW_LABEL
    ) && !is_pinned_label(window.label())
    {
        return Err(crate::i18n::tr(
            "当前窗口无法创建屏幕贴图。",
            "This window cannot create a pinned screenshot.",
        )
        .into());
    }
    if serde_json::to_vec(&launch)
        .map_err(friendly)?
        .len()
        > MAX_LAUNCH_BYTES
    {
        return Err(crate::i18n::tr(
            "贴图数据过大，无法置顶显示。",
            "Screenshot data is too large to pin.",
        )
        .into());
    }
    let has_image = launch
        .get("imageBase64")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_image {
        return Err(crate::i18n::tr(
            "缺少有效的截图图像数据。",
            "Missing valid screenshot image data.",
        )
        .into());
    }

    let (width, height) = compute_pinned_shot_size(
        launch.get("width").and_then(Value::as_f64),
        launch.get("height").and_then(Value::as_f64),
    );

    // Compute exact logical screen coordinates when pinned directly from the screenshot overlay.
    let explicit_pos = match (
        launch.get("x").and_then(Value::as_f64),
        launch.get("y").and_then(Value::as_f64),
    ) {
        (Some(rel_x), Some(rel_y)) if rel_x.is_finite() && rel_y.is_finite() => {
            if window.label() == super::SCREENSHOT_WINDOW_LABEL {
                let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                if let Ok(origin) = window.outer_position() {
                    let logical_origin_x = origin.x as f64 / scale;
                    let logical_origin_y = origin.y as f64 / scale;
                    Some((logical_origin_x + rel_x, logical_origin_y + rel_y))
                } else {
                    Some((rel_x, rel_y))
                }
            } else {
                Some((rel_x, rel_y))
            }
        }
        _ => None,
    };

    let app = window.app_handle();
    let label = format!("{SHOT_PREFIX}{}", uuid::Uuid::new_v4());
    let (boot, receive) = channel(1);
    app.state::<PinnedTools>()
        .0
        .lock()
        .map_err(friendly)?
        .insert(
            label.clone(),
            PinnedTool {
                tool_id: "keyline.pinned-screenshot".into(),
                boot: Some(receive),
                always_on_top: true,
            },
        );

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::default())
        .title(crate::i18n::tr("屏幕贴图", "Pinned Screenshot"))
        .inner_size(width, height)
        .min_inner_size(80.0, 60.0)
        .visible(false)
        .focused(false)
        .decorations(false)
        .transparent(true)
        .resizable(true)
        .accept_first_mouse(cfg!(target_os = "macos"))
        .disable_drag_drop_handler();
    builder = if let Some((px, py)) = explicit_pos {
        builder.position(px, py)
    } else {
        builder.center()
    };

    let pinned = match builder.build() {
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
    {
        let _ = pinned.set_always_on_top(true);
    }

    if boot.send(launch).await.is_err() {
        destroy(app, &label);
        let _ = pinned.destroy();
        return Err(crate::i18n::tr(
            "无法加载屏幕贴图窗口。",
            "Could not load the pinned screenshot window.",
        )
        .into());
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
    ready.recv().await.ok_or(crate::i18n::tr(
        "无法显示独立工具窗口。",
        "Could not show the standalone tool window.",
    ))?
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
                    .ok_or(crate::i18n::tr(
                        "此窗口不是独立工具窗口。",
                        "This window is not a standalone tool window.",
                    ))?;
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
    ready.recv().await.ok_or(crate::i18n::tr(
        "无法更新窗口置顶状态。",
        "Could not update window always-on-top state.",
    ))?
}

#[tauri::command]
pub(super) async fn take_pinned_tool(window: WebviewWindow) -> Result<Value, String> {
    let (mut boot, always_on_top) = window
        .state::<PinnedTools>()
        .0
        .lock()
        .map_err(friendly)?
        .get_mut(window.label())
        .and_then(|entry| entry.boot.take().map(|rx| (rx, entry.always_on_top)))
        .ok_or(crate::i18n::tr(
            "此工具窗口没有待加载的内容。",
            "This tool window has no pending content to load.",
        ))?;
    let mut payload = boot.recv().await.ok_or_else(|| {
        crate::i18n::tr(
            "无法加载独立工具窗口。",
            "Could not load the standalone tool window.",
        )
        .to_owned()
    })?;
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("alwaysOnTop".into(), Value::Bool(always_on_top));
    }
    Ok(payload)
}

#[tauri::command]
pub(super) fn resize_pinned_screenshot(
    window: WebviewWindow,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if !is_pinned_shot_label(window.label()) {
        return Err(crate::i18n::tr(
            "仅屏幕贴图窗口支持缩放。",
            "Only pinned screenshot windows can be resized.",
        )
        .into());
    }
    if !width.is_finite() || !height.is_finite() {
        return Err(crate::i18n::tr("无效的缩放尺寸。", "Invalid resize dimensions.").into());
    }
    let next_w = width.clamp(80.0, 1600.0).round();
    let next_h = height.clamp(60.0, 1100.0).round();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let scale = target.scale_factor().unwrap_or(1.0).max(0.5);
            let prev_pos = target.outer_position().ok();
            let prev_size = target.outer_size().ok();
            let _ = target.set_size(tauri::LogicalSize::new(next_w, next_h));
            if let (Some(pos), Some(size)) = (prev_pos, prev_size) {
                let old_w = size.width as f64 / scale;
                let old_h = size.height as f64 / scale;
                let cx = pos.x as f64 / scale + old_w / 2.0;
                let cy = pos.y as f64 / scale + old_h / 2.0;
                let nx = (cx - next_w / 2.0).round();
                let ny = (cy - next_h / 2.0).round();
                let _ = target.set_position(tauri::LogicalPosition::new(nx, ny));
            }
        })
        .map_err(friendly)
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
        return Err(crate::i18n::tr(
            "此窗口不是独立工具窗口。",
            "This window is not a standalone tool window.",
        )
        .into());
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_pinned_tool_and_shot_labels() {
        assert!(is_pinned_tool_label("pinned-tool-123"));
        assert!(is_pinned_label("pinned-tool-123"));
        assert!(!is_pinned_shot_label("pinned-tool-123"));
        assert!(!is_pinned_tool_label("pinned-shot-456"));
        assert!(is_pinned_label("pinned-shot-456"));
        assert!(is_pinned_shot_label("pinned-shot-456"));
        assert!(!is_pinned_tool_label("launcher"));
        assert!(!is_pinned_label("launcher"));
    }

    #[test]
    fn clamps_pinned_screenshot_size_while_preserving_aspect_ratio() {
        assert_eq!(compute_pinned_shot_size(Some(400.0), Some(300.0)), (400.0, 300.0));
        // Oversized 2560x1280 scales down proportionally to fit 1280x860
        assert_eq!(compute_pinned_shot_size(Some(2560.0), Some(1280.0)), (1280.0, 640.0));
        // Tiny 40x20 scales up while preserving 2:1 aspect
        assert_eq!(compute_pinned_shot_size(Some(40.0), Some(20.0)), (160.0, 80.0));
    }
}
