use std::{
    collections::{HashMap, VecDeque},
    sync::{Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::ShortcutState;

use crate::command_preferences::{self, CommandPreferenceStore};
use crate::context::{self, ContextFile, ContextImage, ContextSnapshot};
use crate::platform::{self, AppEntry, FocusAnchor};
use crate::{agent, ai, extensions, node_service::NodeService, raycast, shortcut};

mod extension_agent;
mod geometry;
pub(crate) mod pinned;

pub(crate) const AGENT_WORKSPACE_WINDOW_LABEL: &str = "agent-workspace";
pub(crate) const DESKTOP_PET_WINDOW_LABEL: &str = "desktop-pet";
pub(crate) const SCREENSHOT_WINDOW_LABEL: &str = "screenshot";

#[derive(Default)]
struct AgentWorkspaceTarget(Mutex<Option<Value>>);

#[derive(Default)]
struct PendingScreenshot(Mutex<Option<CapturedScreenshot>>);

struct ScreenshotOverlaySession {
    id: String,
    png_bytes: Vec<u8>,
    rect: platform::ScreenRect,
    width: f64,
    height: f64,
    scale: f64,
    previous_focus: Option<FocusAnchor>,
    revealed_at: Option<Instant>,
}

#[derive(Default)]
struct ScreenshotOverlayState(Mutex<Option<ScreenshotOverlaySession>>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenshotOverlayMeta {
    id: String,
    width: f64,
    height: f64,
    scale: f64,
}

static SCREENSHOT_IN_PROGRESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPetResizeLayout {
    align_x: String,
    align_y: String,
}

#[derive(Default)]
struct DesktopPetAnchorState {
    mode: String,
    align_x: String,
    align_y: String,
    idle_pos: Option<(i32, i32)>,
    last_set_pos: Option<(i32, i32)>,
}

#[derive(Default)]
struct DesktopPetAnchor(Mutex<DesktopPetAnchorState>);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopNotificationSettings {
    #[serde(default = "default_notifications_enabled")]
    enabled: bool,
}

fn default_notifications_enabled() -> bool {
    true
}

impl Default for DesktopNotificationSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

#[derive(Default)]
struct NotificationDedup(Mutex<VecDeque<String>>);

#[derive(Default)]
struct TrayStatusState {
    item: Option<MenuItem<tauri::Wry>>,
    urgent_count: usize,
    active_count: usize,
    pending_inbox_count: usize,
}

#[derive(Default)]
struct TrayLiveMenu(Mutex<TrayStatusState>);

fn notification_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("notifications.json"))
}

fn load_notification_settings(app: &AppHandle) -> DesktopNotificationSettings {
    let Ok(path) = notification_settings_path(app) else {
        return DesktopNotificationSettings::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return DesktopNotificationSettings::default();
    };
    serde_json::from_str::<DesktopNotificationSettings>(&raw).unwrap_or_default()
}

fn store_notification_settings(
    app: &AppHandle,
    settings: DesktopNotificationSettings,
) -> Result<DesktopNotificationSettings, String> {
    let path = notification_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    Ok(settings)
}

pub(crate) fn open_workspace_from_notification(
    app: &AppHandle,
    target: Option<Value>,
) -> tauri::Result<()> {
    show_agent_workspace_window(app, target)
}

pub(crate) fn deliver_system_notification(
    app: &AppHandle,
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target: Option<Value>,
    allow_when_focused: bool,
) {
    let clean_id = id.trim();
    let clean_title = title.trim();
    if clean_id.is_empty() || clean_title.is_empty() {
        return;
    }
    if !load_notification_settings(app).enabled {
        return;
    }
    if !allow_when_focused {
        if let Some(ws) = app.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL) {
            let visible = ws.is_visible().unwrap_or(false);
            let focused = ws.is_focused().unwrap_or(false);
            if visible && focused {
                return;
            }
        }
    }
    let dedup = app.state::<NotificationDedup>();
    {
        let mut seen = dedup.0.lock().unwrap();
        if seen.iter().any(|existing| existing == clean_id) {
            return;
        }
        seen.push_back(clean_id.to_owned());
        while seen.len() > 256 {
            seen.pop_front();
        }
    }
    let target_json = target.and_then(|v| serde_json::to_string(&v).ok());
    platform::deliver_native_notification(
        clean_id,
        clean_title,
        subtitle.filter(|s| !s.trim().is_empty()),
        body.trim(),
        target_json.as_deref(),
    );
}

#[tauri::command]
fn desktop_notify(
    app: AppHandle,
    id: String,
    title: String,
    body: String,
    subtitle: Option<String>,
    target: Option<Value>,
    allow_when_focused: Option<bool>,
) {
    deliver_system_notification(
        &app,
        &id,
        &title,
        subtitle.as_deref(),
        &body,
        target,
        allow_when_focused.unwrap_or(false),
    );
}

#[tauri::command]
fn desktop_notification_settings(app: AppHandle) -> DesktopNotificationSettings {
    load_notification_settings(&app)
}

#[tauri::command]
fn desktop_notification_set_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<DesktopNotificationSettings, String> {
    let saved = store_notification_settings(&app, DesktopNotificationSettings { enabled })?;
    if enabled {
        platform::request_notification_permission();
    }
    Ok(saved)
}

#[tauri::command]
fn desktop_notification_test(_app: AppHandle) -> Result<(), String> {
    let id = format!("test:{}", uuid::Uuid::new_v4());
    let target = serde_json::json!({ "section": "inbox" });
    let target_json = serde_json::to_string(&target).ok();
    platform::deliver_native_notification(
        &id,
        "Keyline 通知已就绪",
        Some("系统提醒"),
        "任务交付或需要拍板时会通过这里第一时间通知你。",
        target_json.as_deref(),
    );
    Ok(())
}

#[tauri::command]
fn tray_update_status(
    app: AppHandle,
    active_count: usize,
    urgent_count: usize,
    pending_inbox_count: usize,
) {
    let (tray_title, tooltip, menu_label) = if urgent_count > 0 {
        let mut detail = format!("{urgent_count} 项待拍板");
        if active_count > 0 {
            detail.push_str(&format!(" · {active_count} 项推进中"));
        }
        (
            format!(" · {urgent_count}"),
            format!("Keyline · {detail}"),
            format!("收件箱：{detail}"),
        )
    } else if active_count > 0 {
        let mut detail = format!("{active_count} 项推进中");
        if pending_inbox_count > 0 {
            detail.push_str(&format!(" · {pending_inbox_count} 项待验收"));
        }
        (
            format!(" {active_count}"),
            format!("Keyline · {detail}"),
            format!("任务状态：{detail}"),
        )
    } else if pending_inbox_count > 0 {
        (
            format!(" · {pending_inbox_count}"),
            format!("Keyline · {pending_inbox_count} 项待验收"),
            format!("收件箱：{pending_inbox_count} 项待验收"),
        )
    } else {
        (
            String::new(),
            "Keyline · 待命中".to_owned(),
            "状态：全部空闲，待命中".to_owned(),
        )
    };

    if let Some(tray) = app.tray_by_id(shortcut::TRAY_ID) {
        #[cfg(target_os = "macos")]
        {
            let _ = tray.set_title(if tray_title.is_empty() {
                None
            } else {
                Some(tray_title.as_str())
            });
        }
        #[cfg(not(target_os = "macos"))]
        let _ = tray_title;
        let _ = tray.set_tooltip(Some(tooltip.as_str()));
    }

    let state = app.state::<TrayLiveMenu>();
    let mut guard = state.0.lock().unwrap();
    guard.urgent_count = urgent_count;
    guard.active_count = active_count;
    guard.pending_inbox_count = pending_inbox_count;
    if let Some(item) = &guard.item {
        let _ = item.set_text(&menu_label);
    }
}

fn default_desktop_pet_name() -> String {
    "Keyline".to_owned()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPetSettings {
    #[serde(default = "default_desktop_pet_name")]
    name: String,
    #[serde(default)]
    show_on_startup: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mofli: Option<Value>,
}

impl Default for DesktopPetSettings {
    fn default() -> Self {
        Self {
            name: default_desktop_pet_name(),
            show_on_startup: false,
            mofli: None,
        }
    }
}

fn desktop_pet_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("desktop-pet.json"))
}

fn load_desktop_pet_settings(app: &AppHandle) -> DesktopPetSettings {
    let Ok(path) = desktop_pet_settings_path(app) else {
        return DesktopPetSettings::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return DesktopPetSettings::default();
    };
    let mut parsed = serde_json::from_str::<DesktopPetSettings>(&raw).unwrap_or_default();
    if parsed.name.trim().is_empty() {
        parsed.name = default_desktop_pet_name();
    }
    parsed
}

fn store_desktop_pet_settings(
    app: &AppHandle,
    mut settings: DesktopPetSettings,
) -> Result<DesktopPetSettings, String> {
    let trimmed = settings.name.trim();
    settings.name = if trimmed.is_empty() {
        default_desktop_pet_name()
    } else {
        trimmed.chars().take(40).collect()
    };
    if let Some(mofli) = &settings.mofli {
        if !mofli.is_object() {
            return Err("桌宠形象配置必须是有效对象。".into());
        }
        let encoded = serde_json::to_string(mofli).map_err(|e| e.to_string())?;
        if encoded.len() > 64_000 {
            return Err("桌宠形象配置体积超过 64 KB 上限。".into());
        }
    }
    let path = desktop_pet_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "desktop-pet-config", &settings);
    let _ = app.emit_to("settings", "desktop-pet-config", &settings);
    let _ = app.emit_to(DESKTOP_PET_WINDOW_LABEL, "desktop-pet-config", &settings);
    Ok(settings)
}

#[cfg(target_os = "macos")]
const PANEL_OPEN_DURATION: Duration = Duration::from_millis(170);
const PANEL_CLOSE_DURATION: Duration = Duration::from_millis(110);
const CONTEXT_WIDTH: f64 = 354.0;
const CONTEXT_MENU_HEIGHT: u32 = 52;
const CONTEXT_DETAIL_HEIGHT: u32 = 272;
const CONTEXT_HANDOFF_LIMIT: usize = 2 * 1024 * 1024;

#[cfg(not(target_os = "macos"))]
static EXTENSION_MANAGER_OPENING: Mutex<()> = Mutex::new(());

#[derive(Default)]
struct Catalog(Mutex<Option<Result<Vec<AppEntry>, String>>>, Condvar);

#[derive(Default)]
struct PreviousFocus(Mutex<Option<FocusAnchor>>);

#[derive(Default)]
struct LauncherSuspended(Mutex<bool>);

#[derive(Default)]
struct ContextPanel(Mutex<Option<OpenContext>>);

struct OpenContext {
    id: String,
    snapshot: ContextSnapshot,
    previous_focus: Option<FocusAnchor>,
    inherits_launcher_focus: bool,
    point: PhysicalPosition<i32>,
    handing_off: bool,
}

#[derive(Default)]
struct LauncherContext(Mutex<Option<ActiveHandoff>>);

struct ActiveHandoff {
    id: String,
    snapshot: ContextSnapshot,
    target: Option<HandoffTarget>,
    raycast_session: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum HandoffTarget {
    Agent {
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "agentId")]
        agent_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "channelId")]
        channel_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "promptText")]
        prompt_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "sendImmediately")]
        send_immediately: Option<bool>,
    },
    Registered {
        command: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<Value>,
    },
    Raycast {
        view: Value,
    },
}

impl HandoffTarget {
    fn byte_limit(&self) -> usize {
        if matches!(self, Self::Raycast { .. }) {
            raycast::CONTEXT_HANDOFF_LIMIT
        } else {
            CONTEXT_HANDOFF_LIMIT
        }
    }

    fn live_view(&self) -> Result<Option<(&str, &str)>, String> {
        let Self::Raycast { view } = self else {
            return Ok(None);
        };
        let command = view
            .get("command")
            .and_then(|command| command.get("id"))
            .and_then(Value::as_str)
            .ok_or("扩展命令无效。")?;
        let session = view
            .get("session")
            .and_then(Value::as_str)
            .ok_or("扩展视图会话无效。")?;
        if !view
            .get("result")
            .and_then(|result| result.get("view"))
            .is_some_and(Value::is_object)
        {
            return Err("扩展没有可以移交的视图。".into());
        }
        Ok(Some((command, session)))
    }
}

#[derive(Default)]
struct ClosingPanels(Mutex<HashMap<String, Instant>>);

#[derive(Serialize)]
struct AppResult {
    id: usize,
    name: String,
    alias: String,
    location: String,
    icon: Option<String>,
}

#[tauri::command]
fn app_catalog(catalog: State<'_, Catalog>) -> Result<Option<Vec<AppResult>>, String> {
    match catalog.0.lock().unwrap().as_ref() {
        None => Ok(None),
        Some(Err(error)) => Err(error.clone()),
        Some(Ok(entries)) => Ok(Some(
            entries
                .iter()
                .enumerate()
                .map(|(id, entry)| AppResult {
                    id,
                    name: entry.name.clone(),
                    alias: entry.alias.clone(),
                    location: entry.location.clone(),
                    icon: entry.icon.clone(),
                })
                .collect(),
        )),
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn read_application_catalog<T>(
    app: &AppHandle,
    read: impl FnOnce(&[AppEntry]) -> T,
) -> Result<T, String> {
    let catalog = app.state::<Catalog>();
    let entries = catalog.0.lock().map_err(|error| error.to_string())?;
    let (entries, _) = catalog
        .1
        .wait_timeout_while(entries, Duration::from_secs(10), |entries| {
            entries.is_none()
        })
        .map_err(|error| error.to_string())?;
    match entries.as_ref() {
        Some(Ok(entries)) => Ok(read(entries)),
        Some(Err(error)) => Err(error.clone()),
        None => Err("应用索引仍在加载，请重新加载列表。".into()),
    }
}

#[tauri::command]
fn desktop_material(window: WebviewWindow) -> &'static str {
    match window.label() {
        "launcher" | "context" => platform::desktop_material(),
        #[cfg(target_os = "macos")]
        "settings" | extensions::MANAGER_WINDOW_LABEL | AGENT_WORKSPACE_WINDOW_LABEL => {
            platform::desktop_material()
        }
        #[cfg(target_os = "macos")]
        label if pinned::is_pinned_label(label) => platform::desktop_material(),
        _ => "native",
    }
}

#[tauri::command]
async fn system_colors(window: WebviewWindow) -> Option<platform::SystemColors> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                let _ = send.try_send(platform::read_system_colors(&target));
            })
            .ok()?;
        result.recv().await.flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|_| "无法写入剪贴板。".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VisibleContextSnapshot {
    context_id: String,
    #[serde(flatten)]
    snapshot: ContextSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    selected_image: Option<ContextImage>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    selected_files: Vec<ContextFile>,
}

impl VisibleContextSnapshot {
    fn new(context_id: String, mut snapshot: ContextSnapshot) -> Self {
        let selected_image = snapshot.selected_image.take();
        let selected_files = std::mem::take(&mut snapshot.selected_files);
        Self {
            context_id,
            snapshot,
            selected_image,
            selected_files,
        }
    }
}

#[derive(Serialize)]
struct ContextHandoff {
    target: HandoffTarget,
    snapshot: VisibleContextSnapshot,
}

#[tauri::command]
fn context_snapshot(window: WebviewWindow) -> Option<VisibleContextSnapshot> {
    if window.label() != "context" {
        return None;
    }
    let state = window.state::<ContextPanel>();
    let panel = state.0.lock().unwrap();
    let context = panel.as_ref().filter(|context| !context.handing_off)?;
    Some(VisibleContextSnapshot::new(
        context.id.clone(),
        context.snapshot.clone(),
    ))
}

#[tauri::command]
fn take_context_handoff(window: WebviewWindow) -> Option<ContextHandoff> {
    if window.label() != "launcher" {
        return None;
    }
    let state = window.state::<LauncherContext>();
    let mut pending = state.0.lock().unwrap();
    let context = pending.as_mut()?;
    Some(ContextHandoff {
        target: context.target.take()?,
        snapshot: VisibleContextSnapshot::new(context.id.clone(), context.snapshot.clone()),
    })
}

#[tauri::command]
async fn context_image(window: WebviewWindow, id: String) -> Result<tauri::ipc::Response, String> {
    let image = if window.label() == "launcher" {
        let state = window.state::<LauncherContext>();
        let mut pending = state.0.lock().unwrap();
        pending
            .as_mut()
            .filter(|context| context.target.is_none())
            .and_then(|context| {
                context
                    .snapshot
                    .selected_image
                    .as_ref()
                    .filter(|image| image.id == id)?;
                context.snapshot.selected_image.take()
            })
    } else {
        active_context(&window).and_then(|snapshot| snapshot.selected_image)
    }
    .filter(|image| image.id == id)
    .ok_or("随境图片已不可用。")?;
    Ok(tauri::ipc::Response::new(image.bytes.to_vec()))
}

pub(crate) fn active_context(window: &WebviewWindow) -> Option<ContextSnapshot> {
    if window.label() != "context" {
        return None;
    }
    let state = window.state::<ContextPanel>();
    let snapshot = state
        .0
        .lock()
        .unwrap()
        .as_ref()
        .filter(|context| !context.handing_off)
        .map(|context| context.snapshot.clone());
    snapshot
}

pub(crate) fn active_context_for_id(
    window: &WebviewWindow,
    context_id: &str,
) -> Option<ContextSnapshot> {
    if window.label() != "context" {
        return None;
    }
    let state = window.state::<ContextPanel>();
    let snapshot = state
        .0
        .lock()
        .unwrap()
        .as_ref()
        .filter(|context| !context.handing_off && context.id == context_id)
        .map(|context| context.snapshot.clone());
    snapshot
}

pub(crate) fn transferred_context(
    window: &WebviewWindow,
    session: &str,
) -> Option<ContextSnapshot> {
    if window.label() != "launcher" {
        return None;
    }
    let state = window.state::<LauncherContext>();
    let pending = state.0.lock().unwrap();
    pending
        .as_ref()
        .filter(|context| context.raycast_session.as_deref() == Some(session))
        .map(|context| context.snapshot.clone())
}

#[tauri::command]
async fn open_context_in_launcher(
    window: WebviewWindow,
    context_id: String,
    target: HandoffTarget,
) -> Result<(), String> {
    if window.label() != "context" {
        return Err("随境面板当前未打开。".into());
    }
    let data = serde_json::to_vec(&target).map_err(|error| error.to_string())?;
    if data.len() > target.byte_limit() {
        return Err("扩展视图内容超出可移交的大小。".into());
    }
    let (send, mut result) = tauri::async_runtime::channel(1);
    let context = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.try_send(handoff_context(&context, context_id, target));
        })
        .map_err(|error| error.to_string())?;
    result.recv().await.ok_or("无法打开主面板。")?
}

fn handoff_context(
    window: &WebviewWindow,
    context_id: String,
    target: HandoffTarget,
) -> Result<(), String> {
    let app = window.app_handle();
    let launcher = app.get_webview_window("launcher").ok_or("找不到主面板。")?;
    let live_view = target.live_view()?;
    let visible = launcher.is_visible().map_err(|error| error.to_string())?;
    if app
        .state::<ClosingPanels>()
        .0
        .lock()
        .unwrap()
        .contains_key("context")
    {
        return Err("随境面板当前未打开。".into());
    }
    let state = app.state::<ContextPanel>();
    if let HandoffTarget::Agent {
        agent_id,
        channel_id,
        prompt_text,
        send_immediately,
    } = target
    {
        let snapshot = {
            let mut active = state.0.lock().unwrap();
            let context = active
                .as_mut()
                .filter(|context| context.id == context_id && !context.handing_off)
                .ok_or("随境内容已更新，请重新打开。")?;
            if prompt_text.as_deref().is_none_or(|t| t.trim().is_empty())
                && context.snapshot.selected_image.is_none()
                && context.snapshot.selected_files.is_empty()
                && context
                    .snapshot
                    .selected_text
                    .as_deref()
                    .is_none_or(|text| text.trim().is_empty())
            {
                return Err("当前没有可交给 Agent 的选中内容。".into());
            }
            context.handing_off = true;
            context.snapshot.clone()
        };
        app.state::<agent::AgentState>()
            .remember_context(&context_id, &snapshot);
        let mut attachments = Vec::new();
        if !(snapshot.app_id == "com.apple.finder" && !snapshot.selected_files.is_empty()) {
            if let Some(image) = &snapshot.selected_image {
                attachments.push(serde_json::json!({
                    "id": image.id,
                    "name": image.name,
                    "type": image.mime,
                    "contextId": context_id,
                }));
            }
        }
        for file in &snapshot.selected_files {
            attachments.push(serde_json::json!({
                "id": file.id,
                "name": file.name,
                "type": file.mime,
                "contextId": context_id,
            }));
        }
        let draft_text = prompt_text
            .filter(|t| !t.trim().is_empty())
            .or_else(|| snapshot.selected_text.clone())
            .unwrap_or_default();
        let payload = serde_json::json!({
            "section": "chat",
            "agentId": agent_id,
            "channelId": channel_id,
            "draftText": draft_text,
            "sendImmediately": send_immediately.unwrap_or(false),
            "attachments": attachments,
        });
        if let Err(error) = close_panel(window, false) {
            eprintln!("Could not close context after agent handoff: {error}");
        }
        return show_agent_workspace_window(app, Some(payload)).map_err(|error| error.to_string());
    }
    let (source_focus, inherits_launcher_focus) = {
        let mut active = state.0.lock().unwrap();
        let context = active
            .as_mut()
            .filter(|context| context.id == context_id && !context.handing_off)
            .ok_or("随境内容已更新，请重新打开。")?;
        // Showing the launcher can deliver a native focus-loss event synchronously.
        context.handing_off = true;
        (
            context.previous_focus.take(),
            context.inherits_launcher_focus,
        )
    };
    let previous_focus = app.state::<PreviousFocus>();
    // Install the focus anchor before showing the launcher, including clearing a stale anchor
    // if the context originated in a different Keyline window.
    let old_focus = (!inherits_launcher_focus)
        .then(|| std::mem::replace(&mut *previous_focus.0.lock().unwrap(), source_focus));
    if !visible {
        if let Err(error) = geometry::restore(&launcher, false) {
            eprintln!("Could not restore launcher geometry: {error}");
        }
    }
    let result = open_panel(&launcher, false)
        .map_err(|error| error.to_string())
        .and_then(|()| {
            if let Some((command, session)) = live_view {
                raycast::transfer_context_view(app, command, session)
            } else {
                raycast::open_window_views(app, "launcher");
                Ok(())
            }
        });
    if let Err(error) = result {
        let source_focus = old_focus
            .and_then(|old| std::mem::replace(&mut *previous_focus.0.lock().unwrap(), old));
        if let Some(context) = state
            .0
            .lock()
            .unwrap()
            .as_mut()
            .filter(|context| context.id == context_id)
        {
            context.handing_off = false;
            context.previous_focus = source_focus;
        }
        if !visible {
            let _ = launcher.hide();
        }
        #[cfg(target_os = "macos")]
        if context::is_passive_menu() {
            let _ = platform::show_context_menu(window);
        } else {
            let _ = window.set_focus();
        }
        #[cfg(not(target_os = "macos"))]
        let _ = window.set_focus();
        return Err(error);
    }
    let snapshot = state
        .0
        .lock()
        .unwrap()
        .as_ref()
        .filter(|context| context.id == context_id)
        .ok_or("随境面板当前未打开。")?
        .snapshot
        .clone();
    if matches!(target, HandoffTarget::Agent { .. }) {
        app.state::<agent::AgentState>()
            .remember_context(&context_id, &snapshot);
    }
    *app.state::<LauncherSuspended>().0.lock().unwrap() = false;
    *app.state::<LauncherContext>().0.lock().unwrap() = Some(ActiveHandoff {
        id: context_id,
        snapshot,
        raycast_session: live_view.map(|(_, session)| session.to_owned()),
        target: Some(target),
    });
    if let Err(error) = close_panel(window, false) {
        eprintln!("Could not close context after handoff: {error}");
    }
    launcher
        .emit_to("launcher", "context-handoff-ready", ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn dismiss_context(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "context" {
        return Err("随境面板当前未打开。".into());
    }
    if window
        .state::<ContextPanel>()
        .0
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|context| context.handing_off)
    {
        return Ok(());
    }
    close_panel(&window, true).map_err(|error| error.to_string())
}

#[tauri::command]
fn context_replace_selection(
    app: AppHandle,
    window: WebviewWindow,
    text: String,
) -> Result<bool, String> {
    if window.label() != "context" {
        return Err("随境面板当前未打开。".into());
    }
    app.clipboard()
        .write_text(text)
        .map_err(|_| "无法写入剪贴板。".to_owned())?;
    close_panel(&window, true).map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(90));
            let pasted = platform::synthesize_paste();
            let _ = tx.send(pasted);
        });
        return Ok(rx.recv_timeout(Duration::from_millis(400)).unwrap_or(false));
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CapturedScreenshot {
    name: String,
    mime_type: String,
    base64: String,
}

async fn capture_region_png_with_bytes() -> Result<Option<(CapturedScreenshot, Vec<u8>)>, String> {
    #[cfg(target_os = "macos")]
    {
        use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
        tauri::async_runtime::spawn_blocking(
            move || -> Result<Option<(CapturedScreenshot, Vec<u8>)>, String> {
                let id = uuid::Uuid::new_v4();
                let tmp_path = std::env::temp_dir().join(format!("keyline-shot-{id}.png"));
                let status = std::process::Command::new("/usr/sbin/screencapture")
                    .args(["-i", "-x"])
                    .arg(&tmp_path)
                    .status()
                    .map_err(|error| format!("无法启动系统截屏：{error}"))?;
                if !status.success() || !tmp_path.exists() {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Ok(None);
                }
                let bytes = std::fs::read(&tmp_path)
                    .map_err(|error| format!("读取截屏图片失败：{error}"))?;
                let _ = std::fs::remove_file(&tmp_path);
                if bytes.is_empty() {
                    return Ok(None);
                }
                if bytes.len() > 16 * 1024 * 1024 {
                    return Err("截屏图片超过 16 MB 限制，请框选更小区域。".into());
                }
                let stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let base64 = BASE64_STANDARD.encode(&bytes);
                Ok(Some((
                    CapturedScreenshot {
                        name: format!("screenshot-{stamp}.png"),
                        mime_type: "image/png".to_owned(),
                        base64,
                    },
                    bytes,
                )))
            },
        )
        .await
        .map_err(|_| "截屏任务异常中断。".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("当前系统暂不支持交互式区域截屏。".into())
    }
}

fn copy_png_bytes_to_clipboard(app: &AppHandle, bytes: &[u8]) {
    if let Ok(decoded) = image::load_from_memory(bytes) {
        let rgba = decoded.into_rgba8();
        let img = tauri::image::Image::new(rgba.as_raw(), rgba.width(), rgba.height());
        let _ = app.clipboard().write_image(&img);
    }
}

#[cfg(target_os = "macos")]
async fn capture_display_rect_png(rect: platform::ScreenRect) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let id = uuid::Uuid::new_v4();
        let tmp_path = std::env::temp_dir().join(format!("keyline-screen-{id}.png"));
        let region_arg = format!(
            "-R{},{},{},{}",
            rect.quartz_x.round() as i32,
            rect.quartz_y.round() as i32,
            rect.width.round().max(1.0) as i32,
            rect.height.round().max(1.0) as i32,
        );
        let status = std::process::Command::new("/usr/sbin/screencapture")
            .args(["-x", &region_arg])
            .arg(&tmp_path)
            .status()
            .map_err(|error| format!("无法捕获屏幕画面：{error}"))?;
        if !status.success() || !tmp_path.exists() {
            let _ = std::fs::remove_file(&tmp_path);
            return Err("屏幕捕获未成功。".into());
        }
        let bytes = std::fs::read(&tmp_path)
            .map_err(|error| format!("读取屏幕画面失败：{error}"))?;
        let _ = std::fs::remove_file(&tmp_path);
        if bytes.is_empty() {
            return Err("屏幕画面为空。".into());
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| "屏幕捕获任务异常中断。".to_owned())?
}

fn dismiss_screenshot_overlay_inner(app: &AppHandle, restore_focus: bool) {
    let previous_focus = app
        .state::<ScreenshotOverlayState>()
        .0
        .lock()
        .unwrap()
        .take()
        .and_then(|session| session.previous_focus);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(SCREENSHOT_WINDOW_LABEL) {
            let _ = window.hide();
            let _ = window.emit_to(SCREENSHOT_WINDOW_LABEL, "screenshot-session-cleared", ());
        }
        if restore_focus {
            if let Some(anchor) = previous_focus {
                platform::restore_focus(anchor);
            }
        }
    });
}

pub(crate) fn request_global_screenshot(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    if let Some(shot_window) = app.get_webview_window(SCREENSHOT_WINDOW_LABEL) {
        if shot_window.is_visible().unwrap_or(false) {
            dismiss_screenshot_overlay_inner(app, true);
            return;
        }
    }
    if SCREENSHOT_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        struct ResetGuard;
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                SCREENSHOT_IN_PROGRESS.store(false, Ordering::SeqCst);
            }
        }
        let _guard = ResetGuard;

        let mut hid_any = false;
        if let Some(launcher) = handle.get_webview_window("launcher") {
            if launcher.is_visible().unwrap_or(false) {
                let _ = launcher.hide();
                hid_any = true;
            }
        }
        if let Some(context_win) = handle.get_webview_window("context") {
            if context_win.is_visible().unwrap_or(false) {
                let _ = context_win.hide();
                hid_any = true;
            }
        }
        if hid_any {
            let _ = tauri::async_runtime::spawn_blocking(|| {
                std::thread::sleep(Duration::from_millis(75));
            })
            .await;
        }

        #[cfg(target_os = "macos")]
        {
            if crate::permissions::has_screen_recording_permission() {
                let (tx, mut rx) = tauri::async_runtime::channel(1);
                let _ = handle.run_on_main_thread(move || {
                    let _ = tx.try_send((platform::cursor_screen_rect(), platform::capture_focus()));
                });
                if let Some((Some(rect), previous_focus)) = rx.recv().await {
                    match capture_display_rect_png(rect).await {
                        Ok(png_bytes) => {
                            let id = uuid::Uuid::new_v4().to_string();
                            let meta = ScreenshotOverlayMeta {
                                id: id.clone(),
                                width: rect.width,
                                height: rect.height,
                                scale: rect.scale,
                            };
                            *handle.state::<ScreenshotOverlayState>().0.lock().unwrap() =
                                Some(ScreenshotOverlaySession {
                                    id: id.clone(),
                                    png_bytes,
                                    rect,
                                    width: rect.width,
                                    height: rect.height,
                                    scale: rect.scale,
                                    previous_focus,
                                    revealed_at: None,
                                });
                            let show_handle = handle.clone();
                            let _ = handle.run_on_main_thread(move || {
                                if let Some(shot_win) =
                                    show_handle.get_webview_window(SCREENSHOT_WINDOW_LABEL)
                                {
                                    if let Err(error) =
                                        platform::position_screenshot_overlay(&shot_win, rect)
                                    {
                                        eprintln!("Could not position screenshot overlay: {error}");
                                    }
                                    let _ = shot_win.emit_to(
                                        SCREENSHOT_WINDOW_LABEL,
                                        "screenshot-session-ready",
                                        meta,
                                    );
                                }
                            });
                            // Safety-net reveal: if macOS WKWebView defers hidden-window JS execution,
                            // reveal automatically after 220ms so the shortcut never appears unresponsive.
                            let watchdog_handle = handle.clone();
                            let watchdog_id = id;
                            tauri::async_runtime::spawn(async move {
                                let _ = tauri::async_runtime::spawn_blocking(|| {
                                    std::thread::sleep(Duration::from_millis(220));
                                })
                                .await;
                                let reveal_rect = {
                                    let state = watchdog_handle.state::<ScreenshotOverlayState>();
                                    let mut guard = state.0.lock().unwrap();
                                    match guard.as_mut() {
                                        Some(session)
                                            if session.id == watchdog_id
                                                && session.revealed_at.is_none() =>
                                        {
                                            session.revealed_at = Some(Instant::now());
                                            Some(session.rect)
                                        }
                                        _ => None,
                                    }
                                };
                                if let Some(rect) = reveal_rect {
                                    let reveal_handle = watchdog_handle.clone();
                                    let _ = watchdog_handle.run_on_main_thread(move || {
                                        if let Some(shot_win) = reveal_handle
                                            .get_webview_window(SCREENSHOT_WINDOW_LABEL)
                                        {
                                            let _ = platform::position_screenshot_overlay(
                                                &shot_win, rect,
                                            );
                                            if let Err(error) =
                                                platform::reveal_screenshot_overlay(&shot_win)
                                            {
                                                eprintln!(
                                                    "Could not reveal screenshot overlay (watchdog): {error}"
                                                );
                                            }
                                        }
                                    });
                                }
                            });
                            return;
                        }
                        Err(error) => {
                            eprintln!(
                                "Frozen screen capture failed ({error}), falling back to interactive capture"
                            );
                        }
                    }
                }
            } else {
                let _ = handle.run_on_main_thread(|| {
                    crate::permissions::request_screen_recording_prompt_once();
                });
            }
        }

        match capture_region_png_with_bytes().await {
            Ok(Some((shot, bytes))) => {
                copy_png_bytes_to_clipboard(&handle, &bytes);
                *handle.state::<PendingScreenshot>().0.lock().unwrap() = Some(shot.clone());
                let show_handle = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    *show_handle.state::<LauncherSuspended>().0.lock().unwrap() = false;
                    if let Err(error) = show_launcher(&show_handle) {
                        eprintln!("Could not show launcher after screenshot: {error}");
                    }
                    if let Some(launcher) = show_handle.get_webview_window("launcher") {
                        let _ = launcher.emit_to("launcher", "launcher-screenshot-captured", shot);
                    }
                });
            }
            Ok(None) => {}
            Err(error) => {
                eprintln!("Global screenshot failed: {error}");
            }
        }
    });
}

#[tauri::command]
fn screenshot_overlay_session(window: WebviewWindow) -> Option<ScreenshotOverlayMeta> {
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return None;
    }
    let state = window.state::<ScreenshotOverlayState>();
    let guard = state.0.lock().unwrap();
    guard.as_ref().map(|session| ScreenshotOverlayMeta {
        id: session.id.clone(),
        width: session.width,
        height: session.height,
        scale: session.scale,
    })
}

#[tauri::command]
async fn screenshot_overlay_image(
    window: WebviewWindow,
    session_id: String,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err("当前窗口无权读取截屏画面。".into());
    }
    let state = window.state::<ScreenshotOverlayState>();
    let guard = state.0.lock().unwrap();
    let Some(session) = guard.as_ref() else {
        return Err("当前没有进行中的截屏会话。".into());
    };
    if session.id != session_id {
        return Err("截屏会话已过期。".into());
    }
    Ok(tauri::ipc::Response::new(session.png_bytes.clone()))
}

#[tauri::command]
async fn screenshot_overlay_reveal(
    window: WebviewWindow,
    session_id: String,
) -> Result<(), String> {
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err("当前窗口无权显示截屏蒙层。".into());
    }
    let rect = {
        let state = window.state::<ScreenshotOverlayState>();
        let mut guard = state.0.lock().unwrap();
        let Some(session) = guard.as_mut() else {
            return Ok(());
        };
        if session.id != session_id {
            return Ok(());
        }
        session.revealed_at = Some(Instant::now());
        session.rect
    };
    let reveal_win = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = platform::position_screenshot_overlay(&reveal_win, rect);
            if let Err(error) = platform::reveal_screenshot_overlay(&reveal_win) {
                eprintln!("Could not reveal screenshot overlay: {error}");
            }
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn screenshot_overlay_copy_png(
    app: AppHandle,
    window: WebviewWindow,
    base64: String,
) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err("当前窗口无权写入截屏剪贴板。".into());
    }
    let bytes = BASE64_STANDARD
        .decode(base64.trim())
        .map_err(|_| "截屏图片编码无效。".to_owned())?;
    if bytes.is_empty() || bytes.len() > 24 * 1024 * 1024 {
        return Err("截屏图片大小超出限制。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        copy_png_bytes_to_clipboard(&app, &bytes);
    })
    .await
    .map_err(|_| "写入剪贴板失败。".to_owned())?;
    Ok(())
}

#[tauri::command]
fn screenshot_overlay_dismiss(
    app: AppHandle,
    window: WebviewWindow,
    restore_focus: Option<bool>,
) -> Result<(), String> {
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err("当前窗口无权关闭截屏蒙层。".into());
    }
    dismiss_screenshot_overlay_inner(&app, restore_focus.unwrap_or(true));
    Ok(())
}

#[tauri::command]
fn take_pending_screenshot(window: WebviewWindow) -> Option<CapturedScreenshot> {
    if window.label() != "launcher" {
        return None;
    }
    window
        .state::<PendingScreenshot>()
        .0
        .lock()
        .unwrap()
        .take()
}

#[tauri::command]
fn voice_dictation_start(
    app: AppHandle,
    window: WebviewWindow,
    locale: Option<String>,
) -> Result<(), String> {
    if !matches!(
        window.label(),
        "launcher"
            | SCREENSHOT_WINDOW_LABEL
            | AGENT_WORKSPACE_WINDOW_LABEL
            | DESKTOP_PET_WINDOW_LABEL
    ) {
        return Err("当前窗口不支持语音输入。".into());
    }
    platform::start_voice_dictation(&app, locale.as_deref())
}

#[tauri::command]
fn voice_dictation_stop(window: WebviewWindow) -> Result<(), String> {
    if !matches!(
        window.label(),
        "launcher"
            | SCREENSHOT_WINDOW_LABEL
            | AGENT_WORKSPACE_WINDOW_LABEL
            | DESKTOP_PET_WINDOW_LABEL
    ) {
        return Err("当前窗口不支持语音输入。".into());
    }
    platform::stop_voice_dictation();
    Ok(())
}

#[tauri::command]
async fn focus_context_detail(window: WebviewWindow, context_id: String) -> Result<(), String> {
    if window.label() != "context" {
        return Err("当前窗口不是随境面板。".into());
    }
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let detail = window.clone();
    window
        .run_on_main_thread(move || {
            let focus = || -> Result<(), String> {
                if !context_is_current(&detail, &context_id) {
                    return Err("随境操作已关闭。".into());
                }
                #[cfg(target_os = "macos")]
                {
                    platform::focus_interactive_window(&detail).map_err(|error| error.to_string())?;
                    context::set_passive_menu(&detail, None);
                }
                Ok(())
            };
            let _ = send.try_send(focus());
        })
        .map_err(|error| error.to_string())?;
    receive
        .recv()
        .await
        .ok_or_else(|| "无法打开随境操作。".to_owned())?
}

fn context_is_current(window: &WebviewWindow, id: &str) -> bool {
    if window
        .state::<ClosingPanels>()
        .0
        .lock()
        .unwrap()
        .contains_key("context")
    {
        return false;
    }
    window
        .state::<ContextPanel>()
        .0
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|context| context.id == id && !context.handing_off)
}

#[cfg(target_os = "macos")]
pub(crate) fn context_menu_input(app: &AppHandle, context_id: String, key: Option<&'static str>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("context") else {
            return;
        };
        if !context_is_current(&window, &context_id) {
            return;
        }
        if let Some(key) = key {
            if context::is_passive_menu() {
                let _ = window.emit(
                    "context-menu-key",
                    serde_json::json!({ "contextId": context_id, "key": key }),
                );
            }
        } else {
            let _ = close_panel(&window, false);
        }
    });
}

#[tauri::command]
fn set_context_panel_height(
    window: WebviewWindow,
    context_id: String,
    height: Option<u32>,
    action_bounds: Option<[f64; 4]>,
) -> Result<(), String> {
    if window.label() != "context" {
        return Err("随境面板当前未打开。".into());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = action_bounds;
    let panel_window = window.clone();
    window
        .run_on_main_thread(move || {
            let window = panel_window;
            let closing = window.state::<ClosingPanels>();
            if closing.0.lock().unwrap().contains_key(window.label())
                || !window.is_visible().unwrap_or(false)
            {
                return;
            }
            let panel = window.state::<ContextPanel>();
            let point = panel
                .0
                .lock()
                .unwrap()
                .as_ref()
                .filter(|context| context.id == context_id)
                .map(|context| context.point);
            if let Some(point) = point {
                let height = height
                    .map(|value| value.clamp(52, 440))
                    .unwrap_or(CONTEXT_DETAIL_HEIGHT);
                if let Err(error) = resize_context_panel(&window, point, height) {
                    eprintln!("Could not resize context panel: {error}");
                }
                #[cfg(target_os = "macos")]
                if let Ok(Some(bounds)) = platform::context_menu_bounds(&window) {
                    context::resize_passive_menu(&window, bounds, action_bounds);
                }
            }
        })
        .map_err(|error| error.to_string())
}

fn panel_needs_open(window: &WebviewWindow) -> tauri::Result<bool> {
    let closing = window.state::<ClosingPanels>();
    let is_closing = closing.0.lock().unwrap().contains_key(window.label());
    Ok(is_closing || !window.is_visible()? || !window.is_focused()?)
}

fn open_panel(window: &WebviewWindow, new_session: bool) -> tauri::Result<()> {
    window
        .state::<ClosingPanels>()
        .0
        .lock()
        .unwrap()
        .remove(window.label());

    #[cfg(target_os = "macos")]
    let animated = !platform::reduce_panel_motion();
    #[cfg(target_os = "macos")]
    if animated && !window.is_visible()? {
        platform::set_panel_opacity(window, 0.18)?;
    }

    if new_session {
        raycast::open_window_views(window.app_handle(), window.label());
    }
    let _ = window.emit_to(window.label(), "panel-motion", "opening");
    #[cfg(target_os = "macos")]
    if window.label() == "launcher" {
        platform::sync_pinned_window_levels(window.app_handle(), true, false);
    }
    #[cfg(target_os = "macos")]
    let shown = if window.label() == "context" {
        platform::show_context_menu(window)
    } else if window.label() == "launcher" {
        platform::focus_interactive_window(window)
    } else {
        window.show().and_then(|()| window.set_focus())
    };
    #[cfg(not(target_os = "macos"))]
    let shown = window.show().and_then(|()| window.set_focus());
    if new_session && shown.is_err() {
        raycast::close_window_views(window.app_handle(), window.label());
    }
    #[cfg(target_os = "macos")]
    if shown.is_err() && window.label() == "launcher" {
        pinned::sync_window_levels(window.app_handle());
    }

    #[cfg(target_os = "macos")]
    if shown.is_ok() && animated {
        if let Err(error) = platform::animate_panel_opacity(window, 1.0, PANEL_OPEN_DURATION) {
            eprintln!("Could not animate panel opening: {error}");
            platform::set_panel_opacity(window, 1.0)?;
        }
    } else {
        platform::set_panel_opacity(window, 1.0)?;
    }

    shown
}

fn finish_panel_close(window: &WebviewWindow, started: Instant) -> tauri::Result<()> {
    let closing = window.state::<ClosingPanels>();
    let mut pending = closing.0.lock().unwrap();
    if pending.get(window.label()) != Some(&started) {
        return Ok(());
    }
    pending.remove(window.label());
    drop(pending);

    if window.label() == "context" {
        window.state::<ContextPanel>().0.lock().unwrap().take();
        window.hide()?;
        window.emit("context-closed", ())
    } else {
        window.state::<PreviousFocus>().0.lock().unwrap().take();
        window.hide()?;
        #[cfg(target_os = "macos")]
        pinned::sync_window_levels(window.app_handle());
        window.emit("panel-closed", ())
    }
}

pub(crate) fn close_panel(window: &WebviewWindow, restore: bool) -> tauri::Result<()> {
    let closing = window.state::<ClosingPanels>();
    let started = Instant::now();
    {
        let mut pending = closing.0.lock().unwrap();
        if pending.contains_key(window.label()) {
            return Ok(());
        }
        pending.insert(window.label().to_owned(), started);
    }
    if window.label() == "launcher" {
        *window.state::<LauncherSuspended>().0.lock().unwrap() = false;
        window.state::<LauncherContext>().0.lock().unwrap().take();
        geometry::observe(window);
    }
    #[cfg(target_os = "macos")]
    if window.label() == "context" {
        context::set_passive_menu(window, None);
    }
    raycast::close_window_views(window.app_handle(), window.label());

    let animated = window.is_visible().unwrap_or(false) && !platform::reduce_panel_motion();
    if animated {
        let _ = window.emit_to(window.label(), "panel-motion", "closing");
        #[cfg(target_os = "macos")]
        if let Err(error) = platform::animate_panel_opacity(window, 0.0, PANEL_CLOSE_DURATION) {
            eprintln!("Could not animate panel closing: {error}");
        }
    }

    if restore && window.is_focused().unwrap_or(false) {
        let anchor = if window.label() == "context" {
            window
                .state::<ContextPanel>()
                .0
                .lock()
                .unwrap()
                .as_mut()
                .and_then(|context| context.previous_focus.take())
        } else {
            window.state::<PreviousFocus>().0.lock().unwrap().take()
        };
        if let Some(anchor) = anchor {
            platform::restore_focus(anchor);
        }
    }

    if !animated {
        return finish_panel_close(window, started);
    }

    let window = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        thread::sleep(PANEL_CLOSE_DURATION);
        let app = window.app_handle().clone();
        if let Err(error) = app.run_on_main_thread(move || {
            if let Err(error) = finish_panel_close(&window, started) {
                eprintln!("Could not close panel: {error}");
            }
        }) {
            eprintln!("Could not dispatch panel close: {error}");
        }
    });
    Ok(())
}

fn suspend_launcher(window: &WebviewWindow) -> tauri::Result<()> {
    if !window.is_visible()?
        || window.is_focused()?
        || platform::has_modal_dialog(window)
        || window
            .state::<ClosingPanels>()
            .0
            .lock()
            .unwrap()
            .contains_key(window.label())
    {
        return Ok(());
    }
    let suspended = window.state::<LauncherSuspended>();
    {
        let mut state = suspended.0.lock().unwrap();
        if *state {
            return Ok(());
        }
        *state = true;
    }
    geometry::observe(window);
    if let Err(error) = window.hide() {
        *suspended.0.lock().unwrap() = false;
        return Err(error);
    }
    #[cfg(target_os = "macos")]
    platform::sync_pinned_window_levels(window.app_handle(), false, true);
    Ok(())
}

pub(crate) fn show_context(
    app: &AppHandle,
    snapshot: ContextSnapshot,
    point: PhysicalPosition<i32>,
) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) = show_context_window(&handle, snapshot, point) {
            eprintln!("Could not show context panel: {error}");
        }
    }) {
        eprintln!("Could not dispatch context gesture: {error}");
    }
}

fn show_context_window(
    app: &AppHandle,
    snapshot: ContextSnapshot,
    point: PhysicalPosition<i32>,
) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("context") else {
        return Ok(());
    };
    if !panel_needs_open(&window)? {
        return Ok(());
    }
    resize_context_panel(&window, point, CONTEXT_MENU_HEIGHT)?;
    let previous_focus = platform::capture_focus();
    let inherits_launcher_focus = previous_focus.is_none()
        && app
            .get_webview_window("launcher")
            .is_some_and(|launcher| launcher.is_focused().unwrap_or(false));
    let id = uuid::Uuid::new_v4().to_string();
    *app.state::<ContextPanel>().0.lock().unwrap() = Some(OpenContext {
        id: id.clone(),
        snapshot,
        previous_focus,
        inherits_launcher_focus,
        point,
        handing_off: false,
    });
    if let Err(error) = open_panel(&window, true) {
        app.state::<ContextPanel>().0.lock().unwrap().take();
        return Err(error);
    }
    window.emit("context-opened", ())?;
    #[cfg(target_os = "macos")]
    if let Ok(Some(bounds)) = platform::context_menu_bounds(&window) {
        context::set_passive_menu(&window, Some((id, bounds)));
    }
    Ok(())
}

fn context_size(height: u32) -> LogicalSize<f64> {
    let gutter = platform::CONTEXT_SHADOW_INSET * 2.0;
    LogicalSize::new(CONTEXT_WIDTH + gutter, f64::from(height) + gutter)
}

fn resize_context_panel(
    window: &WebviewWindow,
    point: PhysicalPosition<i32>,
    height: u32,
) -> tauri::Result<()> {
    let monitor = window
        .monitor_from_point(f64::from(point.x), f64::from(point.y))?
        .or(window.primary_monitor()?);
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let logical_size = context_size(height);
    let size = logical_size.to_physical::<i32>(scale);
    let margin = (platform::CONTEXT_SHADOW_INSET * scale).round() as i32;
    let min_x = area.position.x - margin;
    let min_y = area.position.y - margin;
    let max_x = (area.position.x + area.size.width as i32 + margin - size.width).max(min_x);
    let max_y = (area.position.y + area.size.height as i32 + margin - size.height).max(min_y);
    let position = if cfg!(target_os = "macos") {
        point.to_logical::<f64>(1.0).to_physical::<i32>(scale)
    } else {
        point
    };
    let origin = PhysicalPosition::new(
        (position.x - margin).clamp(min_x, max_x),
        (position.y - margin).clamp(min_y, max_y),
    );
    platform::set_panel_frame(window, origin, logical_size, scale)
}

fn build_management_window(
    app: &AppHandle,
    label: &str,
    title: &str,
) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title(title)
        .inner_size(850.0, 580.0)
        .min_inner_size(540.0, 430.0)
        .center()
        .visible(false)
        .focused(false);
    #[cfg(target_os = "macos")]
    {
        let window = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(19.0, 28.0))
            .transparent(true)
            .build()?;
        if let Err(error) = platform::configure_management_sidebar(&window) {
            let _ = window.destroy();
            return Err(error);
        }
        Ok(window)
    }
    #[cfg(not(target_os = "macos"))]
    builder.build()
}

fn reveal_management_window(app: &AppHandle, window: &WebviewWindow) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("context") {
        if window.is_visible()? {
            close_panel(&window, false)?;
        }
    }
    if let Some(window) = app.get_webview_window("launcher") {
        if window.is_visible()? {
            close_panel(&window, false)?;
        }
    }
    if window.is_minimized()? {
        window.unminimize()?;
    }
    window.show()?;
    window.set_focus()
}

fn show_settings_window(app: &AppHandle, page: Option<&str>) -> tauri::Result<()> {
    let mut payload = serde_json::json!({ "section": "settings" });
    if let Some(page) = page {
        payload["settingsPage"] = serde_json::Value::String(page.to_owned());
    }
    show_agent_workspace_window(app, Some(payload))
}

#[tauri::command]
async fn show_settings(app: AppHandle, page: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(show_settings_window(&handle, page.as_deref()));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or("Keyline 设置未能打开。")?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            show_settings_window(&app, page.as_deref()).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

fn show_extension_manager_window(app: &AppHandle) -> tauri::Result<()> {
    let label = extensions::MANAGER_WINDOW_LABEL;
    let window = match app.get_webview_window(label) {
        Some(window) => window,
        None => build_management_window(app, label, "扩展管理")?,
    };
    reveal_management_window(app, &window)
}

#[tauri::command]
async fn show_extension_manager(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(show_extension_manager_window(&handle));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or("扩展管理窗口未能打开。")?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Creating WebView2 from a Windows UI callback can deadlock.
        tauri::async_runtime::spawn_blocking(move || {
            let _opening = EXTENSION_MANAGER_OPENING
                .lock()
                .map_err(|error| error.to_string())?;
            show_extension_manager_window(&app).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

fn workspace_window_title(app: &AppHandle) -> &'static str {
    if app.config().identifier == "dev.keyline.launcher.dev" {
        "Keyline Dev"
    } else {
        "Keyline 指挥台"
    }
}

fn should_show_workspace_on_launch<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let mut explicit_show = false;
    let mut background = false;
    for arg in args {
        let value = arg.as_ref();
        if value == "--show" {
            explicit_show = true;
        } else if value == "--background" || value == "--hidden" {
            background = true;
        }
    }
    explicit_show || !background
}

fn build_agent_workspace_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, AGENT_WORKSPACE_WINDOW_LABEL, WebviewUrl::default())
        .title(workspace_window_title(app))
        .inner_size(1220.0, 820.0)
        .min_inner_size(960.0, 720.0)
        .center()
        .visible(false)
        .focused(false);
    #[cfg(target_os = "macos")]
    {
        let window = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(22.0, 26.0))
            .transparent(false)
            .build()?;
        if let Err(error) = platform::configure_workspace_glass(&window) {
            let _ = window.destroy();
            return Err(error);
        }
        Ok(window)
    }
    #[cfg(not(target_os = "macos"))]
    builder.build()
}

fn show_agent_workspace_window(app: &AppHandle, target: Option<Value>) -> tauri::Result<()> {
    let window = match app.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL) {
        Some(window) => window,
        None => build_agent_workspace_window(app)?,
    };
    if let Some(payload) = target {
        *app.state::<AgentWorkspaceTarget>().0.lock().unwrap() = Some(payload.clone());
        let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "agent-workspace-open", payload);
    }
    reveal_management_window(app, &window)
}

#[tauri::command]
async fn agent_workspace_open(app: AppHandle, target: Option<Value>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(show_agent_workspace_window(&handle, target));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or("多智能体工作台窗口未能打开。")?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            show_agent_workspace_window(&app, target).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

const DESKTOP_PET_COMPACT_W: f64 = 108.0;
const DESKTOP_PET_COMPACT_H: f64 = 126.0;

fn emit_desktop_pet_state(app: &AppHandle, visible: bool) {
    let payload = serde_json::json!({ "visible": visible });
    let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "desktop-pet-state", payload.clone());
    let _ = app.emit_to("settings", "desktop-pet-state", payload.clone());
    let _ = app.emit_to(DESKTOP_PET_WINDOW_LABEL, "desktop-pet-state", payload);
}

fn build_desktop_pet_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let window = WebviewWindowBuilder::new(app, DESKTOP_PET_WINDOW_LABEL, WebviewUrl::default())
        .title("Keyline 桌面宠物")
        .inner_size(DESKTOP_PET_COMPACT_W, DESKTOP_PET_COMPACT_H)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .shadow(false)
        .transparent(true)
        .visible(false)
        .focused(false)
        .build()?;
    #[cfg(target_os = "macos")]
    {
        if let Err(error) = platform::configure_desktop_pet_window(&window) {
            let _ = window.destroy();
            return Err(error);
        }
    }
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let phys_w = (DESKTOP_PET_COMPACT_W * scale).round() as i32;
        let phys_h = (DESKTOP_PET_COMPACT_H * scale).round() as i32;
        let margin_x = (10.0 * scale).round() as i32;
        let margin_y = (8.0 * scale).round() as i32;
        let x = area.position.x + area.size.width as i32 - phys_w - margin_x;
        let y = area.position.y + area.size.height as i32 - phys_h - margin_y;
        let _ = window.set_position(PhysicalPosition::new(x.max(area.position.x), y.max(area.position.y)));
    }
    Ok(window)
}

fn show_desktop_pet_window(app: &AppHandle) -> tauri::Result<()> {
    let window = match app.get_webview_window(DESKTOP_PET_WINDOW_LABEL) {
        Some(window) => window,
        None => build_desktop_pet_window(app)?,
    };
    window.show()?;
    emit_desktop_pet_state(app, true);
    Ok(())
}

fn hide_desktop_pet_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(DESKTOP_PET_WINDOW_LABEL) {
        window.hide()?;
    }
    emit_desktop_pet_state(app, false);
    Ok(())
}

fn toggle_desktop_pet_window(app: &AppHandle) -> tauri::Result<bool> {
    if let Some(window) = app.get_webview_window(DESKTOP_PET_WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            hide_desktop_pet_window(app)?;
            return Ok(false);
        }
    }
    show_desktop_pet_window(app)?;
    Ok(true)
}

#[tauri::command]
fn desktop_pet_settings(app: AppHandle) -> DesktopPetSettings {
    load_desktop_pet_settings(&app)
}

#[tauri::command]
fn desktop_pet_save_settings(
    app: AppHandle,
    settings: DesktopPetSettings,
) -> Result<DesktopPetSettings, String> {
    store_desktop_pet_settings(&app, settings)
}

#[tauri::command]
async fn desktop_pet_toggle(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(toggle_desktop_pet_window(&handle));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or("桌面宠物窗口切换失败。")?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            toggle_desktop_pet_window(&app).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[tauri::command]
async fn desktop_pet_show(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(show_desktop_pet_window(&handle));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or("桌面宠物窗口未能打开。")?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            show_desktop_pet_window(&app).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[tauri::command]
fn desktop_pet_hide(app: AppHandle) -> Result<(), String> {
    hide_desktop_pet_window(&app).map_err(|error| error.to_string())
}

#[tauri::command]
fn desktop_pet_is_visible(app: AppHandle) -> bool {
    app.get_webview_window(DESKTOP_PET_WINDOW_LABEL)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn desktop_pet_resize(
    window: WebviewWindow,
    width: f64,
    height: f64,
    mode: Option<String>,
) -> Result<DesktopPetResizeLayout, String> {
    if window.label() != DESKTOP_PET_WINDOW_LABEL {
        return Err("只能在桌面宠物窗口调整大小。".into());
    }
    let next_w = width.clamp(92.0, 420.0);
    let next_h = height.clamp(92.0, 540.0);
    let next_mode = mode.unwrap_or_else(|| {
        if next_w <= 150.0 && next_h <= 160.0 {
            "idle".into()
        } else {
            "expanded".into()
        }
    });
    let scale = window.scale_factor().unwrap_or(1.0);
    let prev_pos = window.outer_position().ok();
    let prev_size = window.outer_size().ok();
    let work_area = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| *m.work_area());

    let anchor_state = window.state::<DesktopPetAnchor>();
    let mut anchor = anchor_state.0.lock().unwrap();
    let prev_mode = if anchor.mode.is_empty() {
        "idle".to_owned()
    } else {
        anchor.mode.clone()
    };
    let dragged = match (prev_pos, anchor.last_set_pos) {
        (Some(pos), Some((lx, ly))) => (pos.x - lx).abs() > 4 || (pos.y - ly).abs() > 4,
        _ => false,
    };

    let (align_x, align_y) = if next_mode == "idle" {
        let ax = if anchor.align_x.is_empty() {
            "center".to_owned()
        } else {
            anchor.align_x.clone()
        };
        let ay = if anchor.align_y.is_empty() {
            "bottom".to_owned()
        } else {
            anchor.align_y.clone()
        };
        (ax, ay)
    } else if prev_mode == "idle" || dragged || anchor.align_x.is_empty() {
        if prev_mode == "idle" {
            anchor.idle_pos = prev_pos.map(|p| (p.x, p.y));
        } else if dragged {
            anchor.idle_pos = None;
        }
        let mut ax = "center".to_owned();
        let mut ay = "bottom".to_owned();
        if let (Some(pos), Some(size), Some(area)) = (prev_pos, prev_size, work_area) {
            let left_gap = pos.x - area.position.x;
            let right_gap =
                (area.position.x + area.size.width as i32) - (pos.x + size.width as i32);
            let top_gap = pos.y - area.position.y;
            let edge_x_thresh = (110.0 * scale).round() as i32;
            let edge_y_thresh = (210.0 * scale).round() as i32;
            if right_gap <= edge_x_thresh && right_gap <= left_gap {
                ax = "right".into();
            } else if left_gap <= edge_x_thresh {
                ax = "left".into();
            }
            if top_gap <= edge_y_thresh {
                ay = "top".into();
            }
        }
        anchor.align_x = ax.clone();
        anchor.align_y = ay.clone();
        (ax, ay)
    } else {
        (anchor.align_x.clone(), anchor.align_y.clone())
    };

    let next_phys_w = (next_w * scale).round() as i32;
    let next_phys_h = (next_h * scale).round() as i32;

    let computed_target = if next_mode == "idle" && prev_mode != "idle" && !dragged {
        if let Some((ix, iy)) = anchor.idle_pos {
            Some((ix, iy))
        } else {
            prev_pos.zip(prev_size).map(|(pos, size)| {
                let tx = match align_x.as_str() {
                    "right" => pos.x + size.width as i32 - next_phys_w,
                    "left" => pos.x,
                    _ => pos.x + (size.width as i32) / 2 - next_phys_w / 2,
                };
                let ty = match align_y.as_str() {
                    "top" => pos.y,
                    _ => pos.y + size.height as i32 - next_phys_h,
                };
                (tx, ty)
            })
        }
    } else {
        prev_pos.zip(prev_size).map(|(pos, size)| {
            let tx = match align_x.as_str() {
                "right" => pos.x + size.width as i32 - next_phys_w,
                "left" => pos.x,
                _ => pos.x + (size.width as i32) / 2 - next_phys_w / 2,
            };
            let ty = match align_y.as_str() {
                "top" => pos.y,
                _ => pos.y + size.height as i32 - next_phys_h,
            };
            (tx, ty)
        })
    };

    let clamped_target = computed_target.map(|(mut tx, mut ty)| {
        if let Some(area) = work_area {
            let min_x = area.position.x;
            let max_x = area.position.x + area.size.width as i32 - next_phys_w;
            let min_y = area.position.y;
            let max_y = area.position.y + area.size.height as i32 - next_phys_h;
            tx = tx.clamp(min_x, max_x.max(min_x));
            ty = ty.clamp(min_y, max_y.max(min_y));
        }
        (tx, ty)
    });

    anchor.mode = next_mode.clone();
    if next_mode == "idle" {
        anchor.idle_pos = None;
        anchor.align_x = "center".into();
        anchor.align_y = "bottom".into();
    }
    drop(anchor);

    window
        .set_size(LogicalSize::new(next_w, next_h))
        .map_err(|error| error.to_string())?;
    if let Some((tx, ty)) = clamped_target {
        let _ = window.set_position(PhysicalPosition::new(tx, ty));
    }
    let settled_pos = window
        .outer_position()
        .ok()
        .map(|p| (p.x, p.y))
        .or(clamped_target);
    anchor_state.0.lock().unwrap().last_set_pos = settled_pos;

    Ok(DesktopPetResizeLayout {
        align_x: if next_mode == "expanded" {
            align_x
        } else {
            "center".into()
        },
        align_y: if next_mode == "idle" {
            "bottom".into()
        } else {
            align_y
        },
    })
}

#[tauri::command]
fn agent_workspace_take_target(window: WebviewWindow) -> Option<Value> {
    if window.label() != AGENT_WORKSPACE_WINDOW_LABEL {
        return None;
    }
    window.state::<AgentWorkspaceTarget>().0.lock().unwrap().take()
}

#[tauri::command]
fn agent_workspace_set_always_on_top(
    window: WebviewWindow,
    always_on_top: bool,
) -> Result<(), String> {
    if window.label() != AGENT_WORKSPACE_WINDOW_LABEL {
        return Err("只能在多智能体工作台窗口切换置顶。".into());
    }
    window
        .set_always_on_top(always_on_top)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn dismiss_settings(window: WebviewWindow) -> Result<(), String> {
    if !matches!(
        window.label(),
        "settings" | extensions::MANAGER_WINDOW_LABEL | AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err("管理窗口当前未打开。".into());
    }
    window.hide().map_err(|error| error.to_string())
}

#[tauri::command]
fn dismiss_launcher(window: WebviewWindow) -> Result<(), String> {
    close_panel(&window, true).map_err(|error| error.to_string())
}

#[tauri::command]
fn launch_app(id: usize, window: WebviewWindow, catalog: State<'_, Catalog>) -> Result<(), String> {
    let target = catalog
        .0
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|result| result.as_ref().ok())
        .and_then(|entries| entries.get(id))
        .map(|app| app.target.clone())
        .ok_or("应用不在当前列表中。")?;
    platform::open_app(&target)?;
    close_panel(&window, false).map_err(|error| error.to_string())
}

#[tauri::command]
fn resize_launcher(
    window: WebviewWindow,
    width: f64,
    height: f64,
    animate: Option<bool>,
) -> Result<(), String> {
    if window.label() != "launcher" || !width.is_finite() || !height.is_finite() {
        return Err("Keyline 窗口尺寸无效。".into());
    }
    let launcher = window.clone();
    let should_animate = animate.unwrap_or(false);
    window
        .run_on_main_thread(move || {
            if let Err(error) = geometry::resize(&launcher, width, height, should_animate) {
                eprintln!("Could not resize launcher: {error}");
            }
        })
        .map_err(|error| error.to_string())
}

fn show_launcher(app: &AppHandle) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("launcher") else {
        return Ok(());
    };
    if !panel_needs_open(&window)? {
        return Ok(());
    }

    *app.state::<PreviousFocus>().0.lock().unwrap() = platform::capture_focus();
    let suspended = window.state::<LauncherSuspended>();
    let resume = *suspended.0.lock().unwrap();
    if !window.is_visible()? {
        if let Err(error) = geometry::restore(&window, resume) {
            eprintln!("Could not restore launcher geometry: {error}");
        }
    }
    open_panel(&window, !resume)?;
    if resume {
        *suspended.0.lock().unwrap() = false;
        window.emit("panel-resumed", ())
    } else {
        app.state::<LauncherContext>().0.lock().unwrap().take();
        window.emit("panel-opened", ())
    }
}

pub(crate) fn request_show(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) = show_launcher(&handle) {
            eprintln!("Could not show launcher: {error}");
        }
    }) {
        eprintln!("Could not dispatch launcher action: {error}");
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(Catalog::default())
        .manage(PreviousFocus::default())
        .manage(LauncherSuspended::default())
        .manage(geometry::LauncherGeometry::default())
        .manage(shortcut::LauncherShortcut::default())
        .manage(shortcut::ScreenshotShortcut::default())
        .manage(PendingScreenshot::default())
        .manage(ScreenshotOverlayState::default())
        .manage(ContextPanel::default())
        .manage(CommandPreferenceStore::default())
        .manage(LauncherContext::default())
        .manage(AgentWorkspaceTarget::default())
        .manage(DesktopPetAnchor::default())
        .manage(NotificationDedup::default())
        .manage(TrayLiveMenu::default())
        .manage(extension_agent::PendingDraft::default())
        .manage(ClosingPanels::default())
        .manage(pinned::PinnedExtensions::default())
        .manage(NodeService::default())
        .manage(agent::AgentState::default())
        .manage(extensions::ExtensionStore::default())
        .manage(extensions::agent_plugins::PendingMatches::default())
        .manage(extensions::web_commands::PendingCommands::default())
        .manage(extensions::files::FileSaveState::default())
        .manage(crate::system_clipboard::SystemClipboard::default())
        .manage(raycast::RaycastWorkers::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        if shortcut::matches(app, shortcut) {
                            request_show(app);
                        } else if shortcut::matches_screenshot(app, shortcut) {
                            request_global_screenshot(app);
                        }
                    }
                })
                .build(),
        )
        .register_asynchronous_uri_scheme_protocol(
            extensions::custom_views::SCHEME,
            |context, request, responder| {
                let app = context.app_handle().clone();
                let label = context.webview_label().to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    responder.respond(extensions::custom_views::serve(&app, &label, request));
                });
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            agent::ARTIFACT_SCHEME,
            |context, request, responder| {
                let app = context.app_handle().clone();
                let label = context.webview_label().to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    responder.respond(agent::serve_artifact_protocol(&app, &label, request));
                });
            },
        )
        .invoke_handler(tauri::generate_handler![
            app_catalog,
            desktop_material,
            system_colors,
            shortcut::shortcut_ready,
            shortcut::launcher_shortcut_settings,
            shortcut::set_launcher_shortcut,
            shortcut::screenshot_shortcut_settings,
            shortcut::set_screenshot_shortcut,
            take_pending_screenshot,
            screenshot_overlay_session,
            screenshot_overlay_image,
            screenshot_overlay_reveal,
            screenshot_overlay_copy_png,
            screenshot_overlay_dismiss,
            dismiss_launcher,
            resize_launcher,
            launch_app,
            copy_text,
            crate::system_clipboard::launcher_clipboard_preview,
            context_snapshot,
            command_preferences::command_preferences_snapshot,
            command_preferences::record_command_preference,
            context_image,
            open_context_in_launcher,
            take_context_handoff,
            extension_agent::extension_open_agent,
            extension_agent::take_extension_agent_draft,
            pinned::open_pinned_extension,
            pinned::take_pinned_extension,
            pinned::close_pinned_extension,
            pinned::set_pinned_always_on_top,
            dismiss_context,
            context_replace_selection,
            voice_dictation_start,
            voice_dictation_stop,
            focus_context_detail,
            set_context_panel_height,
            show_settings,
            show_extension_manager,
            agent_workspace_open,
            agent_workspace_take_target,
            agent_workspace_set_always_on_top,
            desktop_pet_settings,
            desktop_pet_save_settings,
            desktop_pet_toggle,
            desktop_pet_show,
            desktop_pet_hide,
            desktop_pet_is_visible,
            desktop_pet_resize,
            desktop_notify,
            desktop_notification_settings,
            desktop_notification_set_enabled,
            desktop_notification_test,
            tray_update_status,
            dismiss_settings,
            context::context_permission_status,
            context::open_context_permissions,
            crate::permissions::system_permissions_status,
            crate::permissions::system_permission_request,
            crate::permissions::system_permission_open_settings,
            context::set_context_enabled,
            context::set_context_hold_duration,
            ai::ai_settings,
            ai::ai_primary_language,
            ai::save_ai_settings,
            agent::agent_snapshot,
            agent::agent_history_anchor,
            agent::agent_restart,
            agent::agent_tool_output,
            agent::agent_open_link,
            agent::agent_open_org_dir,
            agent::agent_workspace_reveal,
            agent::agent_workspace_open_file,
            agent::agent_workspace_save_file,
            agent::agent_pick_files,
            agent::agent_pick_directory,
            agent::agent_runtime_pick_executable,
            agent::agent_runtime_open_url,
            agent::agent_runtime_open_terminal_login,
            agent::agent_send,
            agent::agent_workspace_rpc,
            agent::read_dropped_files,
            extensions::agent_plugins::agent_extension_match_reply,
            agent::agent_stop,
            agent::agent_task_list,
            agent::agent_task_detail,
            agent::agent_task_create_topic,
            agent::agent_task_move,
            agent::agent_task_submit,
            agent::agent_task_stop,
            agent::agent_task_retry,
            agent::agent_schedule_create,
            agent::agent_schedule_update,
            agent::agent_schedule_set_enabled,
            agent::agent_schedule_delete,
            agent::agent_memory_list,
            agent::agent_skills_list,
            agent::agent_skills_discover_local,
            agent::agent_skills_reload,
            agent::agent_skills_curated_sources,
            agent::agent_skills_remote_browse,
            agent::agent_skill_install_remote,
            agent::agent_skills_check_updates,
            agent::agent_skill_sync_upstream,
            agent::agent_skills_sync_all_upstream,
            agent::agent_skill_set_enabled,
            agent::agent_skill_pick,
            agent::agent_skill_pick_folder,
            agent::agent_skill_import,
            agent::agent_skill_import_dir,
            agent::agent_skill_scaffold,
            agent::agent_skill_read_file,
            agent::agent_skill_reveal,
            agent::agent_skill_remove,
            agent::agent_memory_graph,
            agent::agent_memory_graph_versions,
            agent::agent_memory_update,
            agent::agent_memory_delete,
            agent::agent_artifact_get,
            agent::agent_artifact_read,
            agent::agent_artifact_save,
            agent::agent_artifact_open,
            extensions::extension_generate_text,
            extensions::extension_ai_configuration_key,
            extensions::extension_matcher_source,
            extensions::extension_view_copy_text,
            extensions::extension_view_copy_image,
            extensions::commands::extension_list_commands,
            extensions::commands::extension_run_command,
            extensions::web_commands::extension_web_command_reply,
            extensions::files::extension_view_save_file,
            extensions::screen::extension_view_pick_color,
            extensions::local_files::extension_choose_folder,
            extensions::local_files::extension_local_files,
            extensions::hosts::extension_hosts,
            extensions::system_utilities::extension_mole,
            extensions::system_utilities::extension_mole_monitor_start,
            extensions::system_utilities::extension_mole_monitor_stop,
            extensions::system_utilities::extension_homebrew,
            extensions::records::extension_view_record_begin,
            extensions::records::extension_view_record_write,
            extensions::records::extension_view_record_commit,
            extensions::records::extension_view_record_abort,
            extensions::records::extension_view_record_list,
            extensions::records::extension_view_record_read,
            extensions::records::extension_view_record_delete,
            extensions::records::quick_save_note,
            extensions::records::quick_list_notes,
            extensions::records::quick_list_clipboard,
            extensions::records::quick_read_clipboard_image,
            crate::system_clipboard::extension_clipboard_capture_status,
            crate::system_clipboard::extension_clipboard_set_capture,
            extensions::import_extension,
            extensions::installed_keyline_extensions,
            raycast::import_raycast_extension,
            raycast::raycast_commands,
            raycast::run_raycast_command,
            raycast::close_raycast_view,
            extensions::extension_inventory,
            extensions::extension_data,
            extensions::set_extension_enabled,
            extensions::uninstall_extension,
            raycast::delete_extension_data,
            raycast::context_actions,
            raycast::run_context_action
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);

            let _workspace = build_agent_workspace_window(app.handle())?;

            let window = app
                .get_webview_window("launcher")
                .ok_or("launcher window is missing")?;
            platform::configure_window(&window)?;
            geometry::initialize(app.handle());
            let development_app = app.config().identifier == "dev.keyline.launcher.dev";
            if development_app {
                window.set_title("Keyline Dev")?;
            }

            let context_size = context_size(CONTEXT_MENU_HEIGHT);
            let context_window = WebviewWindowBuilder::new(app, "context", WebviewUrl::default())
                .title("随境面板")
                .inner_size(context_size.width, context_size.height)
                .visible(false)
                .focused(false)
                .accept_first_mouse(cfg!(target_os = "macos"))
                .decorations(false)
                .resizable(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .skip_taskbar(true)
                .shadow(!cfg!(target_os = "macos"))
                .transparent(cfg!(target_os = "macos"))
                .build()?;
            platform::configure_window(&context_window)?;

            let screenshot_window =
                WebviewWindowBuilder::new(app, SCREENSHOT_WINDOW_LABEL, WebviewUrl::default())
                    .title("截屏")
                    .inner_size(800.0, 600.0)
                    .visible(false)
                    .focused(false)
                    .accept_first_mouse(cfg!(target_os = "macos"))
                    .decorations(false)
                    .resizable(false)
                    .always_on_top(true)
                    .visible_on_all_workspaces(true)
                    .skip_taskbar(true)
                    .shadow(false)
                    .transparent(true)
                    .build()?;
            platform::configure_screenshot_overlay(&screenshot_window)?;

            let tray_status_item = MenuItem::with_id(
                app,
                "tray-status",
                "状态：全部空闲，待命中",
                true,
                None::<&str>,
            )?;
            let tray_sep = PredefinedMenuItem::separator(app)?;
            let workspace_item = MenuItem::with_id(
                app,
                AGENT_WORKSPACE_WINDOW_LABEL,
                "打开 Keyline 指挥台",
                true,
                None::<&str>,
            )?;
            let desktop_pet_item = MenuItem::with_id(
                app,
                DESKTOP_PET_WINDOW_LABEL,
                "桌面宠物",
                true,
                None::<&str>,
            )?;
            let open = MenuItem::with_id(app, "open", "唤出闪派指令框", true, None::<&str>)?;
            let capture_item = MenuItem::with_id(app, "capture-region", "全局框选截屏", true, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "Keyline 设置…", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 Keyline", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &tray_status_item,
                    &tray_sep,
                    &workspace_item,
                    &desktop_pet_item,
                    &open,
                    &capture_item,
                    &settings,
                    &quit,
                ],
            )?;
            app.state::<TrayLiveMenu>().0.lock().unwrap().item = Some(tray_status_item);
            #[cfg(target_os = "macos")]
            let icon = tauri::include_image!("icons/status-template@2x.png");
            #[cfg(not(target_os = "macos"))]
            let icon = app
                .default_window_icon()
                .ok_or("app icon is missing")?
                .clone();
            TrayIconBuilder::with_id(shortcut::TRAY_ID)
                .icon(icon)
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip("Keyline · 待命中")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => request_show(app),
                    "capture-region" => request_global_screenshot(app),
                    "tray-status" => {
                        let target = {
                            let state = app.state::<TrayLiveMenu>();
                            let guard = state.0.lock().unwrap();
                            if guard.urgent_count > 0 || guard.pending_inbox_count > 0 {
                                Some(serde_json::json!({ "section": "inbox" }))
                            } else {
                                Some(serde_json::json!({ "section": "tasks" }))
                            }
                        };
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = agent_workspace_open(handle, target).await {
                                eprintln!("Could not show status target: {error}");
                            }
                        });
                    }
                    AGENT_WORKSPACE_WINDOW_LABEL => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = agent_workspace_open(handle, None).await {
                                eprintln!("Could not show agent workspace: {error}");
                            }
                        });
                    }
                    DESKTOP_PET_WINDOW_LABEL => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = desktop_pet_toggle(handle).await {
                                eprintln!("Could not toggle desktop pet: {error}");
                            }
                        });
                    }
                    "settings" => {
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            if let Err(error) = show_settings_window(&handle, None) {
                                eprintln!("Could not show settings: {error}");
                            }
                        });
                    }
                    extensions::MANAGER_WINDOW_LABEL => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = show_extension_manager(handle).await {
                                eprintln!("Could not show extension manager: {error}");
                            }
                        });
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            shortcut::setup(app.handle());
            if let Err(error) = context::setup(app.handle()) {
                eprintln!("Could not set up context gesture: {error}");
            }

            let handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let apps = platform::list_apps().map(|mut apps| {
                    apps.sort_by_cached_key(|app| app.name.to_lowercase());
                    apps
                });
                let catalog = handle.state::<Catalog>();
                *catalog.0.lock().unwrap() = Some(apps);
                catalog.1.notify_all();
                if let Err(error) = handle.emit_to("launcher", "catalog-ready", ()) {
                    eprintln!("Could not notify launcher about installed applications: {error}");
                }
            });
            #[cfg(target_os = "macos")]
            platform::observe_system_colors(app.handle());
            #[cfg(target_os = "macos")]
            platform::install_pinned_window_shortcut(app.handle());
            platform::setup_notifications(app.handle());
            if load_desktop_pet_settings(app.handle()).show_on_startup {
                if let Err(error) = show_desktop_pet_window(app.handle()) {
                    eprintln!("Could not auto-show desktop pet on launch: {error}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| match (window.label(), event) {
            ("launcher", WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                if let Some(window) = window.app_handle().get_webview_window("launcher") {
                    let _ = close_panel(&window, true);
                }
            }
            (
                "settings" | extensions::MANAGER_WINDOW_LABEL | AGENT_WORKSPACE_WINDOW_LABEL,
                WindowEvent::CloseRequested { api, .. },
            ) => {
                api.prevent_close();
                let _ = window.hide();
            }
            (DESKTOP_PET_WINDOW_LABEL, WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = hide_desktop_pet_window(window.app_handle());
            }
            (SCREENSHOT_WINDOW_LABEL, WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                dismiss_screenshot_overlay_inner(window.app_handle(), true);
            }
            (SCREENSHOT_WINDOW_LABEL, WindowEvent::Focused(false)) => {
                let should_dismiss = {
                    let state = window.app_handle().state::<ScreenshotOverlayState>();
                    let guard = state.0.lock().unwrap();
                    guard.as_ref().is_some_and(|session| {
                        session
                            .revealed_at
                            .is_some_and(|t| t.elapsed() >= Duration::from_millis(700))
                    })
                };
                if should_dismiss && window.is_visible().unwrap_or(false) {
                    dismiss_screenshot_overlay_inner(window.app_handle(), false);
                }
            }
            (label @ ("launcher" | "context"), WindowEvent::Focused(false))
                if extensions::files::has_open_dialog(window.app_handle(), label) => {}
            ("launcher", WindowEvent::Focused(false)) => {
                let handle = window.app_handle().clone();
                // Let the window manager complete the focus handoff before ordering
                // the old key window out, particularly when a pin becomes key.
                tauri::async_runtime::spawn_blocking(move || {
                    let app = handle.clone();
                    if let Err(error) = handle.run_on_main_thread(move || {
                        if let Some(window) = app.get_webview_window("launcher") {
                            if let Err(error) = suspend_launcher(&window) {
                                eprintln!("Could not hide launcher: {error}");
                            }
                        }
                    }) {
                        eprintln!("Could not dispatch launcher dismissal: {error}");
                    }
                });
            }
            (
                "launcher",
                WindowEvent::Moved(_)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. },
            ) => {
                if let Some(window) = window.app_handle().get_webview_window("launcher") {
                    geometry::observe(&window);
                }
            }
            ("context", WindowEvent::Focused(false)) => {
                #[cfg(target_os = "macos")]
                if context::is_passive_menu() {
                    return;
                }
                let active = window.app_handle().state::<ContextPanel>();
                let handing_off = active
                    .0
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|context| context.handing_off);
                if !handing_off && matches!(window.is_focused(), Ok(false)) {
                    if let Some(window) = window.app_handle().get_webview_window("context") {
                        if window.is_visible().unwrap_or_default() {
                            let _ = close_panel(&window, false);
                        }
                    }
                }
            }
            (label @ ("launcher" | "context"), WindowEvent::Destroyed) => {
                #[cfg(target_os = "macos")]
                if label == "launcher" {
                    extensions::system_utilities::stop_mole_monitor_window(label);
                }
                raycast::close_window_views(window.app_handle(), label);
            }
            (label, WindowEvent::Destroyed) if pinned::is_pinned_label(label) => {
                pinned::destroy(window.app_handle(), label);
            }
            #[cfg(target_os = "macos")]
            (label, WindowEvent::Focused(_)) if pinned::is_pinned_label(label) => {
                pinned::sync_window_levels(window.app_handle());
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("failed to initialize Keyline")
        .run(|app, event| match event {
            RunEvent::Exit => {
                #[cfg(target_os = "macos")]
                {
                    extensions::system_utilities::shutdown_mole_monitor();
                    platform::stop_observing_system_colors();
                    platform::remove_pinned_window_shortcut();
                }
                if let Some(window) = app.get_webview_window("launcher") {
                    geometry::observe(&window);
                }
                geometry::flush(app);
                crate::system_clipboard::shutdown(app);
                raycast::shutdown(app);
                app.state::<agent::AgentState>().shutdown();
                app.state::<NodeService>().shutdown();
            }
            RunEvent::Ready => {
                if let Err(error) = crate::system_clipboard::start(app) {
                    eprintln!("Could not start system clipboard monitoring: {error}");
                }
                extensions::import_bundled_packages(app);
                #[cfg(debug_assertions)]
                extensions::import_development_packages(app);
                if let Err(error) = app
                    .state::<agent::AgentState>()
                    .start_background_scheduler(app)
                {
                    eprintln!("Could not start Agent scheduler: {error}");
                }
                if should_show_workspace_on_launch(std::env::args_os()) {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Err(error) = show_agent_workspace_window(&handle, None) {
                            eprintln!("Could not show Keyline workspace: {error}");
                        }
                    });
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Err(error) = show_agent_workspace_window(&handle, None) {
                        eprintln!("Could not show Keyline workspace on reopen: {error}");
                    }
                });
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::should_show_workspace_on_launch;

    #[test]
    fn opens_command_center_by_default_and_respects_background_flags() {
        assert!(should_show_workspace_on_launch(["keyline"]));
        assert!(should_show_workspace_on_launch(["keyline", "--show"]));
        assert!(!should_show_workspace_on_launch(["keyline", "--background"]));
        assert!(!should_show_workspace_on_launch(["keyline", "--hidden"]));
        assert!(should_show_workspace_on_launch([
            "keyline",
            "--background",
            "--show"
        ]));
    }
}
