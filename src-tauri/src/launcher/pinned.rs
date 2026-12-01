use std::{collections::HashMap, sync::Mutex};

use serde_json::Value;
use tauri::{
    async_runtime::{channel, Receiver},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::{context::ContextSnapshot, extensions, platform, raycast};

const PREFIX: &str = "pinned-extension-";
const MAX_LAUNCH_BYTES: usize = 24 * 1024 * 1024;
const INVALID_LAUNCH: &str = "扩展窗口的启动参数无效。";

#[derive(Default)]
pub(super) struct PinnedExtensions(Mutex<HashMap<String, PinnedExtension>>);

struct PinnedExtension {
    scope: Scope,
    boot: Option<Receiver<Value>>,
    always_on_top: bool,
}

enum Scope {
    Registered(String),
    Raycast {
        command: String,
        context: Option<ContextSnapshot>,
    },
}

pub(crate) fn is_pinned_label(label: &str) -> bool {
    label.starts_with(PREFIX)
}

#[cfg(target_os = "macos")]
pub(crate) fn window_preferences(app: &AppHandle) -> Vec<(String, bool)> {
    app.state::<PinnedExtensions>()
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

fn inspect_scope<T>(app: &AppHandle, label: &str, inspect: impl FnOnce(&Scope) -> T) -> Option<T> {
    let state = app.state::<PinnedExtensions>();
    let windows = state.0.lock().ok()?;
    windows.get(label).map(|window| inspect(&window.scope))
}

pub(crate) fn allows_extension_label(app: &AppHandle, label: &str, extension_id: &str) -> bool {
    inspect_scope(
        app,
        label,
        |scope| matches!(scope, Scope::Registered(id) if id == extension_id),
    ) == Some(true)
}

pub(crate) fn allows_extension(window: &WebviewWindow, extension_id: &str) -> bool {
    allows_extension_label(window.app_handle(), window.label(), extension_id)
}

pub(crate) fn allows_raycast(window: &WebviewWindow, command_id: &str) -> bool {
    inspect_scope(
        window.app_handle(),
        window.label(),
        |scope| matches!(scope, Scope::Raycast { command, .. } if command == command_id),
    ) == Some(true)
}

pub(crate) fn raycast_context(window: &WebviewWindow) -> Option<ContextSnapshot> {
    inspect_scope(window.app_handle(), window.label(), |scope| match scope {
        Scope::Raycast { context, .. } => context.clone(),
        Scope::Registered(_) => None,
    })
    .flatten()
}

fn identifier<'a>(value: &'a Value, key: &str, limit: usize) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= limit
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-:".contains(&byte))
        })
        .ok_or_else(|| INVALID_LAUNCH.into())
}

fn title(command: &Value, key: &str) -> Result<String, String> {
    command
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty() && !title.chars().any(char::is_control))
        .map(|title| title.chars().take(256).collect())
        .ok_or_else(|| INVALID_LAUNCH.into())
}

fn scope_for(window: &WebviewWindow, launch: &Value) -> Result<(Scope, String), String> {
    let command = launch.get("command").ok_or(INVALID_LAUNCH)?;
    match launch.get("kind").and_then(Value::as_str) {
        Some("registered") => {
            identifier(command, "id", 64)?;
            if !matches!(
                command.get("layout").and_then(Value::as_str),
                Some("result" | "comparison")
            ) {
                return Err(INVALID_LAUNCH.into());
            }
            let id = identifier(command, "extensionId", 100)?;
            if !id.split('.').all(|segment| {
                !segment.is_empty()
                    && segment.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_-".contains(&byte)
                    })
            }) {
                return Err(INVALID_LAUNCH.into());
            }
            Ok((Scope::Registered(id.into()), title(command, "title")?))
        }
        Some("raycast") => {
            if command.get("mode").and_then(Value::as_str) != Some("view")
                || !launch
                    .get("arguments")
                    .and_then(Value::as_object)
                    .is_some_and(|arguments| arguments.values().all(Value::is_string))
            {
                return Err(INVALID_LAUNCH.into());
            }
            let id = identifier(command, "id", 201)?;
            let session = identifier(launch, "sourceSession", 32)?;
            raycast::validate_launcher_view(window.app_handle(), id, session)?;
            Ok((
                Scope::Raycast {
                    command: id.into(),
                    context: super::transferred_context(window, session),
                },
                title(command, "name")?,
            ))
        }
        _ => Err(INVALID_LAUNCH.into()),
    }
}

#[tauri::command]
pub(super) async fn open_pinned_extension(
    window: WebviewWindow,
    launch: Value,
) -> Result<(), String> {
    if !matches!(
        window.label(),
        "launcher" | super::AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err("请从主面板或工作台固定扩展。".into());
    }
    if serde_json::to_vec(&launch)
        .map_err(extensions::friendly)?
        .len()
        > MAX_LAUNCH_BYTES
    {
        return Err("扩展窗口的内容过大，无法固定。".into());
    }
    let (scope, title) = scope_for(&window, &launch)?;
    let app = window.app_handle();
    let title = match &scope {
        Scope::Registered(id) => {
            let id = id.clone();
            extensions::extension_job(app.clone(), move |app| {
                extensions::require_enabled_extension(app, &id)
            })
            .await?
        }
        Scope::Raycast { .. } => title,
    };
    let transfer = match &scope {
        Scope::Raycast { command, .. } => Some((
            command.clone(),
            identifier(&launch, "sourceSession", 32)?.to_owned(),
        )),
        Scope::Registered(_) => None,
    };
    #[cfg(target_os = "macos")]
    let (width, height) = if window.label() == super::AGENT_WORKSPACE_WINDOW_LABEL {
        (820.0, 560.0)
    } else {
        let size = window
            .outer_size()
            .and_then(|size| Ok(size.to_logical::<f64>(window.scale_factor()?)))
            .map_err(extensions::friendly)?;
        let gutter = 2.0 * platform::LAUNCHER_SHADOW_INSET;
        (
            (size.width - gutter).max(420.0),
            (size.height - gutter).max(300.0),
        )
    };
    #[cfg(not(target_os = "macos"))]
    let (width, height) = (850.0, 580.0);
    let label = format!("{PREFIX}{}", uuid::Uuid::new_v4());
    let (boot, receive) = channel(1);
    app.state::<PinnedExtensions>()
        .0
        .lock()
        .map_err(extensions::friendly)?
        .insert(
            label.clone(),
            PinnedExtension {
                scope,
                boot: Some(receive),
                always_on_top: false,
            },
        );
    if transfer.is_some() {
        raycast::open_window_views(app, &label);
    }

    let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::default())
        .title(title)
        .inner_size(width, height)
        .min_inner_size(420.0, 300.0)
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
            return Err(extensions::friendly(error));
        }
    };
    let opened = show_window(&pinned).await.and_then(|()| {
        if let Some((command, session)) = &transfer {
            raycast::move_launcher_view(app, command, session, &label)?;
        }
        Ok(())
    });
    if let Err(error) = opened {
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
    // The boot command may arrive as soon as the WebView is created. Publish
    // only after the native window and any transferred worker are available.
    if boot.send(launch).await.is_err() {
        if let Some((command, session)) = transfer {
            let _ = raycast::restore_launcher_view(app, &command, &session, &label);
        }
        destroy(app, &label);
        let _ = pinned.destroy();
        return Err("无法加载固定的扩展窗口。".into());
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
            let _ = send.try_send(result.map_err(extensions::friendly));
        })
        .map_err(extensions::friendly)?;
    ready.recv().await.ok_or("无法显示固定的扩展窗口。")?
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
                let state = target.state::<PinnedExtensions>();
                let mut windows = state.0.lock().map_err(extensions::friendly)?;
                let entry = windows
                    .get_mut(target.label())
                    .ok_or("此窗口不是固定的扩展窗口。")?;
                #[cfg(not(target_os = "macos"))]
                target
                    .set_always_on_top(enabled)
                    .map_err(extensions::friendly)?;
                entry.always_on_top = enabled;
                drop(windows);
                #[cfg(target_os = "macos")]
                sync_window_levels(target.app_handle());
                Ok(())
            };
            let _ = send.try_send(update());
        })
        .map_err(extensions::friendly)?;
    ready.recv().await.ok_or("无法更新窗口置顶状态。")?
}

#[tauri::command]
pub(super) async fn take_pinned_extension(window: WebviewWindow) -> Result<Value, String> {
    let mut boot = window
        .state::<PinnedExtensions>()
        .0
        .lock()
        .map_err(extensions::friendly)?
        .get_mut(window.label())
        .and_then(|entry| entry.boot.take())
        .ok_or("此扩展窗口没有待加载的内容。")?;
    boot.recv()
        .await
        .ok_or_else(|| "无法加载固定的扩展窗口。".into())
}

#[tauri::command]
pub(super) fn close_pinned_extension(window: WebviewWindow) -> Result<(), String> {
    if inspect_scope(window.app_handle(), window.label(), |_| ()).is_none() {
        return Err("此窗口不是固定的扩展窗口。".into());
    }
    window.close().map_err(extensions::friendly)
}

pub(super) fn destroy(app: &AppHandle, label: &str) {
    let entry = app
        .state::<PinnedExtensions>()
        .0
        .lock()
        .ok()
        .and_then(|mut windows| windows.remove(label));
    if let Some(entry) = entry {
        if matches!(entry.scope, Scope::Raycast { .. }) {
            raycast::destroy_window_views(app, label);
        }
        extensions::web_commands::close_window_commands(app, label);
        #[cfg(target_os = "macos")]
        extensions::system_utilities::stop_mole_monitor_window(label);
        #[cfg(target_os = "macos")]
        sync_window_levels(app);
    }
}
