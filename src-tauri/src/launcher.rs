use std::{
    collections::{HashMap, VecDeque},
    sync::{Condvar, Mutex, RwLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, State, WebviewUrl,
    WebviewWindow, WindowEvent,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::ShortcutState;

use crate::context::{self, ContextFile, ContextFolder, ContextImage, ContextSnapshot};
use crate::platform::{self, AppEntry, FocusAnchor};
use crate::{agent, file_dialogs, qr_decode, records, shortcut};

mod deep_links;
mod geometry;
#[cfg(any(windows, test))]
mod windows_workspace;
pub(crate) mod pinned;

use deep_links::{dispatch_deep_link, PendingDeepLink};
#[cfg(test)]
use deep_links::parse_deep_link_url;

pub(crate) const AGENT_WORKSPACE_WINDOW_LABEL: &str = "agent-workspace";
pub(crate) const DESKTOP_PET_WINDOW_LABEL: &str = "desktop-pet";
pub(crate) const DYNAMIC_ISLAND_WINDOW_LABEL: &str = "dynamic-island";
pub(crate) const SCREENSHOT_WINDOW_LABEL: &str = "screenshot";

#[derive(Default)]
struct AgentWorkspaceTarget(Mutex<Option<Value>>);

#[derive(Default)]
struct PendingScreenshot(Mutex<Option<CapturedScreenshot>>);

struct ScreenshotOverlaySession {
    id: String,
    width: f64,
    height: f64,
    scale: f64,
    previous_focus: Option<FocusAnchor>,
    revealed_at: Instant,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    backdrop_base64: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenshotCropResult {
    base64: String,
    name: String,
}

static SCREENSHOT_IN_PROGRESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPetResizeLayout {
    align_x: String,
    align_y: String,
    pet_offset_x: f64,
}

#[derive(Default)]
struct DesktopPetAnchorState {
    mode: String,
    align_x: String,
    align_y: String,
    pet_offset_x: f64,
    pet_phys_size: Option<(i32, i32)>,
    idle_pos: Option<(i32, i32)>,
    last_set_pos: Option<(i32, i32)>,
}

#[derive(Default)]
struct DesktopPetAnchor(Mutex<DesktopPetAnchorState>);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DesktopNotificationSettings {
    #[serde(default = "default_notifications_enabled")]
    enabled: bool,
    #[serde(default = "default_overlay_priority")]
    overlay_priority: String,
}

fn default_notifications_enabled() -> bool {
    true
}

fn default_overlay_priority() -> String {
    "island_first".to_owned()
}

fn normalize_overlay_priority(raw: &str) -> String {
    match raw.trim() {
        "pet_first" => "pet_first".to_owned(),
        "both" => "both".to_owned(),
        _ => "island_first".to_owned(),
    }
}

impl Default for DesktopNotificationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            overlay_priority: default_overlay_priority(),
        }
    }
}

#[derive(Default)]
struct NotificationDedup(Mutex<VecDeque<String>>);

#[derive(Default)]
struct CachedNotificationSettings(RwLock<Option<DesktopNotificationSettings>>);

#[derive(Default)]
struct CachedDesktopPetSettings(RwLock<Option<DesktopPetSettings>>);

#[derive(Default)]
struct CachedDynamicIslandSettings(RwLock<Option<DynamicIslandSettings>>);

#[derive(Default)]
struct CachedThemeSettings(RwLock<Option<Value>>);

const THEME_SETTINGS_MAX_BYTES: usize = 256 * 1024;

fn default_theme_settings_value() -> Value {
    serde_json::json!({
        "version": 1,
        "appearanceMode": "system",
        "activeThemeId": "classic",
        "customThemes": []
    })
}

fn theme_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("theme.json"))
}

fn validate_theme_settings_value(value: &Value) -> Result<(), String> {
    let obj = value
        .as_object()
        .ok_or_else(|| {
            crate::i18n::tr(
                "主题配置必须是有效 JSON 对象。",
                "Theme settings must be a valid JSON object.",
            )
            .to_owned()
        })?;
    if let Some(mode) = obj.get("appearanceMode") {
        let valid = matches!(mode.as_str(), Some("system" | "light" | "dark"));
        if !valid {
            return Err(crate::i18n::tr(
                "appearanceMode 必须是 system、light 或 dark。",
                "appearanceMode must be system, light, or dark.",
            )
            .into());
        }
    }
    if let Some(custom) = obj.get("customThemes") {
        if !custom.is_array() {
            return Err(crate::i18n::tr(
                "customThemes 必须是数组。",
                "customThemes must be an array.",
            )
            .into());
        }
        if custom.as_array().map(|arr| arr.len()).unwrap_or(0) > 48 {
            return Err(crate::i18n::tr(
                "自定义主题数量超过 48 个上限。",
                "Custom themes cannot exceed the limit of 48.",
            )
            .into());
        }
    }
    let encoded = serde_json::to_string(value).map_err(|e| e.to_string())?;
    if encoded.len() > THEME_SETTINGS_MAX_BYTES {
        return Err(crate::i18n::tr(
            "主题配置体积超过 256 KB 上限。",
            "Theme settings exceed the 256 KB size limit.",
        )
        .into());
    }
    Ok(())
}

fn resolve_native_theme(value: &Value) -> Option<tauri::Theme> {
    match value
        .as_object()
        .and_then(|obj| obj.get("appearanceMode"))
        .and_then(|mode| mode.as_str())
    {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    }
}

fn load_theme_settings(app: &AppHandle) -> Value {
    if let Some(cache) = app.try_state::<CachedThemeSettings>() {
        if let Ok(guard) = cache.0.read() {
            if let Some(cached) = guard.as_ref() {
                return cached.clone();
            }
        }
    }
    let parsed = theme_settings_path(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|val| validate_theme_settings_value(val).is_ok())
        .unwrap_or_else(default_theme_settings_value);
    if let Some(cache) = app.try_state::<CachedThemeSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(parsed.clone());
        }
    }
    parsed
}

pub(super) fn apply_native_theme_to_window(app: &AppHandle, window: &WebviewWindow) {
    let settings = load_theme_settings(app);
    let target_theme = resolve_native_theme(&settings);
    let _ = window.set_theme(target_theme);
    platform::sync_window_theme_chrome(window, target_theme);
}

fn apply_native_theme_to_all_windows(app: &AppHandle, settings: &Value) {
    let target_theme = resolve_native_theme(settings);
    let handle = app.clone();
    let apply = move || {
        for window in handle.webview_windows().values() {
            let _ = window.set_theme(target_theme);
            platform::sync_window_theme_chrome(window, target_theme);
        }
        let _ = handle.emit("system-colors-changed", ());
    };
    if app.run_on_main_thread(apply).is_err() {
        for window in app.webview_windows().values() {
            let _ = window.set_theme(target_theme);
            platform::sync_window_theme_chrome(window, target_theme);
        }
        let _ = app.emit("system-colors-changed", ());
    }
}

fn store_theme_settings(app: &AppHandle, settings: Value) -> Result<Value, String> {
    validate_theme_settings_value(&settings)?;
    let path = theme_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    if let Some(cache) = app.try_state::<CachedThemeSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(settings.clone());
        }
    }
    apply_native_theme_to_all_windows(app, &settings);
    let _ = app.emit("theme-settings-changed", &settings);
    Ok(settings)
}

#[tauri::command]
fn theme_settings_get(app: AppHandle) -> Value {
    load_theme_settings(&app)
}

#[tauri::command]
fn theme_settings_save(app: AppHandle, settings: Value) -> Result<Value, String> {
    store_theme_settings(&app, settings)
}

#[derive(Default)]
struct TrayStatusState {
    item: Option<MenuItem<tauri::Wry>>,
    coexistence_item: Option<MenuItem<tauri::Wry>>,
    workspace_item: Option<MenuItem<tauri::Wry>>,
    desktop_pet_item: Option<MenuItem<tauri::Wry>>,
    dynamic_island_item: Option<MenuItem<tauri::Wry>>,
    open_item: Option<MenuItem<tauri::Wry>>,
    capture_item: Option<MenuItem<tauri::Wry>>,
    settings_item: Option<MenuItem<tauri::Wry>>,
    quit_item: Option<MenuItem<tauri::Wry>>,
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
    if let Some(cache) = app.try_state::<CachedNotificationSettings>() {
        if let Ok(guard) = cache.0.read() {
            if let Some(cached) = guard.as_ref() {
                return cached.clone();
            }
        }
    }
    let mut parsed = notification_settings_path(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<DesktopNotificationSettings>(&raw).ok())
        .unwrap_or_default();
    parsed.overlay_priority = normalize_overlay_priority(&parsed.overlay_priority);
    if let Some(cache) = app.try_state::<CachedNotificationSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(parsed.clone());
        }
    }
    parsed
}

fn store_notification_settings(
    app: &AppHandle,
    mut settings: DesktopNotificationSettings,
) -> Result<DesktopNotificationSettings, String> {
    settings.overlay_priority = normalize_overlay_priority(&settings.overlay_priority);
    let path = notification_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    if let Some(cache) = app.try_state::<CachedNotificationSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(settings.clone());
        }
    }
    let _ = app.emit("desktop-notification-config", &settings);
    Ok(settings)
}

pub(crate) fn open_workspace_from_notification(
    app: &AppHandle,
    target: Option<Value>,
) -> tauri::Result<()> {
    show_agent_workspace_window(app, target)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum NotificationRoute {
    Suppressed,
    DesktopPetBubble,
    DynamicIsland,
    BothOverlays,
    NativeSystem,
}

fn resolve_notification_route(
    system_notifications_enabled: bool,
    pet_visible: bool,
    pet_bubble_enabled: bool,
    island_visible: bool,
    island_alerts_enabled: bool,
    overlay_priority: &str,
    workspace_focused: bool,
    allow_when_focused: bool,
) -> NotificationRoute {
    if !allow_when_focused && workspace_focused {
        return NotificationRoute::Suppressed;
    }
    let pet_ready = pet_visible && pet_bubble_enabled;
    let island_ready = island_visible && island_alerts_enabled;
    match overlay_priority {
        "both" => match (island_ready, pet_ready) {
            (true, true) => return NotificationRoute::BothOverlays,
            (true, false) => return NotificationRoute::DynamicIsland,
            (false, true) => return NotificationRoute::DesktopPetBubble,
            (false, false) => {}
        },
        "pet_first" => {
            if pet_ready {
                return NotificationRoute::DesktopPetBubble;
            }
            if island_ready {
                return NotificationRoute::DynamicIsland;
            }
        }
        _ => {
            if island_ready {
                return NotificationRoute::DynamicIsland;
            }
            if pet_ready {
                return NotificationRoute::DesktopPetBubble;
            }
        }
    }
    if system_notifications_enabled {
        return NotificationRoute::NativeSystem;
    }
    NotificationRoute::Suppressed
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPetNotificationPayload {
    id: String,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtitle: Option<String>,
    body: String,
    tone: String,
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target: Option<Value>,
    created_at: u64,
}

fn infer_pet_notification_meta(id: &str) -> (&'static str, &'static str, Option<String>) {
    if let Some(approval_id) = id.strip_prefix("live-approval:") {
        let trimmed = approval_id.trim();
        let extracted = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        return ("approval", "warn", extracted);
    }
    if id.starts_with("matter-boss:") {
        return ("decision", "warn", None);
    }
    if id.starts_with("matter-failed:") {
        return ("task_failed", "error", None);
    }
    if id.starts_with("matter-done:") {
        return ("task_done", "ready", None);
    }
    if id.starts_with("connector:") {
        return ("external", "warn", None);
    }
    if id.starts_with("chat-reply:") {
        return ("chat", "ready", None);
    }
    if id.starts_with("test:") {
        return ("test", "info", None);
    }
    ("general", "info", None)
}

fn now_epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn is_desktop_pet_visible(app: &AppHandle) -> bool {
    app.get_webview_window(DESKTOP_PET_WINDOW_LABEL)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

static DYNAMIC_ISLAND_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn is_dynamic_island_visible(app: &AppHandle) -> bool {
    DYNAMIC_ISLAND_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
        && app.get_webview_window(DYNAMIC_ISLAND_WINDOW_LABEL).is_some()
}

fn is_workspace_focused(app: &AppHandle) -> bool {
    app.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL)
        .map(|ws| ws.is_visible().unwrap_or(false) && ws.is_focused().unwrap_or(false))
        .unwrap_or(false)
}

fn build_overlay_notification_payload(
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target: Option<Value>,
) -> DesktopPetNotificationPayload {
    let (kind, tone, approval_id) = infer_pet_notification_meta(id);
    DesktopPetNotificationPayload {
        id: id.to_owned(),
        title: title.to_owned(),
        subtitle: subtitle
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        body: body.trim().to_owned(),
        tone: tone.to_owned(),
        kind: kind.to_owned(),
        approval_id,
        target,
        created_at: now_epoch_millis(),
    }
}

fn emit_desktop_pet_notification(
    app: &AppHandle,
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target: Option<Value>,
) {
    let payload = build_overlay_notification_payload(id, title, subtitle, body, target);
    let _ = app.emit_to(DESKTOP_PET_WINDOW_LABEL, "desktop-pet-notify", payload);
}

fn emit_dynamic_island_notification(
    app: &AppHandle,
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target: Option<Value>,
) {
    let payload = build_overlay_notification_payload(id, title, subtitle, body, target);
    let _ = app.emit_to(DYNAMIC_ISLAND_WINDOW_LABEL, "dynamic-island-notify", payload);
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
    let notif_settings = load_notification_settings(app);
    let system_enabled = notif_settings.enabled;
    let pet_visible = is_desktop_pet_visible(app);
    let pet_bubble_enabled = load_desktop_pet_settings(app).bubble_notifications;
    let island_visible = is_dynamic_island_visible(app);
    let island_alerts_enabled = load_dynamic_island_settings(app).alerts_enabled;
    let workspace_focused = is_workspace_focused(app);
    let route = resolve_notification_route(
        system_enabled,
        pet_visible,
        pet_bubble_enabled,
        island_visible,
        island_alerts_enabled,
        &notif_settings.overlay_priority,
        workspace_focused,
        allow_when_focused,
    );
    if route == NotificationRoute::Suppressed {
        return;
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
    match route {
        NotificationRoute::DesktopPetBubble => {
            emit_desktop_pet_notification(app, clean_id, clean_title, subtitle, body, target);
        }
        NotificationRoute::DynamicIsland => {
            emit_dynamic_island_notification(app, clean_id, clean_title, subtitle, body, target);
        }
        NotificationRoute::BothOverlays => {
            emit_dynamic_island_notification(app, clean_id, clean_title, subtitle, body, target.clone());
            emit_desktop_pet_notification(app, clean_id, clean_title, subtitle, body, target);
        }
        NotificationRoute::NativeSystem => {
            let target_json = target.and_then(|v| serde_json::to_string(&v).ok());
            platform::deliver_native_notification(
                clean_id,
                clean_title,
                subtitle.filter(|s| !s.trim().is_empty()),
                body.trim(),
                target_json.as_deref(),
            );
        }
        NotificationRoute::Suppressed => {}
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DesktopPetDismissPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    browser_tab_id: Option<String>,
}

impl DesktopPetDismissPayload {
    fn is_empty(&self) -> bool {
        self.ids.as_ref().is_none_or(|v| v.is_empty())
            && self.task_id.as_deref().is_none_or(|s| s.trim().is_empty())
            && self.channel_id.as_deref().is_none_or(|s| s.trim().is_empty())
            && self.approval_id.as_deref().is_none_or(|s| s.trim().is_empty())
            && self.browser_tab_id.as_deref().is_none_or(|s| s.trim().is_empty())
    }

    fn from_target_value(target: &Value) -> Option<Self> {
        let non_empty = |key: &str| {
            target
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let payload = Self {
            ids: None,
            task_id: non_empty("taskId"),
            channel_id: non_empty("channelId"),
            approval_id: non_empty("approvalId"),
            browser_tab_id: non_empty("browserTabId"),
        };
        (!payload.is_empty()).then_some(payload)
    }
}

fn emit_desktop_pet_dismiss(app: &AppHandle, criteria: DesktopPetDismissPayload) {
    if criteria.is_empty() {
        return;
    }
    let _ = app.emit_to(DESKTOP_PET_WINDOW_LABEL, "desktop-pet-dismiss", criteria.clone());
    let _ = app.emit_to(DYNAMIC_ISLAND_WINDOW_LABEL, "dynamic-island-dismiss", criteria);
}

#[tauri::command]
fn desktop_pet_dismiss_bubbles(app: AppHandle, criteria: DesktopPetDismissPayload) {
    emit_desktop_pet_dismiss(&app, criteria);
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
    let mut current = load_notification_settings(&app);
    current.enabled = enabled;
    let saved = store_notification_settings(&app, current)?;
    if enabled {
        platform::request_notification_permission();
    }
    Ok(saved)
}

#[tauri::command]
fn desktop_notification_set_overlay_priority(
    app: AppHandle,
    priority: String,
) -> Result<DesktopNotificationSettings, String> {
    let mut current = load_notification_settings(&app);
    current.overlay_priority = normalize_overlay_priority(&priority);
    store_notification_settings(&app, current)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlatformCapabilities {
    platform: &'static str,
    embedded_browser: bool,
    screenshot_overlay: bool,
    voice_dictation: bool,
    replace_selection: bool,
    native_notifications: bool,
    is_dev: bool,
    yielding_to_release: bool,
}

fn platform_capabilities_for_os(
    os: &'static str,
    is_dev: bool,
    yielding_to_release: bool,
) -> PlatformCapabilities {
    match os {
        "macos" => PlatformCapabilities {
            platform: "macos",
            embedded_browser: true,
            screenshot_overlay: true,
            voice_dictation: true,
            replace_selection: true,
            native_notifications: true,
            is_dev,
            yielding_to_release,
        },
        "windows" => PlatformCapabilities {
            platform: "windows",
            embedded_browser: true,
            screenshot_overlay: true,
            voice_dictation: false,
            replace_selection: true,
            native_notifications: true,
            is_dev,
            yielding_to_release,
        },
        other => PlatformCapabilities {
            platform: other,
            embedded_browser: false,
            screenshot_overlay: false,
            voice_dictation: false,
            replace_selection: false,
            native_notifications: false,
            is_dev,
            yielding_to_release,
        },
    }
}

#[tauri::command]
fn platform_capabilities(app: AppHandle) -> PlatformCapabilities {
    let is_dev = crate::coexistence::is_dev_app(&app);
    let yielding_to_release = is_dev && crate::coexistence::is_yielding();
    platform_capabilities_for_os(std::env::consts::OS, is_dev, yielding_to_release)
}

#[tauri::command]
async fn desktop_notification_test(
    app: AppHandle,
) -> Result<platform::NativeNotificationDeliveryReport, String> {
    let id = format!("test:{}", uuid::Uuid::new_v4());
    let target = serde_json::json!({ "section": "inbox" });
    let notif_settings = load_notification_settings(&app);
    let pet_visible = is_desktop_pet_visible(&app);
    let pet_bubble_enabled = load_desktop_pet_settings(&app).bubble_notifications;
    let island_visible = is_dynamic_island_visible(&app);
    let island_alerts_enabled = load_dynamic_island_settings(&app).alerts_enabled;
    let route = resolve_notification_route(
        true,
        pet_visible,
        pet_bubble_enabled,
        island_visible,
        island_alerts_enabled,
        &notif_settings.overlay_priority,
        false,
        true,
    );
    match route {
        NotificationRoute::DynamicIsland => {
            emit_dynamic_island_notification(
                &app,
                &id,
                crate::i18n::tr(
                    "Keyline 灵动岛提醒已就绪",
                    "Keyline Dynamic Island Alerts Ready",
                ),
                Some(crate::i18n::tr("灵动岛提醒", "Dynamic Island Alert")),
                crate::i18n::tr(
                    "任务交付、待拍板审批与插件状态将优先在灵动岛弹出，悬停或点击即可处理。",
                    "Task deliveries, pending approvals, and plugin alerts will appear on Dynamic Island first. Hover or click to act.",
                ),
                Some(target),
            );
            return Ok(platform::NativeNotificationDeliveryReport {
                status: platform::NativeNotificationDeliveryStatus::DeliveredToIsland,
                alert_style: "dynamic_island",
                display_mirrored: false,
                detail: None,
            });
        }
        NotificationRoute::DesktopPetBubble => {
            emit_desktop_pet_notification(
                &app,
                &id,
                crate::i18n::tr(
                    "Keyline 桌宠提醒已就绪",
                    "Keyline Desktop Pet Notifications Ready",
                ),
                Some(crate::i18n::tr("桌宠气泡提醒", "Desktop Pet Bubble")),
                crate::i18n::tr(
                    "任务交付、待拍板审批与紧急消息将优先在这里弹出，点击可直达对应界面。",
                    "Task deliveries, decisions awaiting approval, and urgent messages will appear here first. Click to jump straight to the relevant view.",
                ),
                Some(target),
            );
            return Ok(platform::NativeNotificationDeliveryReport {
                status: platform::NativeNotificationDeliveryStatus::DeliveredToPet,
                alert_style: "pet_bubble",
                display_mirrored: false,
                detail: None,
            });
        }
        NotificationRoute::BothOverlays => {
            emit_dynamic_island_notification(
                &app,
                &id,
                crate::i18n::tr(
                    "Keyline 灵动岛提醒已就绪",
                    "Keyline Dynamic Island Alerts Ready",
                ),
                Some(crate::i18n::tr("灵动岛 + 桌宠同步", "Dynamic Island & Pet Sync")),
                crate::i18n::tr(
                    "提醒已同步送达灵动岛与桌面宠物，点击即可直达对应界面。",
                    "Alerts are synced to both Dynamic Island and Desktop Pet. Click either to jump straight in.",
                ),
                Some(target.clone()),
            );
            emit_desktop_pet_notification(
                &app,
                &id,
                crate::i18n::tr(
                    "Keyline 桌宠提醒已就绪",
                    "Keyline Desktop Pet Notifications Ready",
                ),
                Some(crate::i18n::tr("灵动岛 + 桌宠同步", "Dynamic Island & Pet Sync")),
                crate::i18n::tr(
                    "提醒已同步送达灵动岛与桌面宠物，点击即可直达对应界面。",
                    "Alerts are synced to both Dynamic Island and Desktop Pet. Click either to jump straight in.",
                ),
                Some(target),
            );
            return Ok(platform::NativeNotificationDeliveryReport {
                status: platform::NativeNotificationDeliveryStatus::DeliveredToBoth,
                alert_style: "both_overlays",
                display_mirrored: false,
                detail: None,
            });
        }
        NotificationRoute::NativeSystem | NotificationRoute::Suppressed => {}
    }
    let target_json = serde_json::to_string(&target).ok();
    tauri::async_runtime::spawn_blocking(move || {
        platform::deliver_native_notification_verified(
            &id,
            crate::i18n::tr("Keyline 通知已就绪", "Keyline Notifications Ready"),
            Some(crate::i18n::tr("系统提醒", "System Notification")),
            crate::i18n::tr(
                "任务交付或需要拍板时会通过这里第一时间通知你。",
                "You will be notified here right away when tasks are delivered or need your decision.",
            ),
            target_json.as_deref(),
        )
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("发送测试通知失败。", "Failed to send test notification.").to_owned()
    })
}

fn coexistence_menu_label(yielding: bool) -> &'static str {
    if yielding {
        crate::i18n::tr(
            "共存模式：正式版运行中（热键/随境已避让）",
            "Coexistence: Release Running (Hotkeys/Context Yielded)",
        )
    } else {
        crate::i18n::tr("共存模式：独立运行中", "Coexistence: Running Standalone")
    }
}

fn format_tray_visuals_for(
    is_en: bool,
    is_dev: bool,
    yielding: bool,
    active_count: usize,
    urgent_count: usize,
    pending_inbox_count: usize,
) -> (String, String, String) {
    let app_name = if is_dev { "Keyline Dev" } else { "Keyline" };
    let yield_suffix = if is_dev && yielding {
        if is_en { " (Yielding)" } else { "（共存避让中）" }
    } else {
        ""
    };
    let (count_title, tooltip, menu_label) = if urgent_count > 0 {
        let mut detail = if is_en {
            format!("{urgent_count} pending decision")
        } else {
            format!("{urgent_count} 项待拍板")
        };
        if active_count > 0 {
            if is_en {
                detail.push_str(&format!(" · {active_count} in progress"));
            } else {
                detail.push_str(&format!(" · {active_count} 项推进中"));
            }
        }
        (
            format!(" · {urgent_count}"),
            format!("{app_name} · {detail}{yield_suffix}"),
            if is_en {
                format!("Inbox: {detail}")
            } else {
                format!("收件箱：{detail}")
            },
        )
    } else if active_count > 0 {
        let mut detail = if is_en {
            format!("{active_count} in progress")
        } else {
            format!("{active_count} 项推进中")
        };
        if pending_inbox_count > 0 {
            if is_en {
                detail.push_str(&format!(" · {pending_inbox_count} pending review"));
            } else {
                detail.push_str(&format!(" · {pending_inbox_count} 项待验收"));
            }
        }
        (
            format!(" {active_count}"),
            format!("{app_name} · {detail}{yield_suffix}"),
            if is_en {
                format!("Tasks: {detail}")
            } else {
                format!("任务状态：{detail}")
            },
        )
    } else if pending_inbox_count > 0 {
        (
            format!(" · {pending_inbox_count}"),
            if is_en {
                format!("{app_name} · {pending_inbox_count} pending review{yield_suffix}")
            } else {
                format!("{app_name} · {pending_inbox_count} 项待验收{yield_suffix}")
            },
            if is_en {
                format!("Inbox: {pending_inbox_count} pending review")
            } else {
                format!("收件箱：{pending_inbox_count} 项待验收")
            },
        )
    } else {
        (
            String::new(),
            if is_en {
                format!("{app_name} · Ready{yield_suffix}")
            } else {
                format!("{app_name} · 待命中{yield_suffix}")
            },
            if is_en {
                "Status: All idle, ready".to_owned()
            } else {
                "状态：全部空闲，待命中".to_owned()
            },
        )
    };
    (count_title, tooltip, menu_label)
}

fn format_tray_visuals(
    is_dev: bool,
    yielding: bool,
    active_count: usize,
    urgent_count: usize,
    pending_inbox_count: usize,
) -> (String, String, String) {
    format_tray_visuals_for(
        crate::i18n::is_en(),
        is_dev,
        yielding,
        active_count,
        urgent_count,
        pending_inbox_count,
    )
}

fn refresh_tray_visuals(app: &AppHandle) {
    let is_dev = crate::coexistence::is_dev_app(app);
    let yielding = is_dev && crate::coexistence::is_yielding();
    let app_label = if is_dev { "Keyline Dev" } else { "Keyline" };
    let (
        active_count,
        urgent_count,
        pending_inbox_count,
        status_item,
        coexistence_item,
        workspace_item,
        desktop_pet_item,
        dynamic_island_item,
        open_item,
        capture_item,
        settings_item,
        quit_item,
    ) = {
        let state = app.state::<TrayLiveMenu>();
        let guard = state.0.lock().unwrap();
        (
            guard.active_count,
            guard.urgent_count,
            guard.pending_inbox_count,
            guard.item.clone(),
            guard.coexistence_item.clone(),
            guard.workspace_item.clone(),
            guard.desktop_pet_item.clone(),
            guard.dynamic_island_item.clone(),
            guard.open_item.clone(),
            guard.capture_item.clone(),
            guard.settings_item.clone(),
            guard.quit_item.clone(),
        )
    };
    let (tray_title, tooltip, menu_label) = format_tray_visuals(
        is_dev,
        yielding,
        active_count,
        urgent_count,
        pending_inbox_count,
    );

    #[cfg(windows)]
    if let Some(window) = app.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL) {
        windows_workspace::taskbar_status(&window, active_count, urgent_count);
    }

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

    if let Some(item) = status_item {
        let _ = item.set_text(&menu_label);
    }
    if let Some(item) = coexistence_item {
        let _ = item.set_text(coexistence_menu_label(yielding));
    }
    if let Some(item) = workspace_item {
        let label = if crate::i18n::is_en() {
            format!("Open {app_label} Workspace")
        } else {
            format!("打开 {app_label} 指挥台")
        };
        let _ = item.set_text(&label);
    }
    if let Some(item) = desktop_pet_item {
        let _ = item.set_text(crate::i18n::tr("桌面宠物", "Desktop Pet"));
    }
    if let Some(item) = dynamic_island_item {
        let _ = item.set_text(crate::i18n::tr("灵动岛", "Dynamic Island"));
    }
    if let Some(item) = open_item {
        let _ = item.set_text(crate::i18n::tr("唤出闪派指令框", "Open Quick Dispatch"));
    }
    if let Some(item) = capture_item {
        let _ = item.set_text(crate::i18n::tr("全局框选截屏", "Capture Screen Region"));
    }
    if let Some(item) = settings_item {
        let label = if crate::i18n::is_en() {
            format!("{app_label} Settings…")
        } else {
            format!("{app_label} 设置…")
        };
        let _ = item.set_text(&label);
    }
    if let Some(item) = quit_item {
        let label = if crate::i18n::is_en() {
            format!("Quit {app_label}")
        } else {
            format!("退出 {app_label}")
        };
        let _ = item.set_text(&label);
    }
}

pub(crate) fn refresh_localized_native_ui(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        refresh_tray_visuals(&handle);
        if let Some(win) = handle.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL) {
            let _ = win.set_title(workspace_window_title(&handle));
        }
        if let Some(win) = handle.get_webview_window(DESKTOP_PET_WINDOW_LABEL) {
            let _ = win.set_title(crate::i18n::tr("Keyline 桌面宠物", "Keyline Desktop Pet"));
        }
        if let Some(win) = handle.get_webview_window(DYNAMIC_ISLAND_WINDOW_LABEL) {
            let _ = win.set_title(crate::i18n::tr("Keyline 灵动岛", "Keyline Dynamic Island"));
        }
        if let Some(win) = handle.get_webview_window("context") {
            let _ = win.set_title(crate::i18n::tr("随境面板", "Context Panel"));
        }
        if let Some(win) = handle.get_webview_window(SCREENSHOT_WINDOW_LABEL) {
            let _ = win.set_title(crate::i18n::tr("截屏", "Screenshot"));
        }
    });
}

#[tauri::command]
fn locale_settings(app: AppHandle) -> crate::i18n::LocaleSnapshot {
    crate::i18n::current_snapshot(&app)
}

#[tauri::command]
fn set_locale_preference(
    app: AppHandle,
    preference: String,
) -> Result<crate::i18n::LocaleSnapshot, String> {
    let pref = crate::i18n::LocalePreference::parse(&preference);
    let snapshot = crate::i18n::store_preference(&app, pref)?;
    refresh_localized_native_ui(&app);
    Ok(snapshot)
}

pub(crate) fn sync_coexistence_ui(app: &AppHandle, yielding: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        refresh_tray_visuals(&handle);
        let payload = serde_json::json!({
            "isDev": crate::coexistence::is_dev_app(&handle),
            "yieldingToRelease": yielding,
        });
        let _ = handle.emit_to(
            AGENT_WORKSPACE_WINDOW_LABEL,
            "dev-coexistence-changed",
            payload.clone(),
        );
        let _ = handle.emit_to("launcher", "dev-coexistence-changed", payload);
    });
}

#[tauri::command]
fn tray_update_status(
    app: AppHandle,
    _window: WebviewWindow,
    active_count: usize,
    urgent_count: usize,
    pending_inbox_count: usize,
) {
    // A background launch may only have a pet. Once the workspace exists
    // it stays alive when hidden and owns both the tray and taskbar status.
    #[cfg(windows)]
    if _window.label() != AGENT_WORKSPACE_WINDOW_LABEL
        && app.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL).is_some()
    {
        return;
    }
    {
        let state = app.state::<TrayLiveMenu>();
        let mut guard = state.0.lock().unwrap();
        guard.urgent_count = urgent_count;
        guard.active_count = active_count;
        guard.pending_inbox_count = pending_inbox_count;
    }
    refresh_tray_visuals(&app);
}

const DESKTOP_PET_MIN_SIZE: u32 = 64;
const DESKTOP_PET_DEFAULT_SIZE: u32 = 92;
const DESKTOP_PET_MAX_SIZE: u32 = 156;

fn default_desktop_pet_name() -> String {
    "Keyline".to_owned()
}

fn default_desktop_pet_show_on_startup() -> bool {
    true
}

fn default_desktop_pet_bubble_enabled() -> bool {
    true
}

fn default_desktop_pet_size() -> u32 {
    DESKTOP_PET_DEFAULT_SIZE
}

fn clamp_desktop_pet_size(size: u32) -> u32 {
    if size == 0 {
        DESKTOP_PET_DEFAULT_SIZE
    } else {
        size.clamp(DESKTOP_PET_MIN_SIZE, DESKTOP_PET_MAX_SIZE)
    }
}

fn desktop_pet_compact_size(pet_size: u32) -> (f64, f64) {
    let clamped = clamp_desktop_pet_size(pet_size) as f64;
    let anchor_w = 100.0_f64.max(clamped + 8.0);
    (anchor_w + 32.0, clamped + 50.0)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPetSettings {
    #[serde(default = "default_desktop_pet_name")]
    name: String,
    #[serde(default = "default_desktop_pet_show_on_startup")]
    show_on_startup: bool,
    #[serde(default = "default_desktop_pet_bubble_enabled")]
    bubble_notifications: bool,
    #[serde(default = "default_desktop_pet_size")]
    size: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mofli: Option<Value>,
}

impl Default for DesktopPetSettings {
    fn default() -> Self {
        Self {
            name: default_desktop_pet_name(),
            show_on_startup: default_desktop_pet_show_on_startup(),
            bubble_notifications: default_desktop_pet_bubble_enabled(),
            size: default_desktop_pet_size(),
            mofli: None,
        }
    }
}

fn desktop_pet_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("desktop-pet.json"))
}

fn load_desktop_pet_settings(app: &AppHandle) -> DesktopPetSettings {
    if let Some(cache) = app.try_state::<CachedDesktopPetSettings>() {
        if let Ok(guard) = cache.0.read() {
            if let Some(cached) = guard.as_ref() {
                return cached.clone();
            }
        }
    }
    let mut parsed = desktop_pet_settings_path(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<DesktopPetSettings>(&raw).ok())
        .unwrap_or_default();
    if parsed.name.trim().is_empty() {
        parsed.name = default_desktop_pet_name();
    }
    parsed.size = clamp_desktop_pet_size(parsed.size);
    if let Some(cache) = app.try_state::<CachedDesktopPetSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(parsed.clone());
        }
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
    settings.size = clamp_desktop_pet_size(settings.size);
    if let Some(mofli) = &settings.mofli {
        if !mofli.is_object() {
            return Err(crate::i18n::tr(
                "桌宠形象配置必须是有效对象。",
                "Desktop Pet appearance config must be a valid object.",
            )
            .into());
        }
        let encoded = serde_json::to_string(mofli).map_err(|e| e.to_string())?;
        if encoded.len() > 64_000 {
            return Err(crate::i18n::tr(
                "桌宠形象配置体积超过 64 KB 上限。",
                "Desktop Pet appearance config exceeds the 64 KB limit.",
            )
            .into());
        }
    }
    let path = desktop_pet_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    if let Some(cache) = app.try_state::<CachedDesktopPetSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(settings.clone());
        }
    }
    let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "desktop-pet-config", &settings);
    let _ = app.emit_to("settings", "desktop-pet-config", &settings);
    let _ = app.emit_to(DESKTOP_PET_WINDOW_LABEL, "desktop-pet-config", &settings);
    Ok(settings)
}

const DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS: u32 = 220;
const DYNAMIC_ISLAND_MIN_HOVER_DELAY_MS: u32 = 80;
const DYNAMIC_ISLAND_MAX_HOVER_DELAY_MS: u32 = 1_000;
const DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH: u32 = 520;
const DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH: u32 = 420;
const DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH: u32 = 680;

fn default_dynamic_island_show_on_startup() -> bool {
    !cfg!(windows)
}

fn default_dynamic_island_hover_to_expand() -> bool {
    true
}

fn default_dynamic_island_hover_delay_ms() -> u32 {
    DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS
}

fn default_dynamic_island_alerts_enabled() -> bool {
    true
}

fn default_dynamic_island_expanded_width() -> u32 {
    DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH
}

fn clamp_dynamic_island_hover_delay_ms(ms: u32) -> u32 {
    if ms == 0 {
        DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS
    } else {
        ms.clamp(DYNAMIC_ISLAND_MIN_HOVER_DELAY_MS, DYNAMIC_ISLAND_MAX_HOVER_DELAY_MS)
    }
}

fn clamp_dynamic_island_expanded_width(width: u32) -> u32 {
    if width == 0 {
        DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH
    } else {
        width.clamp(DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH, DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH)
    }
}

fn normalize_pinned_quota_provider_id(raw: Option<String>) -> Option<String> {
    raw.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(160).collect())
        }
    })
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct DynamicIslandSettings {
    #[serde(default = "default_dynamic_island_show_on_startup")]
    show_on_startup: bool,
    #[serde(default = "default_dynamic_island_hover_to_expand")]
    hover_to_expand: bool,
    #[serde(default = "default_dynamic_island_hover_delay_ms")]
    hover_delay_ms: u32,
    #[serde(default = "default_dynamic_island_alerts_enabled")]
    alerts_enabled: bool,
    #[serde(default)]
    follow_cursor_display: bool,
    #[serde(default = "default_dynamic_island_expanded_width")]
    expanded_width: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pinned_quota_provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    layout: Option<Value>,
}

impl Default for DynamicIslandSettings {
    fn default() -> Self {
        Self {
            show_on_startup: default_dynamic_island_show_on_startup(),
            hover_to_expand: default_dynamic_island_hover_to_expand(),
            hover_delay_ms: default_dynamic_island_hover_delay_ms(),
            alerts_enabled: default_dynamic_island_alerts_enabled(),
            follow_cursor_display: false,
            expanded_width: default_dynamic_island_expanded_width(),
            pinned_quota_provider_id: None,
            layout: None,
        }
    }
}

fn dynamic_island_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("dynamic-island.json"))
}

fn load_dynamic_island_settings(app: &AppHandle) -> DynamicIslandSettings {
    if let Some(cache) = app.try_state::<CachedDynamicIslandSettings>() {
        if let Ok(guard) = cache.0.read() {
            if let Some(cached) = guard.as_ref() {
                return cached.clone();
            }
        }
    }
    let mut parsed = dynamic_island_settings_path(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<DynamicIslandSettings>(&raw).ok())
        .unwrap_or_default();
    parsed.hover_delay_ms = clamp_dynamic_island_hover_delay_ms(parsed.hover_delay_ms);
    parsed.expanded_width = clamp_dynamic_island_expanded_width(parsed.expanded_width);
    parsed.pinned_quota_provider_id =
        normalize_pinned_quota_provider_id(parsed.pinned_quota_provider_id);
    if let Some(cache) = app.try_state::<CachedDynamicIslandSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(parsed.clone());
        }
    }
    parsed
}

fn store_dynamic_island_settings(
    app: &AppHandle,
    mut settings: DynamicIslandSettings,
) -> Result<DynamicIslandSettings, String> {
    settings.hover_delay_ms = clamp_dynamic_island_hover_delay_ms(settings.hover_delay_ms);
    settings.expanded_width = clamp_dynamic_island_expanded_width(settings.expanded_width);
    settings.pinned_quota_provider_id =
        normalize_pinned_quota_provider_id(settings.pinned_quota_provider_id);
    if let Some(layout) = &settings.layout {
        if !layout.is_object() {
            return Err(crate::i18n::tr(
                "灵动岛布局配置必须是有效对象。",
                "Dynamic Island layout config must be a valid object.",
            )
            .into());
        }
        let encoded = serde_json::to_string(layout).map_err(|e| e.to_string())?;
        if encoded.len() > 64_000 {
            return Err(crate::i18n::tr(
                "灵动岛布局配置体积超过 64 KB 上限。",
                "Dynamic Island layout config exceeds the 64 KB limit.",
            )
            .into());
        }
    }
    let path = dynamic_island_settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    if let Some(cache) = app.try_state::<CachedDynamicIslandSettings>() {
        if let Ok(mut guard) = cache.0.write() {
            *guard = Some(settings.clone());
        }
    }
    let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "dynamic-island-config", &settings);
    let _ = app.emit_to("settings", "dynamic-island-config", &settings);
    let _ = app.emit_to(DYNAMIC_ISLAND_WINDOW_LABEL, "dynamic-island-config", &settings);
    if let Some(window) = app.get_webview_window(DYNAMIC_ISLAND_WINDOW_LABEL) {
        let _ = platform::set_dynamic_island_hover_config(
            &window,
            settings.hover_to_expand,
            settings.hover_delay_ms,
        );
        let _ = platform::set_dynamic_island_follow_cursor(&window, settings.follow_cursor_display);
    }
    Ok(settings)
}

#[cfg(target_os = "macos")]
const PANEL_OPEN_DURATION: Duration = Duration::from_millis(170);
const PANEL_CLOSE_DURATION: Duration = Duration::from_millis(110);
const CONTEXT_WIDTH: f64 = 354.0;
const CONTEXT_MENU_HEIGHT: u32 = 52;
const CONTEXT_DETAIL_HEIGHT: u32 = 272;
const CONTEXT_HANDOFF_LIMIT: usize = 2 * 1024 * 1024;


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
    #[allow(dead_code)]
    inherits_launcher_focus: bool,
    point: PhysicalPosition<i32>,
    handing_off: bool,
    install_handoff: Option<String>,
}

#[derive(Default)]
struct LauncherContext(Mutex<Option<ActiveHandoff>>);

struct ActiveHandoff {
    id: String,
    snapshot: ContextSnapshot,
    target: Option<HandoffTarget>,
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
}

impl HandoffTarget {
    fn byte_limit(&self) -> usize {
        CONTEXT_HANDOFF_LIMIT
    }
}

#[derive(Default)]
struct ClosingPanels(Mutex<HashMap<String, Instant>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppResult {
    id: usize,
    name: String,
    alias: String,
    english_name: String,
    location: String,
    icon: Option<String>,
}

#[tauri::command]
async fn app_catalog(app: AppHandle) -> Result<Option<Vec<AppResult>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let catalog = app.state::<Catalog>();
        let guard = catalog.0.lock().unwrap();
        match guard.as_ref() {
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
                        english_name: entry.alias.clone(),
                        location: entry.location.clone(),
                        icon: entry.icon.clone(),
                    })
                    .collect(),
            )),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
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
        None => Err(crate::i18n::tr(
            "应用索引仍在加载，请重新加载列表。",
            "Application index is still loading. Please reload the list.",
        )
        .into()),
    }
}

#[tauri::command]
fn desktop_material(window: WebviewWindow) -> &'static str {
    match window.label() {
        "launcher" | "context" => platform::desktop_material(),
        #[cfg(target_os = "macos")]
        "settings" | AGENT_WORKSPACE_WINDOW_LABEL => platform::desktop_material(),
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
        .map_err(|_| crate::i18n::tr("无法写入剪贴板。", "Could not write to clipboard.").into())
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
    #[serde(skip_serializing_if = "Vec::is_empty")]
    selected_folders: Vec<ContextFolder>,
}

impl VisibleContextSnapshot {
    fn new(context_id: String, mut snapshot: ContextSnapshot) -> Self {
        let selected_image = snapshot.selected_image.take();
        let selected_files = std::mem::take(&mut snapshot.selected_files);
        let selected_folders = std::mem::take(&mut snapshot.selected_folders);
        Self {
            context_id,
            snapshot,
            selected_image,
            selected_files,
            selected_folders,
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
    .ok_or(crate::i18n::tr(
        "随境图片已不可用。",
        "The Context Panel image is no longer available.",
    ))?;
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

fn context_install_id(target: &Value) -> Option<&str> {
    let continuation = target.get("installContinuation")?;
    if continuation.get("origin")?.as_str()? != "context"
        || continuation.get("returnOrgId")?.as_str()?.trim().is_empty()
    {
        return None;
    }
    let id = target.get("toolHandoffId")?.as_str()?;
    uuid::Uuid::parse_str(id).ok()?;
    Some(id)
}

// A newer capture replaces the old snapshot. An old receipt must neither
// restore that newer draft nor clear it. Only the matching handoff can finish.
fn resolve_context_installation(
    panel: &WebviewWindow,
    handoff_id: &str,
    resume: bool,
) -> tauri::Result<bool> {
    let state = panel.state::<ContextPanel>();
    {
        let mut slot = state.0.lock().unwrap();
        let Some(open) = slot.as_mut().filter(|ctx| ctx.install_handoff.as_deref() == Some(handoff_id)) else {
            return Ok(false);
        };
        if resume {
            open.install_handoff = None;
            open.handing_off = false;
        } else {
            slot.take();
        }
    }
    if resume {
        // Keep the original WebView state. Emitting context-opened here would
        // reset the question, project, exclusions and current text selection.
        #[cfg(target_os = "macos")]
        platform::focus_interactive_window(panel)?;
        #[cfg(not(target_os = "macos"))]
        panel.show().and_then(|_| panel.set_focus())?;
    } else {
        panel.emit_to("context", "context-closed", ())?;
    }
    Ok(true)
}

#[tauri::command]
async fn open_context_installation(
    window: WebviewWindow,
    context_id: String,
    target: Value,
) -> Result<(), String> {
    let stale = crate::i18n::tr("随境内容已变更，请重新选择。", "The context changed. Select it again.");
    if window.label() != "context" {
        return Err(stale.into());
    }
    let handoff_id = context_install_id(&target).ok_or(stale)?.to_owned();
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let panel = window.clone();
    window.run_on_main_thread(move || {
        let open = || -> Result<(), String> {
            if !context_is_current(&panel, &context_id) || !panel.is_visible().unwrap_or(false) {
                return Err(stale.into());
            }
            {
                let state = panel.state::<ContextPanel>();
                let mut slot = state.0.lock().unwrap();
                let ctx = slot.as_mut().filter(|c| c.id == context_id && !c.handing_off).ok_or(stale)?;
                ctx.handing_off = true;
                ctx.install_handoff = Some(handoff_id.clone());
            }
            if let Err(error) = panel.hide().and_then(|_| show_agent_workspace_window(panel.app_handle(), Some(target))) {
                let _ = resolve_context_installation(&panel, &handoff_id, true);
                return Err(error.to_string());
            }
            Ok(())
        };
        let _ = send.try_send(open());
    }).map_err(|error| error.to_string())?;
    receive.recv().await.ok_or(stale)?
}

#[tauri::command]
async fn finish_context_installation(
    window: WebviewWindow,
    handoff_id: String,
    resume: bool,
) -> Result<bool, String> {
    if window.label() != AGENT_WORKSPACE_WINDOW_LABEL {
        return Ok(false);
    }
    let Some(panel) = window.app_handle().get_webview_window("context") else {
        return Ok(false);
    };
    let (send, mut receive) = tauri::async_runtime::channel(1);
    window.run_on_main_thread(move || {
        let _ = send.try_send(resolve_context_installation(&panel, &handoff_id, resume));
    }).map_err(|error| error.to_string())?;
    receive.recv().await.unwrap_or(Ok(false)).map_err(|error| error.to_string())
}

#[tauri::command]
async fn open_context_in_launcher(
    window: WebviewWindow,
    context_id: String,
    target: HandoffTarget,
) -> Result<(), String> {
    if window.label() != "context" {
        return Err(crate::i18n::tr("随境面板当前未打开。", "Context Panel is not currently open.").into());
    }
    let data = serde_json::to_vec(&target).map_err(|error| error.to_string())?;
    if data.len() > target.byte_limit() {
        return Err(crate::i18n::tr("移交内容超出大小限制。", "Handoff content exceeds the size limit.").into());
    }
    let (send, mut result) = tauri::async_runtime::channel(1);
    let context = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.try_send(handoff_context(&context, context_id, target));
        })
        .map_err(|error| error.to_string())?;
    result
        .recv()
        .await
        .ok_or(crate::i18n::tr("无法打开主面板。", "Could not open the Launcher."))?
}

fn handoff_context(
    window: &WebviewWindow,
    context_id: String,
    target: HandoffTarget,
) -> Result<(), String> {
    let app = window.app_handle();
    let launcher = app
        .get_webview_window("launcher")
        .ok_or(crate::i18n::tr("找不到主面板。", "Launcher window not found."))?;
    let visible = launcher.is_visible().map_err(|error| error.to_string())?;
    if app
        .state::<ClosingPanels>()
        .0
        .lock()
        .unwrap()
        .contains_key("context")
    {
        return Err(crate::i18n::tr("随境面板当前未打开。", "Context Panel is not currently open.").into());
    }
    let state = app.state::<ContextPanel>();
    let HandoffTarget::Agent {
        agent_id,
        channel_id,
        prompt_text,
        send_immediately,
    } = target;
    let snapshot = {
        let mut active = state.0.lock().unwrap();
        let context = active
            .as_mut()
            .filter(|context| context.id == context_id && !context.handing_off)
            .ok_or(crate::i18n::tr(
                "随境内容已更新，请重新打开。",
                "Context Panel content has changed. Please reopen it.",
            ))?;
        if prompt_text.as_deref().is_none_or(|t| t.trim().is_empty())
            && context.snapshot.selected_image.is_none()
            && context.snapshot.selected_files.is_empty()
            && context.snapshot.selected_folders.is_empty()
            && context
                .snapshot
                .selected_text
                .as_deref()
                .is_none_or(|text| text.trim().is_empty())
        {
            return Err(crate::i18n::tr(
                "当前没有可交给 Agent 的选中内容。",
                "There is no selected content to send to the Agent.",
            )
            .into());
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
        .or_else(|| {
            if snapshot.selected_folders.is_empty() {
                None
            } else {
                let paths = snapshot
                    .selected_folders
                    .iter()
                    .map(|f| f.path.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                Some(if crate::i18n::is_en() {
                    if snapshot.selected_folders.len() == 1 {
                        format!("Target folder:\n{paths}\n\n")
                    } else {
                        format!("Target folders:\n{paths}\n\n")
                    }
                } else {
                    format!("目标目录：\n{paths}\n\n")
                })
            }
        })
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
    let _ = (launcher, visible);
    show_agent_workspace_window(app, Some(payload)).map_err(|error| error.to_string())
}

#[tauri::command]
fn context_browser_action(
    window: WebviewWindow,
    context_id: String,
    action: crate::browser::dispatch::Action,
) -> Result<(), String> {
    if window.label() != "context" || !context_is_current(&window, &context_id) {
        return Err(crate::i18n::tr("闪派菜单已关闭。", "Quick Dispatch has closed.").into());
    }
    let message = active_context_for_id(&window, &context_id)
        .and_then(|snapshot| snapshot.browser)
        .and_then(|target| target.message(action))
        .ok_or_else(|| crate::i18n::tr("网页操作已失效。", "Page action expired.").to_owned())?;
    close_panel(&window, false).map_err(|e| e.to_string())?;
    window.app_handle().emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "browser-quick-dispatch", message)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dismiss_context(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "context" {
        return Err(crate::i18n::tr("随境面板当前未打开。", "Context Panel is not currently open.").into());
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
async fn context_replace_selection(
    app: AppHandle,
    window: WebviewWindow,
    text: String,
) -> Result<bool, String> {
    if window.label() != "context" {
        return Err(crate::i18n::tr("随境面板当前未打开。", "Context Panel is not currently open.").into());
    }
    #[cfg(windows)]
    let paste_target = window.state::<ContextPanel>().0.lock().unwrap()
        .as_ref().and_then(|session| session.previous_focus);
    app.clipboard()
        .write_text(text)
        .map_err(|_| crate::i18n::tr("无法写入剪贴板。", "Could not write to clipboard.").to_owned())?;
    #[cfg(windows)]
    let clipboard_seq = platform::clipboard_sequence();
    let (send, mut result) = tauri::async_runtime::channel(1);
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.try_send(close_panel(&target, true).map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
    result
        .recv()
        .await
        .ok_or_else(|| crate::i18n::tr("无法关闭随境面板。", "Could not close Context Panel.").to_owned())??;
    #[cfg(windows)]
    {
        let pasted = tauri::async_runtime::spawn_blocking(move || {
            paste_target.is_some_and(|target| platform::paste_if_focused(target, clipboard_seq))
        })
        .await
        .unwrap_or(false);
        if !pasted && load_notification_settings(&app).enabled {
            let body = if clipboard_seq != 0 && platform::clipboard_sequence() == clipboard_seq {
                crate::i18n::tr("已复制结果，请回到原窗口手动粘贴。", "Result copied. Paste it manually in the original window.")
            } else {
                crate::i18n::tr("无法确认剪贴板内容，已停止自动粘贴。", "Could not verify the clipboard. Automatic paste was cancelled.")
            };
            platform::deliver_native_notification("context-paste", "Keyline", None, body, None);
        }
        Ok(pasted)
    }
    #[cfg(target_os = "macos")]
    {
        Ok(tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(Duration::from_millis(90));
            platform::synthesize_paste()
        })
        .await
        .unwrap_or(false))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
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

async fn capture_region_png_with_bytes(window_mode: bool) -> Result<Option<(CapturedScreenshot, Vec<u8>)>, String> {
    #[cfg(target_os = "macos")]
    {
        use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
        tauri::async_runtime::spawn_blocking(
            move || -> Result<Option<(CapturedScreenshot, Vec<u8>)>, String> {
                let id = uuid::Uuid::new_v4();
                let tmp_path = std::env::temp_dir().join(format!("keyline-shot-{id}.png"));
                let mut capture = std::process::Command::new("/usr/sbin/screencapture");
                capture.args(["-i", "-x"]);
                if window_mode {
                    capture.args(["-w", "-o"]);
                }
                let status = capture
                    .arg(&tmp_path)
                    .status()
                    .map_err(|error| {
                        if crate::i18n::is_en() {
                            format!("Could not launch system screenshot: {error}")
                        } else {
                            format!("无法启动系统截屏：{error}")
                        }
                    })?;
                if !status.success() || !tmp_path.exists() {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Ok(None);
                }
                let bytes = std::fs::read(&tmp_path).map_err(|error| {
                    if crate::i18n::is_en() {
                        format!("Failed to read screenshot image: {error}")
                    } else {
                        format!("读取截屏图片失败：{error}")
                    }
                })?;
                let _ = std::fs::remove_file(&tmp_path);
                if bytes.is_empty() {
                    return Ok(None);
                }
                if bytes.len() > 16 * 1024 * 1024 {
                    return Err(crate::i18n::tr(
                        "截屏图片超过 16 MB 限制，请框选更小区域。",
                        "Screenshot exceeds the 16 MB limit. Please select a smaller area.",
                    )
                    .into());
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
        .map_err(|_| {
            crate::i18n::tr("截屏任务异常中断。", "Screenshot task was interrupted.").to_owned()
        })?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window_mode;
        Err(crate::i18n::tr(
            "当前系统暂不支持交互式区域截屏。",
            "Interactive region screenshot is not supported on this operating system.",
        )
        .into())
    }
}

fn copy_png_bytes_to_clipboard(app: &AppHandle, bytes: &[u8]) {
    if let Ok(decoded) = image::load_from_memory(bytes) {
        let rgba = decoded.into_rgba8();
        let img = tauri::image::Image::new(rgba.as_raw(), rgba.width(), rgba.height());
        let _ = app.clipboard().write_image(&img);
    }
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
        if restore_focus {
            if let Some(anchor) = previous_focus {
                platform::restore_focus(anchor);
            }
        }
        if let Some(window) = handle.get_webview_window(SCREENSHOT_WINDOW_LABEL) {
            let _ = window.emit_to(SCREENSHOT_WINDOW_LABEL, "screenshot-session-cleared", ());
            let _ = platform::dismiss_screenshot_overlay(&window);
        }
    });
}

pub(crate) fn request_global_screenshot(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    if let Some(shot_window) = app.get_webview_window(SCREENSHOT_WINDOW_LABEL) {
        if platform::is_screenshot_overlay_visible(&shot_window) {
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
    let _ = app.emit("quickstart-signal", "screenshot");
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

        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            #[cfg(target_os = "macos")]
            let has_permission = crate::permissions::has_screen_recording_permission();
            #[cfg(target_os = "windows")]
            let has_permission = true;

            if has_permission {
                let (tx, mut rx) = tauri::async_runtime::channel(1);
                let _ = handle.run_on_main_thread(move || {
                    let _ = tx.try_send((platform::cursor_screen_rect(), platform::capture_focus()));
                });
                if let Some((Some(rect), previous_focus)) = rx.recv().await {
                    let captured = tauri::async_runtime::spawn_blocking(move || {
                        platform::capture_screenshot_display(rect)
                    })
                    .await
                    .unwrap_or(false);
                    if captured {
                        let id = uuid::Uuid::new_v4().to_string();
                        let meta = ScreenshotOverlayMeta {
                            id: id.clone(),
                            width: rect.width,
                            height: rect.height,
                            scale: rect.scale,
                            backdrop_base64: platform::screenshot_backdrop_base64(),
                        };
                        let (present_tx, mut present_rx) = tauri::async_runtime::channel(1);
                        let show_handle = handle.clone();
                        let _ = handle.run_on_main_thread(move || {
                            let ok = show_handle
                                .get_webview_window(SCREENSHOT_WINDOW_LABEL)
                                .map(|shot_win| {
                                    *show_handle
                                        .state::<ScreenshotOverlayState>()
                                        .0
                                        .lock()
                                        .unwrap() = Some(ScreenshotOverlaySession {
                                        id,
                                        width: rect.width,
                                        height: rect.height,
                                        scale: rect.scale,
                                        previous_focus,
                                        revealed_at: Instant::now(),
                                    });
                                    let presented =
                                        match platform::present_screenshot_overlay(&shot_win, rect)
                                        {
                                            Ok(v) => v,
                                            Err(error) => {
                                                eprintln!(
                                                    "Could not present screenshot overlay: {error}"
                                                );
                                                false
                                            }
                                        };
                                    if presented {
                                        let _ = shot_win.emit_to(
                                            SCREENSHOT_WINDOW_LABEL,
                                            "screenshot-session-ready",
                                            meta,
                                        );
                                    } else {
                                        show_handle
                                            .state::<ScreenshotOverlayState>()
                                            .0
                                            .lock()
                                            .unwrap()
                                            .take();
                                    }
                                    presented
                                })
                                .unwrap_or(false);
                            let _ = present_tx.try_send(ok);
                        });
                        if present_rx.recv().await == Some(true) {
                            return;
                        }
                    } else {
                        eprintln!(
                            "Native ScreenCaptureKit capture returned empty, falling back to interactive capture"
                        );
                    }
                }
            } else {
                #[cfg(target_os = "macos")]
                let _ = handle.run_on_main_thread(|| {
                    crate::permissions::request_screen_recording_prompt_once();
                });
            }
        }

        match capture_region_png_with_bytes(false).await {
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
        backdrop_base64: platform::screenshot_backdrop_base64(),
    })
}

#[tauri::command]
async fn screenshot_overlay_copy_region(
    window: WebviewWindow,
    session_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err(crate::i18n::tr(
            "当前窗口无权写入截屏剪贴板。",
            "This window is not allowed to copy screenshots to the clipboard.",
        )
        .into());
    }
    {
        let state = window.state::<ScreenshotOverlayState>();
        let guard = state.0.lock().unwrap();
        let Some(session) = guard.as_ref() else {
            return Err(crate::i18n::tr(
                "当前没有进行中的截屏会话。",
                "No active screenshot session.",
            )
            .into());
        };
        if session.id != session_id {
            return Err(crate::i18n::tr("截屏会话已过期。", "Screenshot session has expired.").into());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        platform::crop_screenshot_png(x, y, width, height, true, false).map(|_| ())
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("裁切并复制截图失败。", "Failed to crop and copy screenshot.").to_owned()
    })?
}

#[tauri::command]
async fn screenshot_overlay_crop(
    window: WebviewWindow,
    session_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    copy_to_clipboard: Option<bool>,
) -> Result<ScreenshotCropResult, String> {
    use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err(crate::i18n::tr(
            "当前窗口无权裁切截屏画面。",
            "This window is not allowed to crop screenshots.",
        )
        .into());
    }
    {
        let state = window.state::<ScreenshotOverlayState>();
        let guard = state.0.lock().unwrap();
        let Some(session) = guard.as_ref() else {
            return Err(crate::i18n::tr(
                "当前没有进行中的截屏会话。",
                "No active screenshot session.",
            )
            .into());
        };
        if session.id != session_id {
            return Err(crate::i18n::tr("截屏会话已过期。", "Screenshot session has expired.").into());
        }
    }
    let copy_flag = copy_to_clipboard.unwrap_or(false);
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        platform::crop_screenshot_png(x, y, width, height, copy_flag, true)
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("裁切截屏任务异常中断。", "Screenshot crop task was interrupted.").to_owned()
    })??;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok(ScreenshotCropResult {
        base64: BASE64_STANDARD.encode(&bytes),
        name: format!("screenshot-{stamp}.png"),
    })
}

#[tauri::command]
fn screenshot_overlay_dismiss(
    app: AppHandle,
    window: WebviewWindow,
    restore_focus: Option<bool>,
) -> Result<(), String> {
    if window.label() != SCREENSHOT_WINDOW_LABEL {
        return Err(crate::i18n::tr(
            "当前窗口无权关闭截屏蒙层。",
            "This window is not allowed to dismiss the screenshot overlay.",
        )
        .into());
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
        return Err(crate::i18n::tr(
            "当前窗口不支持语音输入。",
            "Voice dictation is not supported in this window.",
        )
        .into());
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
        return Err(crate::i18n::tr(
            "当前窗口不支持语音输入。",
            "Voice dictation is not supported in this window.",
        )
        .into());
    }
    platform::stop_voice_dictation();
    Ok(())
}

#[tauri::command]
async fn focus_context_detail(window: WebviewWindow, context_id: String) -> Result<(), String> {
    if window.label() != "context" {
        return Err(crate::i18n::tr("当前窗口不是随境面板。", "This window is not the Context Panel.").into());
    }
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let detail = window.clone();
    window
        .run_on_main_thread(move || {
            let focus = || -> Result<(), String> {
                if !context_is_current(&detail, &context_id) {
                    return Err(crate::i18n::tr("随境操作已关闭。", "Context Panel action has closed.").into());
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
        .ok_or_else(|| {
            crate::i18n::tr("无法打开随境操作。", "Could not open Context Panel action.").to_owned()
        })?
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
        return Err(crate::i18n::tr("随境面板当前未打开。", "Context Panel is not currently open.").into());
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

fn open_panel(window: &WebviewWindow, _new_session: bool) -> tauri::Result<()> {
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

    let animated = cfg!(target_os = "macos")
        && window.is_visible().unwrap_or(false)
        && !platform::reduce_panel_motion();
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
        install_handoff: None,
    });
    if let Err(error) = open_panel(&window, true) {
        app.state::<ContextPanel>().0.lock().unwrap().take();
        return Err(error);
    }
    window.emit("context-opened", ())?;
    let _ = app.emit("quickstart-signal", "context");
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

#[allow(dead_code)]
fn build_management_window(
    app: &AppHandle,
    label: &str,
    title: &str,
) -> tauri::Result<WebviewWindow> {
    let builder = crate::platform::webview_window(app, label, WebviewUrl::default())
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
        apply_native_theme_to_window(app, &window);
        Ok(window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let window = builder.build()?;
        apply_native_theme_to_window(app, &window);
        Ok(window)
    }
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
            .ok_or(crate::i18n::tr(
                "Keyline 设置未能打开。",
                "Could not open Keyline Settings.",
            ))?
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

fn workspace_window_title(app: &AppHandle) -> &'static str {
    if app.config().identifier == "dev.keyline.launcher.dev" {
        "Keyline Dev"
    } else {
        crate::i18n::tr("Keyline 指挥台", "Keyline Workspace")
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
    let builder = crate::platform::webview_window(app, AGENT_WORKSPACE_WINDOW_LABEL, WebviewUrl::default())
        .title(workspace_window_title(app))
        .visible(false)
        .focused(false)
        .disable_drag_drop_handler();
    #[cfg(windows)]
    let builder = builder.inner_size(1220.0, 820.0).min_inner_size(480.0, 420.0);
    #[cfg(not(windows))]
    let builder = builder.inner_size(1220.0, 820.0).min_inner_size(720.0, 560.0).center();
    #[cfg(target_os = "macos")]
    {
        let window = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(22.0, 23.0))
            .transparent(false)
            .build()?;
        if let Err(error) = platform::configure_workspace_glass(&window) {
            let _ = window.destroy();
            return Err(error);
        }
        apply_native_theme_to_window(app, &window);
        Ok(window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let window = builder.build()?;
        #[cfg(windows)]
        windows_workspace::fit_window(&window, true)?;
        apply_native_theme_to_window(app, &window);
        Ok(window)
    }
}

pub(crate) fn show_agent_workspace_window(app: &AppHandle, target: Option<Value>) -> tauri::Result<()> {
    let window = match app.get_webview_window(AGENT_WORKSPACE_WINDOW_LABEL) {
        Some(window) => window,
        None => build_agent_workspace_window(app)?,
    };
    if let Some(payload) = target {
        if let Some(dismiss) = DesktopPetDismissPayload::from_target_value(&payload) {
            emit_desktop_pet_dismiss(app, dismiss);
        }
        *app.state::<AgentWorkspaceTarget>().0.lock().unwrap() = Some(payload.clone());
        let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "agent-workspace-open", payload);
    }
    #[cfg(windows)]
    if !window.is_visible()? && !window.is_minimized()? {
        windows_workspace::fit_window(&window, false)?;
    }
    reveal_management_window(app, &window)?;
    #[cfg(windows)]
    {
        platform::webview_browser::refresh_viewport(app);
        refresh_tray_visuals(app);
    }
    Ok(())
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
            .ok_or(crate::i18n::tr(
                "工作台窗口未能打开。",
                "Could not open the Workspace window.",
            ))?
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

fn emit_desktop_pet_state(app: &AppHandle, visible: bool) {
    let payload = serde_json::json!({ "visible": visible });
    let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "desktop-pet-state", payload.clone());
    let _ = app.emit_to("settings", "desktop-pet-state", payload.clone());
    let _ = app.emit_to(DESKTOP_PET_WINDOW_LABEL, "desktop-pet-state", payload);
}

fn build_desktop_pet_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let (compact_w, compact_h) = desktop_pet_compact_size(load_desktop_pet_settings(app).size);
    let builder = crate::platform::webview_window(app, DESKTOP_PET_WINDOW_LABEL, WebviewUrl::default())
        .title(crate::i18n::tr("Keyline 桌面宠物", "Keyline Desktop Pet"))
        .inner_size(compact_w, compact_h)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .shadow(false)
        .transparent(true)
        .visible(false)
        .focused(false);
    #[cfg(target_os = "windows")]
    let builder = if platform::only_software_display_adapters() {
        // The SVG surface avoids compiling the pet's WebGL shaders at startup.
        builder.initialization_script("window.__KEYLINE_PET_USE_SVG__ = true;")
    } else {
        builder
    };
    let window = builder.build()?;
    if let Err(error) = platform::configure_desktop_pet_window(&window) {
        let _ = window.destroy();
        return Err(error);
    }
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let phys_w = (compact_w * scale).round() as i32;
        let phys_h = (compact_h * scale).round() as i32;
        let margin_x = (2.0 * scale).round() as i32;
        let margin_y = (2.0 * scale).round() as i32;
        let x = area.position.x + area.size.width as i32 - phys_w - margin_x;
        let y = area.position.y + area.size.height as i32 - phys_h - margin_y;
        let _ = window.set_position(PhysicalPosition::new(x.max(area.position.x), y.max(area.position.y)));
    }
    apply_native_theme_to_window(app, &window);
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
            .ok_or(crate::i18n::tr(
                "桌面宠物窗口切换失败。",
                "Failed to toggle the Desktop Pet window.",
            ))?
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
            .ok_or(crate::i18n::tr(
                "桌面宠物窗口未能打开。",
                "Could not open the Desktop Pet window.",
            ))?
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

fn emit_dynamic_island_state(app: &AppHandle, visible: bool) {
    let payload = serde_json::json!({ "visible": visible });
    let _ = app.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "dynamic-island-state", payload.clone());
    let _ = app.emit_to("settings", "dynamic-island-state", payload.clone());
    let _ = app.emit_to(DYNAMIC_ISLAND_WINDOW_LABEL, "dynamic-island-state", payload);
}

fn build_dynamic_island_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let settings = load_dynamic_island_settings(app);
    let metrics = platform::query_island_screen_metrics(app, settings.follow_cursor_display);
    let bar_h = if metrics.has_notch {
        metrics.notch_height.clamp(22.0, 48.0).round()
    } else {
        metrics.menu_bar_height.clamp(22.0, 40.0).round()
    };
    let max_screen_w = (metrics.screen_width - 16.0).max(440.0);
    let max_screen_h = (metrics.screen_height - 40.0).max(360.0);
    let stage_w = {
        let raw = ((settings.expanded_width as f64) + 112.0).min(max_screen_w).ceil() as i32;
        (if raw % 2 == 0 { raw } else { raw + 1 }) as f64
    };
    let stage_h = 740.0f64.min(max_screen_h);
    let raw_pill_w = if metrics.has_notch {
        (metrics.notch_width + 136.0).clamp(280.0, 420.0)
    } else {
        220.0
    };
    let even_pill_hit_w = {
        let rounded = (raw_pill_w + 20.0).ceil() as i32;
        (if rounded % 2 == 0 { rounded } else { rounded + 1 }) as f64
    };
    let init_hit_x = ((stage_w - even_pill_hit_w) / 2.0).max(0.0);

    let window = crate::platform::webview_window(app, DYNAMIC_ISLAND_WINDOW_LABEL, WebviewUrl::default())
        .title(crate::i18n::tr("Keyline 灵动岛", "Keyline Dynamic Island"))
        .inner_size(stage_w, stage_h)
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
    if let Err(error) = platform::configure_dynamic_island_window(&window) {
        let _ = window.destroy();
        return Err(error);
    }
    let _ = platform::set_dynamic_island_hover_config(
        &window,
        settings.hover_to_expand,
        settings.hover_delay_ms,
    );
    let _ = platform::set_dynamic_island_frame_top_center(
        &window,
        stage_w,
        stage_h,
        0.0,
        settings.follow_cursor_display,
    );
    let _ = platform::set_dynamic_island_hit_rect(
        &window,
        init_hit_x,
        0.0,
        even_pill_hit_w,
        bar_h,
        false,
    );
    apply_native_theme_to_window(app, &window);
    Ok(window)
}

fn show_dynamic_island_window(app: &AppHandle) -> tauri::Result<()> {
    let settings = load_dynamic_island_settings(app);
    let (window, was_newly_built) = match app.get_webview_window(DYNAMIC_ISLAND_WINDOW_LABEL) {
        Some(window) => (window, false),
        None => (build_dynamic_island_window(app)?, true),
    };
    DYNAMIC_ISLAND_ENABLED.store(true, std::sync::atomic::Ordering::Relaxed);
    let _ = platform::configure_dynamic_island_window(&window);
    let _ = platform::set_dynamic_island_hover_config(
        &window,
        settings.hover_to_expand,
        settings.hover_delay_ms,
    );
    let _ = platform::set_dynamic_island_follow_cursor(&window, settings.follow_cursor_display);
    platform::set_dynamic_island_enabled(&window, true, was_newly_built)?;
    emit_dynamic_island_state(app, true);
    Ok(())
}

fn hide_dynamic_island_window(app: &AppHandle) -> tauri::Result<()> {
    DYNAMIC_ISLAND_ENABLED.store(false, std::sync::atomic::Ordering::Relaxed);
    if let Some(window) = app.get_webview_window(DYNAMIC_ISLAND_WINDOW_LABEL) {
        let _ = platform::set_dynamic_island_pointer_cursor(&window, false);
        let _ = platform::set_dynamic_island_enabled(&window, false, false);
    }
    emit_dynamic_island_state(app, false);
    Ok(())
}

fn toggle_dynamic_island_window(app: &AppHandle) -> tauri::Result<bool> {
    if is_dynamic_island_visible(app) {
        hide_dynamic_island_window(app)?;
        return Ok(false);
    }
    show_dynamic_island_window(app)?;
    Ok(true)
}

#[tauri::command]
fn dynamic_island_settings(app: AppHandle) -> DynamicIslandSettings {
    load_dynamic_island_settings(&app)
}

#[tauri::command]
fn dynamic_island_save_settings(
    app: AppHandle,
    settings: DynamicIslandSettings,
) -> Result<DynamicIslandSettings, String> {
    store_dynamic_island_settings(&app, settings)
}

#[tauri::command]
async fn dynamic_island_toggle(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(toggle_dynamic_island_window(&handle));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or(crate::i18n::tr(
                "灵动岛窗口切换失败。",
                "Failed to toggle the Dynamic Island window.",
            ))?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            toggle_dynamic_island_window(&app).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[tauri::command]
async fn dynamic_island_show(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (send, mut result) = tauri::async_runtime::channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.try_send(show_dynamic_island_window(&handle));
        })
        .map_err(|error| error.to_string())?;
        result
            .recv()
            .await
            .ok_or(crate::i18n::tr(
                "灵动岛窗口未能打开。",
                "Could not open the Dynamic Island window.",
            ))?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            show_dynamic_island_window(&app).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[tauri::command]
fn dynamic_island_hide(app: AppHandle) -> Result<(), String> {
    hide_dynamic_island_window(&app).map_err(|error| error.to_string())
}

#[tauri::command]
fn dynamic_island_is_visible(app: AppHandle) -> bool {
    is_dynamic_island_visible(&app)
}

#[tauri::command]
fn dynamic_island_metrics(app: AppHandle) -> platform::IslandScreenMetrics {
    let settings = load_dynamic_island_settings(&app);
    platform::query_island_screen_metrics(&app, settings.follow_cursor_display)
}

#[tauri::command]
fn dynamic_island_resize(
    window: WebviewWindow,
    width: f64,
    height: f64,
    top_offset: Option<f64>,
) -> Result<platform::IslandScreenMetrics, String> {
    if window.label() != DYNAMIC_ISLAND_WINDOW_LABEL {
        return Err(crate::i18n::tr(
            "只能在灵动岛窗口调整尺寸。",
            "Resizing is only allowed in the Dynamic Island window.",
        )
        .into());
    }
    let settings = load_dynamic_island_settings(window.app_handle());
    let clamped_w = width.clamp(360.0, 860.0);
    let clamped_h = height.clamp(120.0, 840.0);
    let offset = top_offset.unwrap_or(0.0).clamp(0.0, 32.0);
    platform::set_dynamic_island_frame_top_center(
        &window,
        clamped_w,
        clamped_h,
        offset,
        settings.follow_cursor_display,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn dynamic_island_set_hit_rect(
    window: WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    expanded: bool,
) -> Result<(), String> {
    if window.label() != DYNAMIC_ISLAND_WINDOW_LABEL {
        return Ok(());
    }
    platform::set_dynamic_island_hit_rect(&window, x, y, width, height, expanded)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dynamic_island_set_pointer_cursor(
    window: WebviewWindow,
    interactive: bool,
) -> Result<(), String> {
    if window.label() != DYNAMIC_ISLAND_WINDOW_LABEL {
        return Ok(());
    }
    platform::set_dynamic_island_pointer_cursor(&window, interactive)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dynamic_island_set_stage_active(
    window: WebviewWindow,
    mode: i32,
) -> Result<(), String> {
    if window.label() != DYNAMIC_ISLAND_WINDOW_LABEL {
        return Ok(());
    }
    platform::set_dynamic_island_stage_active(&window, mode)
        .map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
fn dynamic_island_morph_stage(
    window: WebviewWindow,
    mode: i32,
    width: f64,
    height: f64,
    ear_radius: f64,
    bottom_radius: f64,
    animated: bool,
) -> Result<(), String> {
    if window.label() != DYNAMIC_ISLAND_WINDOW_LABEL {
        return Ok(());
    }
    platform::morph_dynamic_island_stage(
        &window,
        mode,
        width,
        height,
        ear_radius,
        bottom_radius,
        animated,
    )
    .map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
fn dynamic_island_sync_pill(
    window: WebviewWindow,
    pill_width: f64,
    bar_height: f64,
    expanded_width: Option<f64>,
    expanded_height: Option<f64>,
    left_tone: i32,
    left_text: String,
    right_tone: i32,
    right_icon_key: Option<String>,
    right_icon_png_base64: Option<String>,
    right_label: Option<String>,
    right_text: String,
    right_percent: f64,
) -> Result<(), String> {
    if window.label() != DYNAMIC_ISLAND_WINDOW_LABEL {
        return Ok(());
    }
    let clean_icon_key = right_icon_key.unwrap_or_default().trim().to_owned();
    let icon_png_bytes = if clean_icon_key.is_empty() {
        Vec::new()
    } else if let Some(b64) = right_icon_png_base64 {
        let trimmed = b64.trim();
        if trimmed.is_empty() || trimmed.len() > 350_000 {
            Vec::new()
        } else {
            use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
            BASE64_STANDARD.decode(trimmed).unwrap_or_default()
        }
    } else {
        Vec::new()
    };
    platform::sync_dynamic_island_pill(
        &window,
        pill_width,
        bar_height,
        expanded_width.unwrap_or(520.0),
        expanded_height.unwrap_or(300.0),
        left_tone,
        left_text,
        right_tone,
        clean_icon_key,
        icon_png_bytes,
        right_label.unwrap_or_default(),
        right_text,
        right_percent,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn dynamic_island_open_launcher(app: AppHandle) {
    request_show(&app);
}

#[cfg(target_os = "macos")]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPetPttPayload {
    phase: &'static str,
    auto_send: bool,
}

#[cfg(target_os = "macos")]
pub(crate) fn request_ptt_event(app: &AppHandle, phase: &'static str, auto_send: bool) {
    if phase == "start" {
        let _ = show_desktop_pet_window(app);
    }
    let _ = app.emit_to(
        DESKTOP_PET_WINDOW_LABEL,
        "desktop-pet-ptt",
        DesktopPetPttPayload { phase, auto_send },
    );
}

#[derive(Clone, Debug, PartialEq)]
struct PetWindowGeometry {
    win_x: i32,
    win_y: i32,
    align_x: &'static str,
    align_y: &'static str,
    pet_offset_x: f64,
}

/// Compute target window placement so the pet stays frozen at `(pet_x, pet_y)` on screen
/// while any expanded bubble or Mini Hub card shifts itself inward to stay within `work_area`.
fn compute_pet_window_geometry(
    pet_x: i32,
    pet_y: i32,
    pet_phys_w: i32,
    pet_phys_h: i32,
    next_phys_w: i32,
    next_phys_h: i32,
    scale: f64,
    next_mode: &str,
    work_area: Option<(i32, i32, i32, i32)>,
) -> PetWindowGeometry {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };

    if next_mode == "idle" {
        let (win_x, win_y) = if let Some((ax, ay, aw, ah)) = work_area {
            let max_x = (ax + aw - next_phys_w).max(ax);
            let max_y = (ay + ah - next_phys_h).max(ay);
            (pet_x.clamp(ax, max_x), pet_y.clamp(ay, max_y))
        } else {
            (pet_x, pet_y)
        };
        return PetWindowGeometry {
            win_x,
            win_y,
            align_x: "center",
            align_y: "bottom",
            pet_offset_x: 0.0,
        };
    }

    let ideal_x = pet_x + (pet_phys_w - next_phys_w) / 2;
    let win_x = if let Some((ax, _, aw, _)) = work_area {
        let hard_max_x = (ax + aw - next_phys_w).max(ax);
        let pet_min_win_x = pet_x + pet_phys_w - next_phys_w;
        let pet_max_win_x = pet_x;
        ideal_x
            .clamp(ax, hard_max_x)
            .clamp(pet_min_win_x.min(pet_max_win_x), pet_max_win_x)
            .clamp(ax, hard_max_x)
    } else {
        ideal_x
    };

    let max_offset = ((next_phys_w - pet_phys_w).max(0) as f64) / safe_scale;
    let pet_offset_x = (((pet_x - win_x) as f64) / safe_scale).clamp(0.0, max_offset);
    let align_x = if pet_offset_x <= 2.0 {
        "left"
    } else if max_offset - pet_offset_x <= 2.0 {
        "right"
    } else {
        "center"
    };

    let extra_h = (next_phys_h - pet_phys_h).max(0);
    let (align_y, win_y) = if let Some((_, ay, _, ah)) = work_area {
        let top_space = pet_y - ay;
        let bottom_space = (ay + ah) - (pet_y + pet_phys_h);
        let align_y = if top_space < extra_h && bottom_space > top_space {
            "top"
        } else {
            "bottom"
        };
        let raw_y = if align_y == "top" {
            pet_y
        } else {
            pet_y - extra_h
        };
        let hard_max_y = (ay + ah - next_phys_h).max(ay);
        (align_y, raw_y.clamp(ay, hard_max_y))
    } else {
        ("bottom", pet_y - extra_h)
    };

    PetWindowGeometry {
        win_x,
        win_y,
        align_x,
        align_y,
        pet_offset_x,
    }
}

/// Anchor an in-place desktop pet resize cleanly against the nearest screen edge (or center
/// horizontally and baseline vertically) so resizing never clips off screen or jumps unexpectedly.
fn compute_pet_idle_resize_position(
    prev_x: i32,
    prev_y: i32,
    prev_w: i32,
    prev_h: i32,
    next_w: i32,
    next_h: i32,
    scale: f64,
    work_area: Option<(i32, i32, i32, i32)>,
) -> (i32, i32) {
    if prev_w == next_w && prev_h == next_h {
        return if let Some((ax, ay, aw, ah)) = work_area {
            let max_x = (ax + aw - next_w).max(ax);
            let max_y = (ay + ah - next_h).max(ay);
            (prev_x.clamp(ax, max_x), prev_y.clamp(ay, max_y))
        } else {
            (prev_x, prev_y)
        };
    }

    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let edge_threshold = (48.0 * safe_scale).round() as i32;

    if let Some((ax, ay, aw, ah)) = work_area {
        let left_gap = prev_x - ax;
        let right_gap = (ax + aw) - (prev_x + prev_w);
        let raw_x = if right_gap <= edge_threshold && right_gap <= left_gap {
            prev_x + prev_w - next_w
        } else if left_gap <= edge_threshold {
            prev_x
        } else {
            prev_x + (prev_w - next_w) / 2
        };

        let top_gap = prev_y - ay;
        let bottom_gap = (ay + ah) - (prev_y + prev_h);
        let raw_y = if top_gap <= edge_threshold && top_gap < bottom_gap {
            prev_y
        } else {
            prev_y + prev_h - next_h
        };

        let max_x = (ax + aw - next_w).max(ax);
        let max_y = (ay + ah - next_h).max(ay);
        (raw_x.clamp(ax, max_x), raw_y.clamp(ay, max_y))
    } else {
        (
            prev_x + (prev_w - next_w) / 2,
            prev_y + prev_h - next_h,
        )
    }
}

#[derive(Deserialize)]
struct DesktopPetHitRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[tauri::command]
fn desktop_pet_set_hit_rects(
    window: WebviewWindow,
    rects: Vec<DesktopPetHitRect>,
) -> Result<(), String> {
    if window.label() != DESKTOP_PET_WINDOW_LABEL {
        return Ok(());
    }
    let normalized = rects
        .into_iter()
        .filter(|r| {
            r.x.is_finite()
                && r.y.is_finite()
                && r.width.is_finite()
                && r.height.is_finite()
                && r.width > 0.0
                && r.height > 0.0
        })
        .map(|r| (r.x, r.y, r.width, r.height))
        .collect();
    platform::set_desktop_pet_hit_rects(&window, normalized).map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_pet_resize(
    window: WebviewWindow,
    width: f64,
    height: f64,
    mode: Option<String>,
    dry_run: Option<bool>,
) -> Result<DesktopPetResizeLayout, String> {
    if window.label() != DESKTOP_PET_WINDOW_LABEL {
        return Err(crate::i18n::tr(
            "只能在桌面宠物窗口调整大小。",
            "Resizing is only allowed in the Desktop Pet window.",
        )
        .into());
    }
    let (compact_w, compact_h) = desktop_pet_compact_size(
        load_desktop_pet_settings(window.app_handle()).size,
    );
    let next_w = width.clamp(112.0, 460.0);
    let next_h = height.clamp(96.0, 620.0);
    let next_mode = mode.unwrap_or_else(|| {
        if next_w <= compact_w + 16.0 && next_h <= compact_h + 16.0 {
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
        .map(|m| {
            let area = *m.work_area();
            (
                area.position.x,
                area.position.y,
                area.size.width as i32,
                area.size.height as i32,
            )
        });

    let pet_phys_w = (compact_w * scale).round() as i32;
    let pet_phys_h = (compact_h * scale).round() as i32;
    let next_phys_w = (next_w * scale).round() as i32;
    let next_phys_h = (next_h * scale).round() as i32;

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

    // Resolve the pet's exact fixed screen top-left `(pet_x, pet_y)` before computing target card frame
    let resolved_pet_pos = if prev_mode == "idle" {
        match (prev_pos, prev_size) {
            (Some(pos), Some(size)) => {
                let cur_w = size.width as i32;
                let cur_h = size.height as i32;
                let target_pet_w = if next_mode == "idle" { next_phys_w } else { pet_phys_w };
                let target_pet_h = if next_mode == "idle" { next_phys_h } else { pet_phys_h };
                if cur_w != target_pet_w || cur_h != target_pet_h {
                    Some(compute_pet_idle_resize_position(
                        pos.x,
                        pos.y,
                        cur_w,
                        cur_h,
                        target_pet_w,
                        target_pet_h,
                        scale,
                        work_area,
                    ))
                } else {
                    Some((pos.x, pos.y))
                }
            }
            (Some(pos), None) => Some((pos.x, pos.y)),
            _ => None,
        }
    } else {
        let old_pet_size = anchor.pet_phys_size.unwrap_or((pet_phys_w, pet_phys_h));
        let derive_from_window = || {
            prev_pos.zip(prev_size).map(|(pos, size)| {
                let offset_phys_x = (anchor.pet_offset_x * scale).round() as i32;
                let py = if anchor.align_y == "top" {
                    pos.y
                } else {
                    pos.y + size.height as i32 - old_pet_size.1
                };
                (pos.x + offset_phys_x, py)
            })
        };
        let base_pet_pos = if !dragged {
            anchor.idle_pos.or_else(derive_from_window)
        } else {
            derive_from_window()
        };
        base_pet_pos.map(|(px, py)| {
            if old_pet_size != (pet_phys_w, pet_phys_h) {
                compute_pet_idle_resize_position(
                    px,
                    py,
                    old_pet_size.0,
                    old_pet_size.1,
                    pet_phys_w,
                    pet_phys_h,
                    scale,
                    work_area,
                )
            } else {
                (px, py)
            }
        })
    };

    let geometry = resolved_pet_pos.map(|(pet_x, pet_y)| {
        compute_pet_window_geometry(
            pet_x,
            pet_y,
            pet_phys_w,
            pet_phys_h,
            next_phys_w,
            next_phys_h,
            scale,
            &next_mode,
            work_area,
        )
    });

    if dry_run.unwrap_or(false) {
        drop(anchor);
        return Ok(match geometry {
            Some(geo) => DesktopPetResizeLayout {
                align_x: geo.align_x.to_owned(),
                align_y: geo.align_y.to_owned(),
                pet_offset_x: (geo.pet_offset_x * 100.0).round() / 100.0,
            },
            None => DesktopPetResizeLayout {
                align_x: "center".into(),
                align_y: "bottom".into(),
                pet_offset_x: 0.0,
            },
        });
    }

    anchor.mode = next_mode.clone();
    anchor.pet_phys_size = Some((pet_phys_w, pet_phys_h));
    if next_mode == "idle" {
        anchor.idle_pos = None;
        anchor.align_x = "center".into();
        anchor.align_y = "bottom".into();
        anchor.pet_offset_x = 0.0;
    } else if let Some(ref geo) = geometry {
        anchor.idle_pos = resolved_pet_pos;
        anchor.align_x = geo.align_x.to_owned();
        anchor.align_y = geo.align_y.to_owned();
        anchor.pet_offset_x = geo.pet_offset_x;
    }
    drop(anchor);

    if let (Some(prev), Some(ref geo)) = (prev_pos, &geometry) {
        let dx_logical = (geo.win_x - prev.x) as f64 / scale;
        let dy_top_down_logical = (geo.win_y - prev.y) as f64 / scale;
        platform::set_desktop_pet_frame_atomic(
            &window,
            dx_logical,
            dy_top_down_logical,
            next_w,
            next_h,
        )
        .map_err(|error| error.to_string())?;
    } else {
        window
            .set_size(LogicalSize::new(next_w, next_h))
            .map_err(|error| error.to_string())?;
    }

    let settled_pos = window
        .outer_position()
        .ok()
        .map(|p| (p.x, p.y))
        .or_else(|| geometry.as_ref().map(|g| (g.win_x, g.win_y)));
    anchor_state.0.lock().unwrap().last_set_pos = settled_pos;

    Ok(match geometry {
        Some(geo) => DesktopPetResizeLayout {
            align_x: geo.align_x.to_owned(),
            align_y: geo.align_y.to_owned(),
            pet_offset_x: (geo.pet_offset_x * 100.0).round() / 100.0,
        },
        None => DesktopPetResizeLayout {
            align_x: "center".into(),
            align_y: "bottom".into(),
            pet_offset_x: 0.0,
        },
    })
}

#[tauri::command]
fn agent_workspace_take_target(
    window: WebviewWindow,
    ack_tool_handoff_id: Option<String>,
) -> Option<Value> {
    if window.label() != AGENT_WORKSPACE_WINDOW_LABEL {
        return None;
    }
    let state = window.state::<AgentWorkspaceTarget>();
    let mut pending = state.0.lock().unwrap();
    if let Some(id) = ack_tool_handoff_id {
        // An active workspace already received this event. Drop its cold-start
        // copy without consuming a newer target or echoing attachment bytes.
        if pending.as_ref().and_then(|v| v["toolHandoffId"].as_str()) == Some(id.as_str()) {
            pending.take();
        }
        return None;
    }
    pending.take()
}

#[tauri::command]
fn agent_workspace_set_always_on_top(
    window: WebviewWindow,
    always_on_top: bool,
) -> Result<(), String> {
    if window.label() != AGENT_WORKSPACE_WINDOW_LABEL {
        return Err(crate::i18n::tr(
            "只能在工作台窗口切换置顶。",
            "Always-on-top can only be toggled in the Workspace window.",
        )
        .into());
    }
    window
        .set_always_on_top(always_on_top)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn dismiss_settings(window: WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), "settings" | AGENT_WORKSPACE_WINDOW_LABEL) {
        return Err(crate::i18n::tr(
            "管理窗口当前未打开。",
            "Management window is not currently open.",
        )
        .into());
    }
    window.hide().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    if window.label() == AGENT_WORKSPACE_WINDOW_LABEL {
        platform::webview_browser::refresh_viewport(window.app_handle());
    }
    Ok(())
}

#[tauri::command]
fn dismiss_launcher(window: WebviewWindow) -> Result<(), String> {
    close_panel(&window, true).map_err(|error| error.to_string())
}

async fn close_launcher_on_main(window: &WebviewWindow) -> Result<(), String> {
    let (send, mut result) = tauri::async_runtime::channel(1);
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.try_send(close_panel(&target, false).map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
    result
        .recv()
        .await
        .ok_or_else(|| crate::i18n::tr("无法关闭闪派框。", "Could not close Quick Dispatch.").to_owned())?
}

#[tauri::command]
fn launch_app(id: usize, window: WebviewWindow, catalog: State<'_, Catalog>) -> Result<(), String> {
    if window.label() != "launcher" {
        return Err(crate::i18n::tr(
            "只能从闪派框启动应用。",
            "Apps can only be launched from Quick Dispatch.",
        )
        .into());
    }
    let target = catalog
        .0
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|result| result.as_ref().ok())
        .and_then(|entries| entries.get(id))
        .map(|app| app.target.clone())
        .ok_or(crate::i18n::tr(
            "应用不在当前列表中。",
            "Application is not in the current list.",
        ))?;
    platform::open_app(&target)?;
    close_panel(&window, false).map_err(|error| error.to_string())
}

#[tauri::command]
async fn launcher_search_files(
    window: WebviewWindow,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<platform::LocalFileHit>, String> {
    if window.label() != "launcher" {
        return Err(crate::i18n::tr(
            "只能在闪派框搜索本地文件。",
            "Local file search is only available in Quick Dispatch.",
        )
        .into());
    }
    let trimmed = query.trim().to_owned();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(6).clamp(1, 8);
    tauri::async_runtime::spawn_blocking(move || platform::search_local_files(&trimmed, cap))
        .await
        .map_err(|_| crate::i18n::tr("文件搜索任务中断。", "File search task was interrupted.").to_owned())
}

#[tauri::command]
async fn launcher_open_path(
    window: WebviewWindow,
    path: String,
    reveal: Option<bool>,
) -> Result<(), String> {
    if window.label() != "launcher" {
        return Err(crate::i18n::tr(
            "只能在闪派框打开本地路径。",
            "Opening local paths is only available in Quick Dispatch.",
        )
        .into());
    }
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n::tr("文件路径不能为空。", "File path cannot be empty.").into());
    }
    let target = std::path::PathBuf::from(trimmed);
    if !target.exists() {
        return Err(crate::i18n::tr(
            "该文件或文件夹已不存在。",
            "The file or folder no longer exists.",
        )
        .into());
    }
    let should_reveal = reveal.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        if should_reveal {
            platform::reveal_path(&target)
        } else {
            platform::open_app(&target)
        }
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("打开本地路径任务中断。", "Task to open local path was interrupted.").to_owned()
    })??;
    close_launcher_on_main(&window).await
}

fn is_tool_host_window(label: &str) -> bool {
    label == "launcher" || label == "agent-workspace" || label.starts_with("pinned-tool-")
}

#[tauri::command]
async fn quick_search_local_files(
    window: WebviewWindow,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<platform::LocalFileHit>, String> {
    if !is_tool_host_window(window.label()) {
        return Err(crate::i18n::tr(
            "当前窗口不支持本地文件速查。",
            "Quick local file search is not supported in this window.",
        )
        .into());
    }
    let trimmed = query.trim().to_owned();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(24).clamp(1, 40);
    tauri::async_runtime::spawn_blocking(move || platform::search_local_files(&trimmed, cap))
        .await
        .map_err(|_| crate::i18n::tr("文件搜索任务中断。", "File search task was interrupted.").to_owned())
}

#[tauri::command]
async fn quick_open_local_path(
    window: WebviewWindow,
    path: String,
    reveal: Option<bool>,
) -> Result<(), String> {
    if !is_tool_host_window(window.label()) {
        return Err(crate::i18n::tr(
            "当前窗口不支持打开本地路径。",
            "Opening local paths is not supported in this window.",
        )
        .into());
    }
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n::tr("文件路径不能为空。", "File path cannot be empty.").into());
    }
    let target = std::path::PathBuf::from(trimmed);
    if !target.exists() {
        return Err(crate::i18n::tr(
            "该文件或文件夹已不存在。",
            "The file or folder no longer exists.",
        )
        .into());
    }
    let should_reveal = reveal.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        if should_reveal {
            platform::reveal_path(&target)
        } else {
            platform::open_app(&target)
        }
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("打开本地路径任务中断。", "Task to open local path was interrupted.").to_owned()
    })?
}

#[tauri::command]
async fn sample_screen_color(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Option<String>, String>>(1);
        app.run_on_main_thread(move || {
            platform::sample_screen_color(move |res| {
                let _ = tx.send(res);
            });
        })
        .map_err(|_| {
            crate::i18n::tr(
                "无法在主线程唤起系统屏幕取色器。",
                "Could not open the system screen color picker on the main thread.",
            )
            .to_owned()
        })?;
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv().map_err(|_| {
                crate::i18n::tr("屏幕取色会话已中断。", "Screen color picker session was interrupted.")
                    .to_owned()
            })?
        })
        .await
        .map_err(|_| {
            crate::i18n::tr("屏幕取色任务中断。", "Screen color picker task was interrupted.").to_owned()
        })?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        Err(crate::i18n::tr(
            "当前系统暂不支持原生屏幕取色器，请直接输入 HEX 或 RGB 色值。",
            "Native screen color picker is not supported on this system. Please enter a HEX or RGB value directly.",
        )
        .into())
    }
}

#[tauri::command]
async fn launcher_run_system_action(
    window: WebviewWindow,
    app: AppHandle,
    action_id: String,
) -> Result<(), String> {
    if window.label() != "launcher" {
        return Err(crate::i18n::tr(
            "只能在闪派框执行系统动作。",
            "System actions can only be run from Quick Dispatch.",
        )
        .into());
    }
    let action = action_id.trim().to_owned();
    match action.as_str() {
        "open_screenshot" => {
            request_global_screenshot(&app);
            Ok(())
        }
        "open_desk" => {
            agent_workspace_open(app, Some(serde_json::json!({ "section": "tasks" }))).await
        }
        "open_preferences" => show_settings(app, None).await,
        "toggle_appearance" | "lock_screen" | "open_system_settings" | "open_trash" => {
            tauri::async_runtime::spawn_blocking(move || platform::run_system_action(&action))
                .await
                .map_err(|_| {
                    crate::i18n::tr("系统动作执行中断。", "System action execution was interrupted.")
                        .to_owned()
                })??;
            close_launcher_on_main(&window).await
        }
        _ => Err(if crate::i18n::is_en() {
            format!("Unsupported system action: {action}")
        } else {
            format!("不支持的系统动作：{action}")
        }),
    }
}

#[tauri::command]
fn resize_launcher(
    window: WebviewWindow,
    width: f64,
    height: f64,
    animate: Option<bool>,
) -> Result<(), String> {
    if window.label() != "launcher" || !width.is_finite() || !height.is_finite() {
        return Err(crate::i18n::tr("Keyline 窗口尺寸无效。", "Invalid Keyline window dimensions.").into());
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

#[tauri::command]
fn trigger_launcher_open(app: AppHandle) {
    request_show(&app);
}

#[tauri::command]
async fn desktop_references(window: WebviewWindow) -> Option<context::DesktopReferences> {
    let focus = match window.label() {
        "launcher" => Some((*window.state::<PreviousFocus>().0.lock().ok()?)?),
        AGENT_WORKSPACE_WINDOW_LABEL => None,
        _ => return None,
    };
    tauri::async_runtime::spawn_blocking(move || context::capture_desktop_references(focus))
        .await
        .ok()
        .flatten()
}

// An explicit system picker, never a background screenshot. Keep the draft
// window alive during selection and do not replace the user's clipboard.
#[tauri::command]
async fn capture_reference_screenshot(
    window: WebviewWindow,
    window_mode: bool,
) -> Result<Option<CapturedScreenshot>, String> {
    if !matches!(window.label(), "launcher" | AGENT_WORKSPACE_WINDOW_LABEL) {
        return Err(crate::i18n::tr("请从输入框截屏。", "Capture from a draft.").into());
    }
    let _guard = window.state::<file_dialogs::FileSaveState>().begin(window.label())?;
    let result = capture_region_png_with_bytes(window_mode).await;
    if window.is_visible().unwrap_or(false) {
        let _ = window.set_focus();
    }
    let captured = result?;
    #[cfg(target_os = "macos")]
    if captured.is_none() && !crate::permissions::has_screen_recording_permission() {
        return Err("screen_recording_required".into());
    }
    Ok(captured.map(|(shot, _)| shot))
}

#[tauri::command]
async fn launcher_frontmost_context(app: AppHandle) -> Option<crate::context::FrontmostContext> {
    let focus = *app.state::<PreviousFocus>().0.lock().unwrap();
    tauri::async_runtime::spawn_blocking(move || crate::context::capture_frontmost_context(focus))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
fn trigger_screenshot_capture(app: AppHandle) {
    request_global_screenshot(&app);
}

fn show_launcher(app: &AppHandle) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("launcher") else {
        return Ok(());
    };
    if !panel_needs_open(&window)? {
        return Ok(());
    }

    let _ = app.emit("quickstart-signal", "launcher");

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
    #[cfg(target_os = "windows")]
    let mut context = crate::platform::configure_webview_graphics(tauri::generate_context!());
    #[cfg(not(target_os = "windows"))]
    let mut context = tauri::generate_context!();
    let hot_ui_state = crate::ota::HotUiAssetState::load_initial(
        &context.config().identifier,
        env!("CARGO_PKG_VERSION"),
    );
    let embedded_assets = context.set_assets(Box::new(crate::ota::EmptyAssets));
    context.set_assets(Box::new(crate::ota::HotSwapAssets::new(
        embedded_assets,
        hot_ui_state.clone(),
    )));
    if let Err(error) = crate::coexistence::ensure_safe_runtime_identity(
        &context.config().identifier,
        cfg!(debug_assertions),
        crate::coexistence::allow_debug_release_id_from_env(),
    ) {
        eprintln!("{error}");
        std::process::exit(1);
    }
    // Keep the guard alive through RunEvent::Exit, including session and daemon
    // cleanup. A duplicate must exit before any persistent initialization.
    #[cfg(target_os = "macos")]
    let _launcher_lock = match crate::coexistence::claim_launcher(&context.config().identifier) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            eprintln!("{} is already running", context.config().identifier);
            return;
        }
        Err(error) => {
            eprintln!("Could not lock {}: {error}", context.config().identifier);
            std::process::exit(1);
        }
    };
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(
        |app: &AppHandle, args, _cwd| {
            // A login trigger must not bring a running workspace to the front.
            if let Some(url) = args.iter().skip(1).find(|arg| arg.starts_with("keyline://")) {
                dispatch_deep_link(app, url);
            } else if should_show_workspace_on_launch(&args) {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = agent_workspace_open(handle, None).await {
                        eprintln!("Could not restore Keyline on second launch: {error}");
                    }
                });
            }
        },
    ));
    builder
        .manage(hot_ui_state)
        .manage(Catalog::default())
        .manage(PreviousFocus::default())
        .manage(LauncherSuspended::default())
        .manage(geometry::LauncherGeometry::default())
        .manage(shortcut::LauncherShortcut::default())
        .manage(shortcut::ScreenshotShortcut::default())
        .manage(shortcut::PttShortcut::default())
        .manage(PendingScreenshot::default())
        .manage(ScreenshotOverlayState::default())
        .manage(ContextPanel::default())
        .manage(LauncherContext::default())
        .manage(AgentWorkspaceTarget::default())
        .manage(crate::session_lifecycle::SessionLifecycleState::default())
        .manage(PendingDeepLink::default())
        .manage(DesktopPetAnchor::default())
        .manage(NotificationDedup::default())
        .manage(CachedNotificationSettings::default())
        .manage(CachedDesktopPetSettings::default())
        .manage(CachedDynamicIslandSettings::default())
        .manage(crate::i18n::CachedLocalePreference::default())
        .manage(CachedThemeSettings::default())
        .manage(TrayLiveMenu::default())
        .manage(ClosingPanels::default())
        .manage(pinned::PinnedTools::default())
        .manage(agent::AgentState::default())
        .manage(crate::html_preview::HtmlPreviewStore::default())
        .manage(file_dialogs::FileSaveState::default())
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
            agent::ARTIFACT_SCHEME,
            |context, request, responder| {
                let app = context.app_handle().clone();
                let label = context.webview_label().to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    responder.respond(agent::serve_artifact_protocol(&app, &label, request));
                });
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            crate::html_preview::PREVIEW_SCHEME,
            |context, request, responder| {
                let app = context.app_handle().clone();
                let label = context.webview_label().to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    responder.respond(crate::html_preview::serve_html_preview_protocol(
                        &app, &label, request,
                    ));
                });
            },
        )
        .invoke_handler(tauri::generate_handler![
            locale_settings,
            set_locale_preference,
            app_catalog,
            desktop_material,
            system_colors,
            theme_settings_get,
            theme_settings_save,
            shortcut::shortcut_ready,
            shortcut::launcher_shortcut_settings,
            shortcut::set_launcher_shortcut,
            shortcut::screenshot_shortcut_settings,
            shortcut::set_screenshot_shortcut,
            shortcut::ptt_shortcut_settings,
            shortcut::set_ptt_shortcut,
            crate::autostart::autostart_status,
            crate::autostart::set_autostart_enabled,
            take_pending_screenshot,
            screenshot_overlay_session,
            screenshot_overlay_copy_region,
            screenshot_overlay_crop,
            screenshot_overlay_dismiss,
            trigger_launcher_open,
            trigger_screenshot_capture,
            dismiss_launcher,
            resize_launcher,
            launch_app,
            launcher_frontmost_context,
            desktop_references,
            capture_reference_screenshot,
            launcher_search_files,
            launcher_open_path,
            quick_search_local_files,
            quick_open_local_path,
            sample_screen_color,
            launcher_run_system_action,
            copy_text,
            crate::system_clipboard::launcher_clipboard_preview,
            crate::system_clipboard::read_clipboard_text,
            context_snapshot,
            context_image,
            open_context_in_launcher,
            open_context_installation,
            finish_context_installation,
            take_context_handoff,
            pinned::open_pinned_tool,
            pinned::open_pinned_screenshot,
            pinned::resize_pinned_screenshot,
            pinned::take_pinned_tool,
            pinned::close_pinned_tool,
            pinned::set_pinned_always_on_top,
            dismiss_context,
            context_browser_action,
            context_replace_selection,
            voice_dictation_start,
            voice_dictation_stop,
            focus_context_detail,
            set_context_panel_height,
            show_settings,
            agent_workspace_open,
            agent_workspace_take_target,
            deep_links::take_pending_deep_link,
            agent_workspace_set_always_on_top,
            desktop_pet_settings,
            desktop_pet_save_settings,
            desktop_pet_toggle,
            desktop_pet_show,
            desktop_pet_hide,
            desktop_pet_is_visible,
            desktop_pet_resize,
            desktop_pet_set_hit_rects,
            desktop_pet_dismiss_bubbles,
            dynamic_island_settings,
            dynamic_island_save_settings,
            dynamic_island_toggle,
            dynamic_island_show,
            dynamic_island_hide,
            dynamic_island_is_visible,
            dynamic_island_metrics,
            dynamic_island_resize,
            dynamic_island_set_hit_rect,
            dynamic_island_set_pointer_cursor,
            dynamic_island_set_stage_active,
            dynamic_island_morph_stage,
            dynamic_island_sync_pill,
            dynamic_island_open_launcher,
            desktop_notify,
            desktop_notification_settings,
            desktop_notification_set_enabled,
            desktop_notification_set_overlay_priority,
            desktop_notification_test,
            platform_capabilities,
            tray_update_status,
            dismiss_settings,
            context::context_permission_status,
            context::open_context_permissions,
            crate::permissions::system_permissions_status,
            crate::permissions::system_permission_request,
            crate::permissions::system_permission_open_settings,
            context::set_context_enabled,
            context::set_context_hold_duration,
            agent::agent_snapshot,
            agent::agent_history_anchor,
            agent::agent_restart,
            agent::agent_tool_output,
            agent::agent_open_link,
            agent::agent_open_org_dir,
            agent::agent_open_terminal_dir,
            agent::agent_workspace_reveal,
            agent::agent_workspace_trash,
            agent::agent_workspace_open_file,
            agent::agent_workspace_copy_file,
            agent::agent_workspace_preview_html,
            agent::agent_workspace_save_file,
            agent::agent_project_wiki_import_files,
            agent::agent_pick_files,
            agent::agent_upload_begin,
            agent::agent_upload_chunk,
            agent::agent_upload_finish,
            agent::agent_upload_abort,
            agent::agent_pick_directory,
            agent::tool_pick_data_source,
            agent::agent_runtime_pick_executable,
            agent::agent_runtime_open_url,
            agent::agent_runtime_open_terminal_login,
            agent::agent_send,
            agent::agent_workspace_rpc,
            agent::read_dropped_files,
            agent::agent_read_clipboard_files,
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
            agent::agent_skills_remote_browse,
            agent::agent_skill_install_remote,
            agent::agent_skills_check_updates,
            agent::agent_skill_sync_upstream,
            agent::agent_skills_sync_all_upstream,
            agent::agent_skill_set_enabled,
            agent::agent_skill_pick,
            agent::agent_skill_pick_folder,
            agent::agent_sync_pick_folder,
            agent::agent_skill_import,
            agent::agent_skill_import_dir,
            agent::agent_skill_scaffold,
            agent::agent_skill_read_file,
            agent::agent_skill_reveal,
            agent::agent_tool_data_reveal,
            agent::agent_tool_source_reveal,
            agent::agent_secret_approval_submit,
            agent::agent_tool_secret_set,
            agent::agent_tool_secret_delete,
            agent::agent_skill_remove,
            agent::agent_memory_graph,
            agent::agent_memory_graph_versions,
            agent::agent_memory_update,
            agent::agent_memory_delete,
            agent::agent_file_list_open_apps,
            agent::agent_artifact_get,
            agent::agent_artifact_read,
            agent::agent_artifact_save,
            agent::agent_artifact_open,
            agent::agent_artifact_reveal,
            agent::agent_artifact_copy_file,
            agent::agent_artifact_preview_html,
            crate::html_preview::agent_html_preview_register,
            crate::html_preview::agent_html_preview_release,
            agent::agent_draft_attachment_read,
            agent::agent_draft_attachment_open,
            agent::agent_draft_attachment_copy,
            file_dialogs::tool_save_file,
            file_dialogs::tool_pick_image,
            qr_decode::decode_qr_image,
            crate::table_ocr::tool_table_ocr,
            crate::table_ocr::quick_ocr_image,
            records::copy_image_base64,
            crate::browser::browser_viewport_sync,
            crate::browser::browser_capture_poster,
            crate::browser::browser_popup_bookmark_menu,
            crate::browser_favicons::browser_favicons_resolve,
            crate::browser_import::browser_chrome_list_profiles,
            crate::browser_import::browser_chrome_import,
            crate::ota::host_runtime_info,
            crate::ota::ota_mark_ui_healthy,
            crate::ota::ota_report_ui_boot_failure,
            crate::ota::ota_apply_ui_reload,
            crate::ota::ota_set_channel,
            crate::ota::ota_rollback_to_embedded
        ])
        .setup(|app| {
            crate::i18n::init(app.handle());
            if let Some(trial_ver) = app
                .state::<crate::ota::HotUiAssetState>()
                .active_trial_ui_version()
            {
                crate::ota::arm_ui_boot_watchdog(app.handle(), trial_ver);
            }
            let initial_yielding = crate::coexistence::initialize(app.handle());
            if let Err(error) = app
                .state::<crate::session_lifecycle::SessionLifecycleState>()
                .initialize(app.handle())
            {
                eprintln!("Could not initialize app session lifecycle state: {error}");
            }
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);

            let _workspace = build_agent_workspace_window(app.handle())?;
            crate::browser::initialize(app.handle());

            let window = app
                .get_webview_window("launcher")
                .ok_or("launcher window is missing")?;
            platform::configure_window(&window)?;
            apply_native_theme_to_window(app.handle(), &window);
            geometry::initialize(app.handle());
            let development_app = crate::coexistence::is_dev_app(app.handle());
            if development_app {
                window.set_title("Keyline Dev")?;
            }

            let context_size = context_size(CONTEXT_MENU_HEIGHT);
            let context_window = crate::platform::webview_window(app, "context", WebviewUrl::default())
                .title(crate::i18n::tr("随境面板", "Context Panel"))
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
            apply_native_theme_to_window(app.handle(), &context_window);

            let screenshot_window =
                crate::platform::webview_window(app, SCREENSHOT_WINDOW_LABEL, WebviewUrl::default())
                    .title(crate::i18n::tr("截屏", "Screenshot"))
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
            apply_native_theme_to_window(app.handle(), &screenshot_window);

            let tray_status_item = MenuItem::with_id(
                app,
                "tray-status",
                crate::i18n::tr("状态：全部空闲，待命中", "Status: All idle, ready"),
                true,
                None::<&str>,
            )?;
            let tray_coexistence_item = if development_app {
                Some(MenuItem::with_id(
                    app,
                    "tray-coexistence",
                    coexistence_menu_label(initial_yielding),
                    false,
                    None::<&str>,
                )?)
            } else {
                None
            };
            let tray_sep = PredefinedMenuItem::separator(app)?;
            let app_label = if development_app {
                "Keyline Dev"
            } else {
                "Keyline"
            };
            let workspace_label = if crate::i18n::is_en() {
                format!("Open {app_label} Workspace")
            } else {
                format!("打开 {app_label} 指挥台")
            };
            let workspace_item = MenuItem::with_id(
                app,
                AGENT_WORKSPACE_WINDOW_LABEL,
                workspace_label,
                true,
                None::<&str>,
            )?;
            let desktop_pet_item = MenuItem::with_id(
                app,
                DESKTOP_PET_WINDOW_LABEL,
                crate::i18n::tr("桌面宠物", "Desktop Pet"),
                true,
                None::<&str>,
            )?;
            let dynamic_island_item = MenuItem::with_id(
                app,
                DYNAMIC_ISLAND_WINDOW_LABEL,
                crate::i18n::tr("灵动岛", "Dynamic Island"),
                true,
                None::<&str>,
            )?;
            let open = MenuItem::with_id(
                app,
                "open",
                crate::i18n::tr("唤出闪派指令框", "Open Quick Dispatch"),
                true,
                None::<&str>,
            )?;
            let capture_item = MenuItem::with_id(
                app,
                "capture-region",
                crate::i18n::tr("全局框选截屏", "Capture Screen Region"),
                true,
                None::<&str>,
            )?;
            let settings_label = if crate::i18n::is_en() {
                format!("{app_label} Settings…")
            } else {
                format!("{app_label} 设置…")
            };
            let settings = MenuItem::with_id(app, "settings", settings_label, true, None::<&str>)?;
            let quit_label = if crate::i18n::is_en() {
                format!("Quit {app_label}")
            } else {
                format!("退出 {app_label}")
            };
            let quit = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)?;
            let menu = if let Some(coexistence_item) = &tray_coexistence_item {
                Menu::with_items(
                    app,
                    &[
                        &tray_status_item,
                        coexistence_item,
                        &tray_sep,
                        &workspace_item,
                        &dynamic_island_item,
                        &desktop_pet_item,
                        &open,
                        &capture_item,
                        &settings,
                        &quit,
                    ],
                )?
            } else {
                Menu::with_items(
                    app,
                    &[
                        &tray_status_item,
                        &tray_sep,
                        &workspace_item,
                        &dynamic_island_item,
                        &desktop_pet_item,
                        &open,
                        &capture_item,
                        &settings,
                        &quit,
                    ],
                )?
            };
            {
                let tray_state = app.state::<TrayLiveMenu>();
                let mut guard = tray_state.0.lock().unwrap();
                guard.item = Some(tray_status_item);
                guard.coexistence_item = tray_coexistence_item;
                guard.workspace_item = Some(workspace_item);
                guard.desktop_pet_item = Some(desktop_pet_item);
                guard.dynamic_island_item = Some(dynamic_island_item);
                guard.open_item = Some(open);
                guard.capture_item = Some(capture_item);
                guard.settings_item = Some(settings);
                guard.quit_item = Some(quit);
            }
            #[cfg(target_os = "macos")]
            let icon = if development_app {
                tauri::include_image!("icons/status-dev-template@2x.png")
            } else {
                tauri::include_image!("icons/status-template@2x.png")
            };
            #[cfg(not(target_os = "macos"))]
            let icon = app
                .default_window_icon()
                .ok_or("app icon is missing")?
                .clone();
            let initial_tooltip = if crate::i18n::is_en() {
                format!("{app_label} · Ready")
            } else {
                format!("{app_label} · 待命中")
            };
            let tray = TrayIconBuilder::with_id(shortcut::TRAY_ID);
            #[cfg(windows)]
            let tray = tray.show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
                if let TrayIconEvent::Click { button: MouseButton::Left,
                    button_state: MouseButtonState::Up, .. } = event {
                    let handle = tray.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = agent_workspace_open(handle, None).await {
                            eprintln!("Could not restore Keyline workspace: {error}");
                        }
                    });
                }
            });
            tray.icon(icon)
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip(initial_tooltip)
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
                    DYNAMIC_ISLAND_WINDOW_LABEL => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = dynamic_island_toggle(handle).await {
                                eprintln!("Could not toggle dynamic island: {error}");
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
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            shortcut::setup(app.handle());
            refresh_tray_visuals(app.handle());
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
            if load_dynamic_island_settings(app.handle()).show_on_startup {
                if let Err(error) = show_dynamic_island_window(app.handle()) {
                    eprintln!("Could not auto-show dynamic island on launch: {error}");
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
                "settings" | AGENT_WORKSPACE_WINDOW_LABEL,
                WindowEvent::CloseRequested { api, .. },
            ) => {
                api.prevent_close();
                let _ = window.hide();
                #[cfg(windows)]
                if window.label() == AGENT_WORKSPACE_WINDOW_LABEL {
                    platform::webview_browser::refresh_viewport(window.app_handle());
                }
            }
            #[cfg(windows)]
            (AGENT_WORKSPACE_WINDOW_LABEL, WindowEvent::Moved(_) | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. } | WindowEvent::Focused(true)) => {
                platform::webview_browser::refresh_viewport(window.app_handle());
            }
            (DESKTOP_PET_WINDOW_LABEL, WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = hide_desktop_pet_window(window.app_handle());
            }
            (DYNAMIC_ISLAND_WINDOW_LABEL, WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = hide_dynamic_island_window(window.app_handle());
            }
            (SCREENSHOT_WINDOW_LABEL, WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                dismiss_screenshot_overlay_inner(window.app_handle(), true);
            }
            (SCREENSHOT_WINDOW_LABEL, WindowEvent::Focused(false)) => {
                let should_dismiss = {
                    let state = window.app_handle().state::<ScreenshotOverlayState>();
                    let guard = state.0.lock().unwrap();
                    guard
                        .as_ref()
                        .is_some_and(|session| session.revealed_at.elapsed() >= Duration::from_millis(700))
                };
                if should_dismiss && window.is_visible().unwrap_or(false) {
                    dismiss_screenshot_overlay_inner(window.app_handle(), false);
                }
            }
            (label @ ("launcher" | "context"), WindowEvent::Focused(false))
                if file_dialogs::has_open_dialog(window.app_handle(), label) => {}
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
            (label, WindowEvent::Destroyed) if pinned::is_pinned_label(label) => {
                pinned::destroy(window.app_handle(), label);
            }
            #[cfg(target_os = "macos")]
            (label, WindowEvent::Focused(_)) if pinned::is_pinned_label(label) => {
                pinned::sync_window_levels(window.app_handle());
            }
            _ => {}
        })
        .build(context)
        .expect("failed to initialize Keyline")
        .run(|app, event| match event {
            RunEvent::Exit => {
                app.state::<crate::session_lifecycle::SessionLifecycleState>()
                    .mark_clean_exit();
                crate::coexistence::shutdown();
                #[cfg(target_os = "macos")]
                {
                    platform::stop_observing_system_colors();
                    platform::remove_pinned_window_shortcut();
                }
                if let Some(window) = app.get_webview_window("launcher") {
                    geometry::observe(&window);
                }
                geometry::flush(app);
                app.state::<agent::AgentState>().shutdown();
            }
            RunEvent::Ready => {
                tauri::async_runtime::spawn_blocking(|| {
                    let _ = crate::credentials::ephemeral_secret_cleanup_stale();
                });
                crate::coexistence::start_monitor(app);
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
                for arg in std::env::args().skip(1) {
                    if arg.starts_with("keyline://") {
                        dispatch_deep_link(app, &arg);
                        break;
                    }
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                for url in urls {
                    let raw = url.as_str();
                    if raw.starts_with("keyline://") {
                        dispatch_deep_link(app, raw);
                        break;
                    }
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
    use super::{
        clamp_desktop_pet_size, clamp_dynamic_island_expanded_width,
        clamp_dynamic_island_hover_delay_ms, compute_pet_idle_resize_position,
        compute_pet_window_geometry, desktop_pet_compact_size, format_tray_visuals_for,
        infer_pet_notification_meta, normalize_overlay_priority, parse_deep_link_url,
        resolve_notification_route, should_show_workspace_on_launch, DesktopPetDismissPayload,
        DesktopPetSettings, DynamicIslandSettings, NotificationRoute, DESKTOP_PET_DEFAULT_SIZE,
        DESKTOP_PET_MAX_SIZE, DESKTOP_PET_MIN_SIZE, DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH,
        DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS, DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH,
        DYNAMIC_ISLAND_MAX_HOVER_DELAY_MS, DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH,
        DYNAMIC_ISLAND_MIN_HOVER_DELAY_MS,
    };

    #[test]
    fn context_install_handoff_requires_a_scoped_context_request() {
        let id = uuid::Uuid::new_v4().to_string();
        let mut target = serde_json::json!({
            "toolHandoffId": id,
            "installContinuation": { "origin": "context", "returnOrgId": "org:1" }
        });
        assert_eq!(super::context_install_id(&target), Some(id.as_str()));
        target["toolHandoffId"] = serde_json::json!("");
        assert!(super::context_install_id(&target).is_none());
        target["toolHandoffId"] = serde_json::json!(id);
        target["installContinuation"]["origin"] = serde_json::json!("launcher");
        assert!(super::context_install_id(&target).is_none());
        target["installContinuation"]["origin"] = serde_json::json!("context");
        target["installContinuation"]["returnOrgId"] = serde_json::json!("");
        assert!(super::context_install_id(&target).is_none());
    }

    #[test]
    fn parses_keyline_deep_link_urls() {
        let task = parse_deep_link_url("keyline://task?text=%E6%95%B4%E7%90%86%E5%91%A8%E6%8A%A5&project=proj-1").unwrap();
        assert_eq!(task.action, "task");
        assert_eq!(task.params.get("text").map(String::as_str), Some("整理周报"));
        assert_eq!(task.params.get("project").map(String::as_str), Some("proj-1"));

        let run = parse_deep_link_url("keyline://run?playbook=daily-check&env=prod").unwrap();
        assert_eq!(run.action, "run");
        assert_eq!(run.params.get("playbook").map(String::as_str), Some("daily-check"));
        assert_eq!(run.params.get("env").map(String::as_str), Some("prod"));

        let open = parse_deep_link_url("keyline://open?section=settings&settingsPage=usage").unwrap();
        assert_eq!(open.action, "open");
        assert_eq!(open.params.get("section").map(String::as_str), Some("settings"));
        assert_eq!(open.params.get("settingsPage").map(String::as_str), Some("usage"));

        let tpl = parse_deep_link_url("keyline://template/pr-review-kit").unwrap();
        assert_eq!(tpl.action, "template");
        assert_eq!(tpl.params.get("slug").map(String::as_str), Some("pr-review-kit"));

        let tpl_q = parse_deep_link_url("keyline://template?slug=sample-release-notes-tool").unwrap();
        assert_eq!(tpl_q.action, "template");
        assert_eq!(tpl_q.params.get("slug").map(String::as_str), Some("sample-release-notes-tool"));

        let join = parse_deep_link_url("keyline://join-space/abc123xyz9").unwrap();
        assert_eq!(join.action, "join-space");
        assert_eq!(join.params.get("code").map(String::as_str), Some("abc123xyz9"));

        let space_tpl = parse_deep_link_url("keyline://space/spc_123456/template/code-review").unwrap();
        assert_eq!(space_tpl.action, "space-template");
        assert_eq!(space_tpl.params.get("spaceId").map(String::as_str), Some("spc_123456"));
        assert_eq!(space_tpl.params.get("slug").map(String::as_str), Some("code-review"));

        assert!(parse_deep_link_url("https://example.com/task").is_none());
        assert!(parse_deep_link_url("keyline://unknown?x=1").is_none());
    }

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

    #[test]
    fn distinguishes_dev_and_release_tray_tooltips_with_clean_titles() {
        let (title, tooltip, _) = format_tray_visuals_for(false, false, false, 0, 0, 0);
        assert_eq!(title, "");
        assert_eq!(tooltip, "Keyline · 待命中");

        let (title, tooltip, _) = format_tray_visuals_for(false, true, false, 0, 0, 0);
        assert_eq!(title, "");
        assert_eq!(tooltip, "Keyline Dev · 待命中");

        let (title, tooltip, _) = format_tray_visuals_for(false, true, true, 2, 0, 0);
        assert_eq!(title, " 2");
        assert!(tooltip.starts_with("Keyline Dev · 2 项推进中"));
        assert!(tooltip.contains("共存避让中"));

        let (title, tooltip, _) = format_tray_visuals_for(false, true, true, 1, 3, 0);
        assert_eq!(title, " · 3");
        assert!(tooltip.contains("Keyline Dev"));
        assert!(tooltip.contains("共存避让中"));

        // Verify English localization output as well
        let (en_title, en_tooltip, en_menu) = format_tray_visuals_for(true, false, false, 0, 0, 0);
        assert_eq!(en_title, "");
        assert_eq!(en_tooltip, "Keyline · Ready");
        assert_eq!(en_menu, "Status: All idle, ready");

        let (en_title, en_tooltip, en_menu) = format_tray_visuals_for(true, true, true, 1, 2, 0);
        assert_eq!(en_title, " · 2");
        assert_eq!(en_tooltip, "Keyline Dev · 2 pending decision · 1 in progress (Yielding)");
        assert_eq!(en_menu, "Inbox: 2 pending decision · 1 in progress");
    }

    #[test]
    fn routes_notifications_across_island_pet_and_system() {
        // Pet only visible + bubble enabled -> pet bubble
        assert_eq!(
            resolve_notification_route(true, true, true, false, true, "island_first", false, false),
            NotificationRoute::DesktopPetBubble
        );
        assert_eq!(
            resolve_notification_route(false, true, true, false, true, "pet_first", false, false),
            NotificationRoute::DesktopPetBubble
        );

        // Both visible: respects island_first / pet_first / both
        assert_eq!(
            resolve_notification_route(true, true, true, true, true, "island_first", false, false),
            NotificationRoute::DynamicIsland
        );
        assert_eq!(
            resolve_notification_route(true, true, true, true, true, "pet_first", false, false),
            NotificationRoute::DesktopPetBubble
        );
        assert_eq!(
            resolve_notification_route(true, true, true, true, true, "both", false, false),
            NotificationRoute::BothOverlays
        );

        // Island visible but alerts disabled -> falls through to pet
        assert_eq!(
            resolve_notification_route(true, true, true, true, false, "island_first", false, false),
            NotificationRoute::DesktopPetBubble
        );

        // Focused workspace suppresses normal notifications unless allow_when_focused is set
        assert_eq!(
            resolve_notification_route(true, true, true, true, true, "island_first", true, false),
            NotificationRoute::Suppressed
        );
        assert_eq!(
            resolve_notification_route(true, true, true, true, true, "island_first", true, true),
            NotificationRoute::DynamicIsland
        );

        // Neither overlay ready -> fall back cleanly to system notifications
        assert_eq!(
            resolve_notification_route(true, false, true, false, true, "island_first", false, false),
            NotificationRoute::NativeSystem
        );
        assert_eq!(
            resolve_notification_route(true, true, false, true, false, "both", false, false),
            NotificationRoute::NativeSystem
        );

        // All channels unavailable/disabled -> suppressed
        assert_eq!(
            resolve_notification_route(false, false, true, false, true, "island_first", false, false),
            NotificationRoute::Suppressed
        );
        assert_eq!(
            resolve_notification_route(false, true, false, true, false, "pet_first", false, false),
            NotificationRoute::Suppressed
        );
    }

    #[test]
    fn dynamic_island_settings_defaults_and_clamps() {
        let fresh = DynamicIslandSettings::default();
        assert_eq!(fresh.show_on_startup, !cfg!(windows));
        assert!(fresh.hover_to_expand);
        assert!(fresh.alerts_enabled);
        assert!(!fresh.follow_cursor_display);
        assert_eq!(fresh.hover_delay_ms, DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS);
        assert_eq!(fresh.expanded_width, DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH);

        let empty: DynamicIslandSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, fresh);
        assert_eq!(fresh.pinned_quota_provider_id, None);

        let pinned: DynamicIslandSettings =
            serde_json::from_str(r#"{"pinnedQuotaProviderId":"  rt:codex  "}"#).unwrap();
        assert_eq!(
            super::normalize_pinned_quota_provider_id(pinned.pinned_quota_provider_id),
            Some("rt:codex".to_owned())
        );
        assert_eq!(
            super::normalize_pinned_quota_provider_id(Some("   ".to_owned())),
            None
        );

        assert_eq!(clamp_dynamic_island_hover_delay_ms(0), DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS);
        assert_eq!(clamp_dynamic_island_hover_delay_ms(20), DYNAMIC_ISLAND_MIN_HOVER_DELAY_MS);
        assert_eq!(clamp_dynamic_island_hover_delay_ms(5000), DYNAMIC_ISLAND_MAX_HOVER_DELAY_MS);

        assert_eq!(clamp_dynamic_island_expanded_width(0), DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH);
        assert_eq!(clamp_dynamic_island_expanded_width(200), DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH);
        assert_eq!(clamp_dynamic_island_expanded_width(1200), DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH);

        assert_eq!(normalize_overlay_priority("island_first"), "island_first");
        assert_eq!(normalize_overlay_priority("pet_first"), "pet_first");
        assert_eq!(normalize_overlay_priority("both"), "both");
        assert_eq!(normalize_overlay_priority("invalid"), "island_first");
    }

    #[test]
    fn infers_pet_notification_kind_tone_and_approval_id() {
        assert_eq!(
            infer_pet_notification_meta("live-approval:ap_123"),
            ("approval", "warn", Some("ap_123".to_owned()))
        );
        assert_eq!(
            infer_pet_notification_meta("matter-done:task_1"),
            ("task_done", "ready", None)
        );
        assert_eq!(
            infer_pet_notification_meta("matter-failed:task_1:123"),
            ("task_failed", "error", None)
        );
        assert_eq!(
            infer_pet_notification_meta("matter-boss:task_1:123"),
            ("decision", "warn", None)
        );
        assert_eq!(
            infer_pet_notification_meta("connector:evt_9"),
            ("external", "warn", None)
        );
        assert_eq!(
            infer_pet_notification_meta("chat-reply:run_9"),
            ("chat", "ready", None)
        );
        assert_eq!(
            infer_pet_notification_meta("test:abc"),
            ("test", "info", None)
        );
    }

    #[test]
    fn builds_pet_dismiss_payload_from_workspace_open_target() {
        assert_eq!(
            DesktopPetDismissPayload::from_target_value(&serde_json::json!({
                "section": "inbox"
            })),
            None
        );
        assert_eq!(
            DesktopPetDismissPayload::from_target_value(&serde_json::json!({
                "taskId": "task-42",
                "approvalId": "ap-9"
            })),
            Some(DesktopPetDismissPayload {
                ids: None,
                task_id: Some("task-42".to_owned()),
                channel_id: None,
                approval_id: Some("ap-9".to_owned()),
                browser_tab_id: None,
            })
        );
        assert_eq!(
            DesktopPetDismissPayload::from_target_value(&serde_json::json!({
                "section": "browser",
                "browserTabId": "tab-7",
                "taskId": "  "
            })),
            Some(DesktopPetDismissPayload {
                ids: None,
                task_id: None,
                channel_id: None,
                approval_id: None,
                browser_tab_id: Some("tab-7".to_owned()),
            })
        );
    }

    #[test]
    fn desktop_pet_settings_defaults_startup_bubble_and_size() {
        let fresh = DesktopPetSettings::default();
        assert!(fresh.show_on_startup);
        assert!(fresh.bubble_notifications);
        assert_eq!(fresh.size, DESKTOP_PET_DEFAULT_SIZE);

        let empty: DesktopPetSettings = serde_json::from_str("{}").unwrap();
        assert!(empty.show_on_startup);
        assert!(empty.bubble_notifications);
        assert_eq!(empty.size, DESKTOP_PET_DEFAULT_SIZE);

        let legacy: DesktopPetSettings =
            serde_json::from_str(r#"{"name":"Mochi","showOnStartup":false}"#).unwrap();
        assert_eq!(legacy.name, "Mochi");
        assert!(!legacy.show_on_startup);
        assert!(legacy.bubble_notifications);
        assert_eq!(legacy.size, DESKTOP_PET_DEFAULT_SIZE);

        let disabled: DesktopPetSettings =
            serde_json::from_str(r#"{"name":"Mochi","bubbleNotifications":false,"size":128}"#)
                .unwrap();
        assert!(disabled.show_on_startup);
        assert!(!disabled.bubble_notifications);
        assert_eq!(disabled.size, 128);

        assert_eq!(clamp_desktop_pet_size(0), DESKTOP_PET_DEFAULT_SIZE);
        assert_eq!(clamp_desktop_pet_size(24), DESKTOP_PET_MIN_SIZE);
        assert_eq!(clamp_desktop_pet_size(118), 118);
        assert_eq!(clamp_desktop_pet_size(400), DESKTOP_PET_MAX_SIZE);
    }

    #[test]
    fn desktop_pet_compact_size_and_idle_resize_anchor_in_place() {
        assert_eq!(desktop_pet_compact_size(64), (132.0, 114.0));
        assert_eq!(desktop_pet_compact_size(92), (132.0, 142.0));
        assert_eq!(desktop_pet_compact_size(118), (158.0, 168.0));
        assert_eq!(desktop_pet_compact_size(144), (184.0, 194.0));
        assert_eq!(desktop_pet_compact_size(156), (196.0, 206.0));

        let work_area = Some((0, 0, 2880, 1800)); // 1440x900 @2x
        let scale = 2.0;
        let old_w = 264; // 132 @2x
        let old_h = 284; // 142 @2x
        let new_w = 368; // 184 @2x (size 144)
        let new_h = 388; // 194 @2x (size 144)

        // Right-bottom edge stays anchored to right and bottom edges
        let (rx, ry) = compute_pet_idle_resize_position(
            2880 - old_w - 4,
            1800 - old_h - 4,
            old_w,
            old_h,
            new_w,
            new_h,
            scale,
            work_area,
        );
        assert_eq!(rx + new_w, 2880 - 4);
        assert_eq!(ry + new_h, 1800 - 4);

        // Left-top edge stays anchored to left and top edges
        let (lx, ly) = compute_pet_idle_resize_position(
            8,
            10,
            old_w,
            old_h,
            new_w,
            new_h,
            scale,
            work_area,
        );
        assert_eq!(lx, 8);
        assert_eq!(ly, 10);

        // Center horizontally keeps horizontal center and bottom baseline
        let (cx, cy) = compute_pet_idle_resize_position(
            1308,
            1516,
            old_w,
            old_h,
            new_w,
            new_h,
            scale,
            work_area,
        );
        assert_eq!(cx + new_w / 2, 1308 + old_w / 2);
        assert_eq!(cy + new_h, 1516 + old_h);
    }

    #[test]
    fn pet_stays_pinned_while_card_adapts_at_screen_edges_and_retina_scale() {
        let work_area = Some((0, 0, 2880, 1800)); // 1440x900 @2x Retina
        let scale = 2.0;
        let pet_w = (132.0 * scale) as i32; // 264
        let pet_h = (142.0 * scale) as i32; // 284
        let bubble_w = (344.0 * scale) as i32; // 688
        let bubble_h = (268.0 * scale) as i32; // 536
        let expanded_w = (396.0 * scale) as i32; // 792
        let expanded_h = (488.0 * scale) as i32; // 976

        // 1. Pet flush on right edge -> card shifts left inside work area, pet moves 0px
        let right_pet_x = 2880 - pet_w;
        let right_pet_y = 1800 - pet_h;
        for (mode, nw, nh) in [
            ("bubble", bubble_w, bubble_h),
            ("expanded", expanded_w, expanded_h),
        ] {
            let geo = compute_pet_window_geometry(
                right_pet_x, right_pet_y, pet_w, pet_h, nw, nh, scale, mode, work_area,
            );
            assert_eq!(geo.win_x + nw, 2880);
            assert_eq!(geo.win_x + (geo.pet_offset_x * scale).round() as i32, right_pet_x);
            assert_eq!(geo.win_y + nh, right_pet_y + pet_h);
            assert_eq!(geo.align_x, "right");
            assert_eq!(geo.align_y, "bottom");
        }

        // 2. Pet 50pt from right edge (intermediate position) -> card clamps cleanly, pet moves 0px
        let near_right_x = 2880 - pet_w - 100;
        let near_right = compute_pet_window_geometry(
            near_right_x, right_pet_y, pet_w, pet_h, bubble_w, bubble_h, scale, "bubble", work_area,
        );
        assert_eq!(near_right.win_x + bubble_w, 2880);
        assert_eq!(near_right.win_x + (near_right.pet_offset_x * scale).round() as i32, near_right_x);

        // 3. Pet on left edge -> card shifts right inside work area, pet moves 0px
        let left_pet_x = 0;
        let left_geo = compute_pet_window_geometry(
            left_pet_x, right_pet_y, pet_w, pet_h, bubble_w, bubble_h, scale, "bubble", work_area,
        );
        assert_eq!(left_geo.win_x, 0);
        assert_eq!(left_geo.pet_offset_x, 0.0);
        assert_eq!(left_geo.align_x, "left");

        // 4. Pet in middle of screen -> card centers directly above pet, pet moves 0px
        let mid_x = 1308;
        let mid_geo = compute_pet_window_geometry(
            mid_x, right_pet_y, pet_w, pet_h, bubble_w, bubble_h, scale, "bubble", work_area,
        );
        assert_eq!(mid_geo.win_x + (mid_geo.pet_offset_x * scale).round() as i32, mid_x);
        assert_eq!(mid_geo.align_x, "center");

        // 5. Pet near top-right corner -> card flips below pet, pet moves 0px in both X & Y
        let top_geo = compute_pet_window_geometry(
            right_pet_x, 12, pet_w, pet_h, bubble_w, bubble_h, scale, "bubble", work_area,
        );
        assert_eq!(top_geo.align_y, "top");
        assert_eq!(top_geo.win_y, 12);
        assert_eq!(top_geo.win_x + (top_geo.pet_offset_x * scale).round() as i32, right_pet_x);

        // 6. Returning to idle restores exact pet position with 0 offset
        let idle_geo = compute_pet_window_geometry(
            right_pet_x, right_pet_y, pet_w, pet_h, pet_w, pet_h, scale, "idle", work_area,
        );
        assert_eq!(idle_geo.win_x, right_pet_x);
        assert_eq!(idle_geo.win_y, right_pet_y);
        assert_eq!(idle_geo.pet_offset_x, 0.0);
    }

    #[test]
    fn platform_capabilities_reports_windows_and_macos_native_parity() {
        let mac = super::platform_capabilities_for_os("macos", false, false);
        assert_eq!(mac.platform, "macos");
        assert!(mac.embedded_browser);
        assert!(mac.screenshot_overlay);
        assert!(mac.replace_selection);
        assert!(mac.native_notifications);
        assert!(mac.voice_dictation);

        let win = super::platform_capabilities_for_os("windows", true, false);
        assert_eq!(win.platform, "windows");
        assert!(win.embedded_browser);
        assert!(win.screenshot_overlay);
        assert!(win.replace_selection);
        assert!(win.native_notifications);
        assert!(!win.voice_dictation);
        assert!(win.is_dev);

        let linux = super::platform_capabilities_for_os("linux", false, false);
        assert_eq!(linux.platform, "linux");
        assert!(!linux.embedded_browser);
    }

    #[test]
    fn theme_settings_validation_and_native_theme_mapping() {
        let default_val = super::default_theme_settings_value();
        assert!(super::validate_theme_settings_value(&default_val).is_ok());
        assert_eq!(super::resolve_native_theme(&default_val), None);

        let light = serde_json::json!({
            "version": 1,
            "appearanceMode": "light",
            "activeThemeId": "paper",
            "customThemes": []
        });
        assert!(super::validate_theme_settings_value(&light).is_ok());
        assert_eq!(super::resolve_native_theme(&light), Some(tauri::Theme::Light));

        let dark = serde_json::json!({
            "version": 1,
            "appearanceMode": "dark",
            "activeThemeId": "nord",
            "customThemes": []
        });
        assert!(super::validate_theme_settings_value(&dark).is_ok());
        assert_eq!(super::resolve_native_theme(&dark), Some(tauri::Theme::Dark));

        let invalid_mode = serde_json::json!({ "appearanceMode": "sepia" });
        assert!(super::validate_theme_settings_value(&invalid_mode).is_err());

        let invalid_type = serde_json::json!("not-an-object");
        assert!(super::validate_theme_settings_value(&invalid_type).is_err());
    }
}
