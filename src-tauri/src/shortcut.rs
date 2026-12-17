use std::{fs, io, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

#[cfg(target_os = "macos")]
#[path = "shortcut/macos.rs"]
mod macos;

pub(crate) const TRAY_ID: &str = "launcher";
const FALLBACK: &str = "Ctrl+Shift+Space";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Binding {
    DoubleCommand,
    Chord { accelerator: String },
}

impl Binding {
    fn chord(accelerator: &str) -> Self {
        Self::Chord {
            accelerator: accelerator.into(),
        }
    }

    fn parse(self) -> Result<(Self, Option<Shortcut>), String> {
        match self {
            Self::DoubleCommand if cfg!(target_os = "macos") => Ok((self, None)),
            Self::DoubleCommand => Err(crate::i18n::tr(
                "双击 Command 仅在 macOS 上可用。",
                "Double-tap Command is only available on macOS.",
            )
            .into()),
            Self::Chord { accelerator } => {
                let shortcut = accelerator.parse::<Shortcut>().map_err(|_| {
                    crate::i18n::tr(
                        "系统不支持这个快捷键组合。",
                        "This hotkey combination is not supported by the system.",
                    )
                    .to_string()
                })?;
                if shortcut.mods.is_empty() && !is_function_key(shortcut.key) {
                    return Err(crate::i18n::tr(
                        "请使用修饰键加一个普通按键，或单独使用功能键。",
                        "Please use a modifier key with a regular key, or a function key by itself.",
                    )
                    .into());
                }
                let accelerator = accelerator_for(shortcut);
                Ok((Self::Chord { accelerator }, Some(shortcut)))
            }
        }
    }

    fn label(&self) -> String {
        match self {
            Self::DoubleCommand => crate::i18n::tr("双击 Command", "Double-tap Command").into(),
            Self::Chord { accelerator } => accelerator
                .split('+')
                .map(|key| match key {
                    "Super" if cfg!(target_os = "macos") => "Command",
                    "Super" => "Win",
                    "Alt" if cfg!(target_os = "macos") => "Option",
                    _ => key
                        .strip_prefix("Key")
                        .or_else(|| key.strip_prefix("Digit"))
                        .unwrap_or(key),
                })
                .collect::<Vec<_>>()
                .join(" + "),
        }
    }
}

fn accelerator_for(shortcut: Shortcut) -> String {
    [
        (Modifiers::CONTROL, "Ctrl"),
        (Modifiers::SHIFT, "Shift"),
        (Modifiers::ALT, "Alt"),
        (Modifiers::SUPER, "Super"),
    ]
    .into_iter()
    .filter(|(modifier, _)| shortcut.mods.contains(*modifier))
    .map(|(_, name)| name.to_string())
    .chain(std::iter::once(shortcut.key.to_string()))
    .collect::<Vec<_>>()
    .join("+")
}

impl Default for Binding {
    fn default() -> Self {
        if cfg!(target_os = "macos") {
            Self::DoubleCommand
        } else {
            Self::chord(FALLBACK)
        }
    }
}

fn is_function_key(key: Code) -> bool {
    key.to_string()
        .strip_prefix('F')
        .and_then(|number| number.parse::<u8>().ok())
        .is_some_and(|number| (1..=24).contains(&number))
}

#[derive(Serialize)]
struct Preset {
    label: String,
    binding: Binding,
}

fn presets() -> Vec<Preset> {
    let mut bindings = vec![Binding::default()];
    if cfg!(target_os = "macos") {
        bindings.extend([
            Binding::chord("Shift+Super+Space"),
            Binding::chord("Alt+Space"),
            Binding::chord(FALLBACK),
        ]);
    } else {
        bindings.extend([
            Binding::chord("Ctrl+Alt+Space"),
            Binding::chord("Ctrl+Shift+KeyK"),
            Binding::chord("Ctrl+Shift+KeyP"),
        ]);
    }
    bindings
        .into_iter()
        .map(|binding| Preset {
            label: binding.label(),
            binding,
        })
        .collect()
}

#[derive(Serialize)]
pub(crate) struct ShortcutSettings {
    binding: Binding,
    presets: Vec<Preset>,
    ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    fallback: Option<String>,
}

#[derive(Default)]
struct ActiveShortcut {
    binding: Binding,
    chord: Option<Shortcut>,
    double_command_ready: bool,
}

impl ActiveShortcut {
    fn ready(&self) -> bool {
        self.chord.is_some()
            || (self.binding == Binding::DoubleCommand && self.double_command_ready)
    }

    fn fallback(&self) -> Option<String> {
        if self.binding == Binding::DoubleCommand && !self.double_command_ready {
            self.chord.map(accelerator_for)
        } else {
            None
        }
    }

    fn settings(&self) -> ShortcutSettings {
        ShortcutSettings {
            binding: self.binding.clone(),
            presets: presets(),
            ready: self.ready(),
            fallback: self.fallback(),
        }
    }

    fn desired_chord(&self, binding: &Binding, chord: Option<Shortcut>) -> Option<Shortcut> {
        if *binding == Binding::DoubleCommand && !self.double_command_ready {
            Some(self.chord.unwrap_or_else(fallback_chord))
        } else {
            chord
        }
    }
}

#[derive(Default)]
pub(crate) struct LauncherShortcut(Mutex<ActiveShortcut>);

/* ============================================================================
   Global Screenshot Shortcut (system-wide interactive region capture)
   ============================================================================ */

#[cfg(target_os = "macos")]
const DEFAULT_SCREENSHOT_ACCEL: &str = "Shift+Alt+KeyA";
#[cfg(not(target_os = "macos"))]
const DEFAULT_SCREENSHOT_ACCEL: &str = "Ctrl+Shift+KeyA";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredScreenshotShortcut {
    enabled: bool,
    accelerator: String,
}

impl Default for StoredScreenshotShortcut {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_SCREENSHOT_ACCEL.into(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScreenshotPreset {
    label: String,
    accelerator: String,
}

fn screenshot_presets() -> Vec<ScreenshotPreset> {
    let accelerators: &[&str] = if cfg!(target_os = "macos") {
        &[
            "Shift+Alt+KeyA",
            "Shift+Alt+KeyS",
            "Ctrl+Shift+KeyA",
            "Shift+Super+KeyX",
        ]
    } else {
        &[
            "Ctrl+Shift+KeyA",
            "Ctrl+Alt+KeyA",
            "Shift+Alt+KeyS",
            "Ctrl+Shift+KeyX",
        ]
    };
    accelerators
        .iter()
        .map(|acc| ScreenshotPreset {
            label: Binding::chord(acc).label(),
            accelerator: (*acc).into(),
        })
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScreenshotShortcutSettings {
    enabled: bool,
    accelerator: String,
    presets: Vec<ScreenshotPreset>,
    ready: bool,
}

struct ActiveScreenshotShortcut {
    enabled: bool,
    accelerator: String,
    chord: Option<Shortcut>,
}

impl Default for ActiveScreenshotShortcut {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_SCREENSHOT_ACCEL.into(),
            chord: None,
        }
    }
}

impl ActiveScreenshotShortcut {
    fn settings(&self) -> ScreenshotShortcutSettings {
        ScreenshotShortcutSettings {
            enabled: self.enabled,
            accelerator: self.accelerator.clone(),
            presets: screenshot_presets(),
            ready: !self.enabled || self.chord.is_some(),
        }
    }
}

#[derive(Default)]
pub(crate) struct ScreenshotShortcut(Mutex<ActiveScreenshotShortcut>);

/* ============================================================================
   Global Clipboard History Shortcut
   ============================================================================ */

#[cfg(target_os = "macos")]
const DEFAULT_CLIPBOARD_ACCEL: &str = "Shift+Super+KeyV";
#[cfg(not(target_os = "macos"))]
const DEFAULT_CLIPBOARD_ACCEL: &str = "Ctrl+Shift+KeyV";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredClipboardShortcut {
    enabled: bool,
    accelerator: String,
}

impl Default for StoredClipboardShortcut {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_CLIPBOARD_ACCEL.into(),
        }
    }
}

fn clipboard_presets() -> Vec<ScreenshotPreset> {
    let accelerators: &[&str] = if cfg!(target_os = "macos") {
        &[
            "Shift+Super+KeyV",
            "Shift+Alt+KeyV",
            "Ctrl+Shift+KeyV",
            "Alt+KeyV",
        ]
    } else {
        &[
            "Ctrl+Shift+KeyV",
            "Ctrl+Alt+KeyV",
            "Shift+Alt+KeyV",
        ]
    };
    accelerators
        .iter()
        .map(|acc| ScreenshotPreset {
            label: Binding::chord(acc).label(),
            accelerator: (*acc).into(),
        })
        .collect()
}

struct ActiveClipboardShortcut {
    enabled: bool,
    accelerator: String,
    chord: Option<Shortcut>,
}

impl Default for ActiveClipboardShortcut {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_CLIPBOARD_ACCEL.into(),
            chord: None,
        }
    }
}

impl ActiveClipboardShortcut {
    fn settings(&self) -> ScreenshotShortcutSettings {
        ScreenshotShortcutSettings {
            enabled: self.enabled,
            accelerator: self.accelerator.clone(),
            presets: clipboard_presets(),
            ready: !self.enabled || self.chord.is_some(),
        }
    }
}

#[derive(Default)]
pub(crate) struct ClipboardShortcut(Mutex<ActiveClipboardShortcut>);

/* ============================================================================
   Global Push-to-Talk (Hold modifier key to dictate directly to Desktop Pet)
   ============================================================================ */

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredPttShortcut {
    enabled: bool,
    key: String,
    #[serde(default = "default_ptt_auto_send")]
    auto_send: bool,
}

fn default_ptt_auto_send() -> bool {
    true
}

impl Default for StoredPttShortcut {
    fn default() -> Self {
        Self {
            enabled: cfg!(target_os = "macos"),
            key: "right_option".into(),
            auto_send: true,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PttKeyPreset {
    id: String,
    label: String,
}

fn ptt_presets() -> Vec<PttKeyPreset> {
    vec![
        PttKeyPreset {
            id: "right_option".into(),
            label: crate::i18n::tr("右 Option (⌥)", "Right Option (⌥)").into(),
        },
        PttKeyPreset {
            id: "left_option".into(),
            label: crate::i18n::tr("左 Option (⌥)", "Left Option (⌥)").into(),
        },
        PttKeyPreset {
            id: "right_command".into(),
            label: crate::i18n::tr("右 Command (⌘)", "Right Command (⌘)").into(),
        },
        PttKeyPreset {
            id: "right_control".into(),
            label: crate::i18n::tr("右 Control (⌃)", "Right Control (⌃)").into(),
        },
        PttKeyPreset {
            id: "fn_key".into(),
            label: crate::i18n::tr("Fn 键", "Fn Key").into(),
        },
    ]
}

fn normalize_ptt_key(raw: &str) -> Result<String, String> {
    match raw.trim() {
        "right_option" | "left_option" | "right_command" | "right_control" | "fn_key" => {
            Ok(raw.trim().to_string())
        }
        _ => Err(crate::i18n::tr(
            "不支持的按住说话触发键。",
            "Unsupported push-to-talk trigger key.",
        )
        .into()),
    }
}

#[cfg(target_os = "macos")]
fn ptt_key_code(key: &str) -> u16 {
    match key {
        "left_option" => macos::LEFT_OPTION,
        "right_command" => 54,
        "right_control" => macos::RIGHT_CONTROL,
        "fn_key" => macos::FN_KEY,
        _ => macos::RIGHT_OPTION,
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PttShortcutSettings {
    pub enabled: bool,
    pub key: String,
    pub auto_send: bool,
    pub ready: bool,
    pub supported: bool,
    pub presets: Vec<PttKeyPreset>,
}

struct ActivePttShortcut {
    enabled: bool,
    key: String,
    auto_send: bool,
    tap_ready: bool,
}

impl Default for ActivePttShortcut {
    fn default() -> Self {
        let def = StoredPttShortcut::default();
        Self {
            enabled: def.enabled,
            key: def.key,
            auto_send: def.auto_send,
            tap_ready: false,
        }
    }
}

impl ActivePttShortcut {
    fn settings(&self) -> PttShortcutSettings {
        PttShortcutSettings {
            enabled: self.enabled,
            key: self.key.clone(),
            auto_send: self.auto_send,
            ready: !self.enabled || (cfg!(target_os = "macos") && self.tap_ready),
            supported: cfg!(target_os = "macos"),
            presets: ptt_presets(),
        }
    }
}

#[derive(Default)]
pub(crate) struct PttShortcut(Mutex<ActivePttShortcut>);

fn ptt_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("ptt-shortcut.json"))
        .map_err(|error| error.to_string())
}

fn load_ptt_binding(app: &AppHandle) -> Result<StoredPttShortcut, String> {
    match fs::read(ptt_config_path(app)?) {
        Ok(stored) => serde_json::from_slice(&stored).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(StoredPttShortcut::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn store_ptt_binding(app: &AppHandle, stored: &StoredPttShortcut) -> Result<(), String> {
    let path = ptt_config_path(app)?;
    let directory = path.parent().ok_or(crate::i18n::tr(
        "无法定位快捷键设置目录。",
        "Could not locate the hotkey settings directory.",
    ))?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), stored).map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn ptt_shortcut_settings(state: State<'_, PttShortcut>) -> PttShortcutSettings {
    state.0.lock().unwrap().settings()
}

#[tauri::command]
pub(crate) fn set_ptt_shortcut(
    app: AppHandle,
    enabled: bool,
    key: String,
    auto_send: Option<bool>,
) -> Result<PttShortcutSettings, String> {
    let clean_key = normalize_ptt_key(&key)?;
    let state = app.state::<PttShortcut>();
    let mut active = state.0.lock().unwrap();
    let next_auto_send = auto_send.unwrap_or(active.auto_send);
    let stored = StoredPttShortcut {
        enabled,
        key: clean_key.clone(),
        auto_send: next_auto_send,
    };
    store_ptt_binding(&app, &stored).map_err(|_| {
        crate::i18n::tr("无法保存按住说话设置。", "Could not save push-to-talk settings.")
            .to_string()
    })?;
    active.enabled = enabled;
    active.key = clean_key;
    active.auto_send = next_auto_send;
    #[cfg(target_os = "macos")]
    macos::set_ptt_config(active.enabled, ptt_key_code(&active.key));
    let settings = active.settings();
    drop(active);
    let _ = app.emit("ptt-shortcut-changed", &settings);
    Ok(settings)
}

fn setup_ptt(app: &AppHandle) {
    let stored = load_ptt_binding(app).unwrap_or_default();
    let clean_key = normalize_ptt_key(&stored.key).unwrap_or_else(|_| "right_option".into());
    let state = app.state::<PttShortcut>();
    let mut active = state.0.lock().unwrap();
    active.enabled = stored.enabled && cfg!(target_os = "macos");
    active.key = clean_key;
    active.auto_send = stored.auto_send;
    #[cfg(target_os = "macos")]
    macos::set_ptt_config(active.enabled, ptt_key_code(&active.key));
    let settings = active.settings();
    drop(active);
    let _ = app.emit("ptt-shortcut-changed", &settings);
}

fn screenshot_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("screenshot-shortcut.json"))
        .map_err(|error| error.to_string())
}

fn load_screenshot_binding(app: &AppHandle) -> Result<StoredScreenshotShortcut, String> {
    match fs::read(screenshot_config_path(app)?) {
        Ok(stored) => serde_json::from_slice(&stored).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            Ok(StoredScreenshotShortcut::default())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn store_screenshot_binding(
    app: &AppHandle,
    stored: &StoredScreenshotShortcut,
) -> Result<(), String> {
    let path = screenshot_config_path(app)?;
    let directory = path.parent().ok_or(crate::i18n::tr(
        "无法定位快捷键设置目录。",
        "Could not locate the hotkey settings directory.",
    ))?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), stored).map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn matches_screenshot(app: &AppHandle, chord: &Shortcut) -> bool {
    app.state::<ScreenshotShortcut>()
        .0
        .try_lock()
        .is_ok_and(|active| active.enabled && active.chord.as_ref() == Some(chord))
}

#[tauri::command]
pub(crate) fn screenshot_shortcut_settings(
    state: State<'_, ScreenshotShortcut>,
) -> ScreenshotShortcutSettings {
    state.0.lock().unwrap().settings()
}

#[tauri::command]
pub(crate) async fn set_screenshot_shortcut(
    app: AppHandle,
    enabled: bool,
    accelerator: Option<String>,
) -> Result<ScreenshotShortcutSettings, String> {
    let raw_accel = accelerator
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            app.state::<ScreenshotShortcut>()
                .0
                .lock()
                .unwrap()
                .accelerator
                .clone()
        });
    let (normalized_binding, parsed_chord) = Binding::chord(&raw_accel).parse()?;
    let normalized_accel = match normalized_binding {
        Binding::Chord { accelerator } => accelerator,
        Binding::DoubleCommand => DEFAULT_SCREENSHOT_ACCEL.into(),
    };
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.try_send(commit_screenshot_binding(
            &handle,
            enabled,
            normalized_accel,
            parsed_chord,
        ));
    })
    .map_err(|error| error.to_string())?;
    receive.recv().await.ok_or(crate::i18n::tr(
        "无法更新截图快捷键设置。",
        "Could not update screenshot hotkey settings.",
    ))?
}

fn commit_screenshot_binding(
    app: &AppHandle,
    enabled: bool,
    accelerator: String,
    parsed_chord: Option<Shortcut>,
) -> Result<ScreenshotShortcutSettings, String> {
    let yielding = crate::coexistence::is_yielding();
    let desired = if enabled && !yielding {
        parsed_chord
    } else {
        None
    };
    if let Some(target) = desired {
        if matches(app, &target) {
            return Err(crate::i18n::tr(
                "该快捷键已分配给闪派指令框，请更换其他组合键。",
                "This hotkey is already assigned to Quick Dispatch. Please choose a different combination.",
            )
            .into());
        }
        if matches_clipboard(app, &target) {
            return Err(crate::i18n::tr(
                "该快捷键已分配给剪贴板历史，请更换其他组合键。",
                "This hotkey is already assigned to Clipboard History. Please choose a different combination.",
            )
            .into());
        }
    }
    let state = app.state::<ScreenshotShortcut>();
    let mut active = state.0.lock().unwrap();
    let previous = active.chord;
    let new_registration = desired.filter(|shortcut| Some(*shortcut) != previous);
    if let Some(shortcut) = new_registration {
        app.global_shortcut().register(shortcut).map_err(|error| {
            eprintln!("Could not register screenshot shortcut: {error}");
            crate::i18n::tr(
                "无法注册这个截图快捷键，请检查是否被系统或其他应用占用。",
                "Could not register this screenshot hotkey. Please check whether it is already in use by the system or another app.",
            )
            .to_string()
        })?;
    }
    let stored = StoredScreenshotShortcut {
        enabled,
        accelerator: accelerator.clone(),
    };
    if let Err(error) = store_screenshot_binding(app, &stored) {
        remove_chord(app, new_registration);
        eprintln!("Could not save screenshot shortcut: {error}");
        return Err(crate::i18n::tr(
            "无法保存截图快捷键设置。",
            "Could not save screenshot hotkey settings.",
        )
        .into());
    }
    active.enabled = enabled;
    active.accelerator = accelerator;
    active.chord = desired;
    let settings = active.settings();
    drop(active);
    if previous != desired {
        remove_chord(app, previous);
    }
    let _ = app.emit("screenshot-shortcut-changed", &settings);
    Ok(settings)
}

fn setup_screenshot(app: &AppHandle) {
    let stored = load_screenshot_binding(app).unwrap_or_else(|error| {
        eprintln!("Could not read screenshot shortcut: {error}");
        StoredScreenshotShortcut::default()
    });
    let (normalized_binding, parsed_chord) = Binding::chord(&stored.accelerator)
        .parse()
        .unwrap_or_else(|_| {
            Binding::chord(DEFAULT_SCREENSHOT_ACCEL)
                .parse()
                .expect("default screenshot shortcut is valid")
        });
    let accelerator = match normalized_binding {
        Binding::Chord { accelerator } => accelerator,
        Binding::DoubleCommand => DEFAULT_SCREENSHOT_ACCEL.into(),
    };
    let desired = if stored.enabled && !crate::coexistence::is_yielding() {
        parsed_chord
    } else {
        None
    };
    let registered = desired.filter(|shortcut| {
        if matches(app, shortcut) {
            return false;
        }
        match app.global_shortcut().register(*shortcut) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("Could not register screenshot shortcut: {error}");
                false
            }
        }
    });
    let state = app.state::<ScreenshotShortcut>();
    let mut active = state.0.lock().unwrap();
    active.enabled = stored.enabled;
    active.accelerator = accelerator;
    active.chord = registered;
    let settings = active.settings();
    drop(active);
    let _ = app.emit("screenshot-shortcut-changed", &settings);
}

fn clipboard_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("clipboard-shortcut.json"))
        .map_err(|error| error.to_string())
}

fn load_clipboard_binding(app: &AppHandle) -> Result<StoredClipboardShortcut, String> {
    match fs::read(clipboard_config_path(app)?) {
        Ok(stored) => serde_json::from_slice(&stored).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            Ok(StoredClipboardShortcut::default())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn store_clipboard_binding(
    app: &AppHandle,
    stored: &StoredClipboardShortcut,
) -> Result<(), String> {
    let path = clipboard_config_path(app)?;
    let directory = path.parent().ok_or(crate::i18n::tr(
        "无法定位快捷键设置目录。",
        "Could not locate the hotkey settings directory.",
    ))?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), stored).map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn matches_clipboard(app: &AppHandle, chord: &Shortcut) -> bool {
    app.state::<ClipboardShortcut>()
        .0
        .try_lock()
        .is_ok_and(|active| active.enabled && active.chord.as_ref() == Some(chord))
}

#[tauri::command]
pub(crate) fn clipboard_shortcut_settings(
    state: State<'_, ClipboardShortcut>,
) -> ScreenshotShortcutSettings {
    state.0.lock().unwrap().settings()
}

#[tauri::command]
pub(crate) async fn set_clipboard_shortcut(
    app: AppHandle,
    enabled: bool,
    accelerator: Option<String>,
) -> Result<ScreenshotShortcutSettings, String> {
    let raw_accel = accelerator
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            app.state::<ClipboardShortcut>()
                .0
                .lock()
                .unwrap()
                .accelerator
                .clone()
        });
    let (normalized_binding, parsed_chord) = Binding::chord(&raw_accel).parse()?;
    let normalized_accel = match normalized_binding {
        Binding::Chord { accelerator } => accelerator,
        Binding::DoubleCommand => DEFAULT_CLIPBOARD_ACCEL.into(),
    };
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.try_send(commit_clipboard_binding(
            &handle,
            enabled,
            normalized_accel,
            parsed_chord,
        ));
    })
    .map_err(|error| error.to_string())?;
    receive.recv().await.ok_or(crate::i18n::tr(
        "无法更新剪贴板快捷键设置。",
        "Could not update clipboard hotkey settings.",
    ))?
}

fn commit_clipboard_binding(
    app: &AppHandle,
    enabled: bool,
    accelerator: String,
    parsed_chord: Option<Shortcut>,
) -> Result<ScreenshotShortcutSettings, String> {
    let yielding = crate::coexistence::is_yielding();
    let desired = if enabled && !yielding {
        parsed_chord
    } else {
        None
    };
    if let Some(target) = desired {
        if matches(app, &target) {
            return Err(crate::i18n::tr(
                "该快捷键已分配给闪派指令框，请更换其他组合键。",
                "This hotkey is already assigned to Quick Dispatch. Please choose a different combination.",
            )
            .into());
        }
        if matches_screenshot(app, &target) {
            return Err(crate::i18n::tr(
                "该快捷键已分配给全局框选截屏，请更换其他组合键。",
                "This hotkey is already assigned to Capture Screen Region. Please choose a different combination.",
            )
            .into());
        }
    }
    let state = app.state::<ClipboardShortcut>();
    let mut active = state.0.lock().unwrap();
    let previous = active.chord;
    let new_registration = desired.filter(|shortcut| Some(*shortcut) != previous);
    if let Some(shortcut) = new_registration {
        app.global_shortcut().register(shortcut).map_err(|error| {
            eprintln!("Could not register clipboard shortcut: {error}");
            crate::i18n::tr(
                "无法注册这个剪贴板快捷键，请检查是否被系统或其他应用占用。",
                "Could not register this clipboard hotkey. Please check whether it is already in use by the system or another app.",
            )
            .to_string()
        })?;
    }
    let stored = StoredClipboardShortcut {
        enabled,
        accelerator: accelerator.clone(),
    };
    if let Err(error) = store_clipboard_binding(app, &stored) {
        remove_chord(app, new_registration);
        eprintln!("Could not save clipboard shortcut: {error}");
        return Err(crate::i18n::tr(
            "无法保存剪贴板快捷键设置。",
            "Could not save clipboard hotkey settings.",
        )
        .into());
    }
    active.enabled = enabled;
    active.accelerator = accelerator;
    active.chord = desired;
    let settings = active.settings();
    drop(active);
    if previous != desired {
        remove_chord(app, previous);
    }
    let _ = app.emit("clipboard-shortcut-changed", &settings);
    Ok(settings)
}

fn setup_clipboard(app: &AppHandle) {
    let stored = load_clipboard_binding(app).unwrap_or_else(|error| {
        eprintln!("Could not read clipboard shortcut: {error}");
        StoredClipboardShortcut::default()
    });
    let (normalized_binding, parsed_chord) = Binding::chord(&stored.accelerator)
        .parse()
        .unwrap_or_else(|_| {
            Binding::chord(DEFAULT_CLIPBOARD_ACCEL)
                .parse()
                .expect("default clipboard shortcut is valid")
        });
    let accelerator = match normalized_binding {
        Binding::Chord { accelerator } => accelerator,
        Binding::DoubleCommand => DEFAULT_CLIPBOARD_ACCEL.into(),
    };
    let desired = if stored.enabled && !crate::coexistence::is_yielding() {
        parsed_chord
    } else {
        None
    };
    let registered = desired.filter(|shortcut| {
        if matches(app, shortcut) || matches_screenshot(app, shortcut) {
            return false;
        }
        match app.global_shortcut().register(*shortcut) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("Could not register clipboard shortcut: {error}");
                false
            }
        }
    });
    let state = app.state::<ClipboardShortcut>();
    let mut active = state.0.lock().unwrap();
    active.enabled = stored.enabled;
    active.accelerator = accelerator;
    active.chord = registered;
    let settings = active.settings();
    drop(active);
    let _ = app.emit("clipboard-shortcut-changed", &settings);
}

fn fallback_chord() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("launcher-shortcut.json"))
        .map_err(|error| error.to_string())
}

fn load_binding(app: &AppHandle) -> Result<Binding, String> {
    match fs::read(config_path(app)?) {
        Ok(stored) => serde_json::from_slice(&stored).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Binding::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn store_binding(app: &AppHandle, binding: &Binding) -> Result<(), String> {
    let path = config_path(app)?;
    let directory = path.parent().ok_or(crate::i18n::tr(
        "无法定位快捷键设置目录。",
        "Could not locate the hotkey settings directory.",
    ))?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), binding).map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn matches(app: &AppHandle, chord: &Shortcut) -> bool {
    app.state::<LauncherShortcut>()
        .0
        .try_lock()
        .is_ok_and(|active| {
            active.chord.as_ref() == Some(chord)
                && (active.binding != Binding::DoubleCommand || !active.double_command_ready)
        })
}

#[tauri::command]
pub(crate) fn shortcut_ready(state: State<'_, LauncherShortcut>) -> bool {
    state.0.lock().unwrap().ready()
}

#[tauri::command]
pub(crate) fn launcher_shortcut_settings(state: State<'_, LauncherShortcut>) -> ShortcutSettings {
    state.0.lock().unwrap().settings()
}

#[tauri::command]
pub(crate) async fn set_launcher_shortcut(
    app: AppHandle,
    binding: Binding,
) -> Result<ShortcutSettings, String> {
    let (binding, chord) = binding.parse()?;
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.try_send(commit_binding(&handle, binding, chord));
    })
    .map_err(|error| error.to_string())?;
    receive.recv().await.ok_or(crate::i18n::tr(
        "无法更新快捷键设置。",
        "Could not update hotkey settings.",
    ))?
}

fn commit_binding(
    app: &AppHandle,
    binding: Binding,
    chord: Option<Shortcut>,
) -> Result<ShortcutSettings, String> {
    let yielding = crate::coexistence::is_yielding();
    let state = app.state::<LauncherShortcut>();
    let mut active = state.0.lock().unwrap();
    let previous = active.chord;
    let desired = if yielding {
        None
    } else {
        active.desired_chord(&binding, chord)
    };
    if let Some(target) = desired {
        if matches_screenshot(app, &target) {
            return Err(crate::i18n::tr(
                "该快捷键已分配给全局框选截屏，请更换其他组合键。",
                "This hotkey is already assigned to Capture Screen Region. Please choose a different combination.",
            )
            .into());
        }
        if matches_clipboard(app, &target) {
            return Err(crate::i18n::tr(
                "该快捷键已分配给剪贴板历史，请更换其他组合键。",
                "This hotkey is already assigned to Clipboard History. Please choose a different combination.",
            )
            .into());
        }
    }
    let new_registration = desired.filter(|shortcut| Some(*shortcut) != previous);
    if let Some(shortcut) = new_registration {
        app.global_shortcut().register(shortcut).map_err(|error| {
            eprintln!("Could not register launcher shortcut: {error}");
            crate::i18n::tr(
                "无法注册这个快捷键，请检查是否被系统或其他应用占用。",
                "Could not register this hotkey. Please check whether it is already in use by the system or another app.",
            )
            .to_string()
        })?;
    }
    if let Err(error) = store_binding(app, &binding) {
        remove_chord(app, new_registration);
        eprintln!("Could not save launcher shortcut: {error}");
        return Err(crate::i18n::tr("无法保存快捷键设置。", "Could not save hotkey settings.").into());
    }

    active.binding = binding;
    active.chord = desired;
    #[cfg(target_os = "macos")]
    macos::set_selected(active.binding == Binding::DoubleCommand);
    let settings = active.settings();
    drop(active);
    if previous != desired {
        remove_chord(app, previous);
    }
    publish(app, &settings);
    Ok(settings)
}

fn remove_chord(app: &AppHandle, chord: Option<Shortcut>) {
    if let Some(chord) = chord {
        if let Err(error) = app.global_shortcut().unregister(chord) {
            eprintln!("Could not unregister launcher shortcut: {error}");
        }
    }
}

fn publish(app: &AppHandle, settings: &ShortcutSettings) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let name = crate::coexistence::app_display_name(app);
        let tooltip = if crate::coexistence::is_dev_app(app) && crate::coexistence::is_yielding() {
            if crate::i18n::is_en() {
                format!("{name} · Yielding to Release (Release Running)")
            } else {
                format!("{name} · 共存避让中（正式版运行中）")
            }
        } else if let Some(accelerator) = settings.fallback.as_deref() {
            format!("{name} · {}", Binding::chord(accelerator).label())
        } else if settings.ready {
            format!("{name} · {}", settings.binding.label())
        } else {
            name.into()
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    let _ = app.emit("launcher-shortcut-changed", settings);
}

pub(crate) fn setup(app: &AppHandle) {
    let (binding, chord) = load_binding(app)
        .and_then(Binding::parse)
        .unwrap_or_else(|error| {
            eprintln!("Could not read launcher shortcut: {error}");
            Binding::default()
                .parse()
                .expect("default shortcut is valid")
        });

    let yielding = crate::coexistence::is_yielding();
    let state = app.state::<LauncherShortcut>();
    let mut active = state.0.lock().unwrap();
    active.chord = if yielding {
        None
    } else {
        active.desired_chord(&binding, chord).filter(|shortcut| {
            match app.global_shortcut().register(*shortcut) {
                Ok(()) => true,
                Err(error) => {
                    eprintln!("Could not register launcher shortcut: {error}");
                    false
                }
            }
        })
    };
    active.binding = binding;
    #[cfg(target_os = "macos")]
    macos::set_selected(active.binding == Binding::DoubleCommand);
    let settings = active.settings();
    drop(active);
    publish(app, &settings);

    #[cfg(target_os = "macos")]
    if let Err(error) = macos::start(app.clone()) {
        eprintln!("Could not start Command double-tap monitor: {error}");
    }

    setup_screenshot(app);
    setup_clipboard(app);
    setup_ptt(app);
}

pub(crate) fn sync_coexistence_yield(app: &AppHandle, yielding: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        // 1. Launcher shortcut
        let launcher_settings = {
            let state = handle.state::<LauncherShortcut>();
            let mut active = state.0.lock().unwrap();
            if yielding {
                let previous = active.chord.take();
                remove_chord(&handle, previous);
            } else {
                let parsed_chord = active.binding.clone().parse().ok().and_then(|(_, c)| c);
                let desired = active.desired_chord(&active.binding, parsed_chord);
                if desired != active.chord {
                    let previous = active.chord.take();
                    remove_chord(&handle, previous);
                    active.chord = desired.filter(|shortcut| {
                        match handle.global_shortcut().register(*shortcut) {
                            Ok(()) => true,
                            Err(error) => {
                                eprintln!("Could not restore launcher shortcut after yield: {error}");
                                false
                            }
                        }
                    });
                }
            }
            active.settings()
        };
        publish(&handle, &launcher_settings);

        // 2. Screenshot shortcut
        let screenshot_settings = {
            let state = handle.state::<ScreenshotShortcut>();
            let mut active = state.0.lock().unwrap();
            if yielding {
                let previous = active.chord.take();
                remove_chord(&handle, previous);
            } else if active.enabled && active.chord.is_none() {
                let parsed = Binding::chord(&active.accelerator)
                    .parse()
                    .ok()
                    .and_then(|(_, c)| c);
                active.chord = parsed.filter(|shortcut| {
                    if matches(&handle, shortcut) {
                        return false;
                    }
                    match handle.global_shortcut().register(*shortcut) {
                        Ok(()) => true,
                        Err(error) => {
                            eprintln!("Could not restore screenshot shortcut after yield: {error}");
                            false
                        }
                    }
                });
            }
            active.settings()
        };
        let _ = handle.emit("screenshot-shortcut-changed", &screenshot_settings);

        // 3. Clipboard shortcut
        let clipboard_settings = {
            let state = handle.state::<ClipboardShortcut>();
            let mut active = state.0.lock().unwrap();
            if yielding {
                let previous = active.chord.take();
                remove_chord(&handle, previous);
            } else if active.enabled && active.chord.is_none() {
                let parsed = Binding::chord(&active.accelerator)
                    .parse()
                    .ok()
                    .and_then(|(_, c)| c);
                active.chord = parsed.filter(|shortcut| {
                    if matches(&handle, shortcut) || matches_screenshot(&handle, shortcut) {
                        return false;
                    }
                    match handle.global_shortcut().register(*shortcut) {
                        Ok(()) => true,
                        Err(error) => {
                            eprintln!("Could not restore clipboard shortcut after yield: {error}");
                            false
                        }
                    }
                });
            }
            active.settings()
        };
        let _ = handle.emit("clipboard-shortcut-changed", &clipboard_settings);
    });
}

#[cfg(target_os = "macos")]
fn double_command_availability(app: &AppHandle, ready: bool) {
    let state = app.state::<LauncherShortcut>();
    let mut active = state.0.lock().unwrap();
    active.double_command_ready = ready;
    if active.binding != Binding::DoubleCommand {
        return;
    }
    if ready {
        remove_chord(app, active.chord.take());
    } else if active.chord.is_none() && !crate::coexistence::is_yielding() {
        let chord = fallback_chord();
        match app.global_shortcut().register(chord) {
            Ok(()) => active.chord = Some(chord),
            Err(error) => eprintln!("Could not register fallback launcher shortcut: {error}"),
        }
    }
    let settings = active.settings();
    drop(active);
    publish(app, &settings);
}

#[cfg(target_os = "macos")]
fn double_command_detected(app: &AppHandle) {
    if crate::coexistence::is_yielding() {
        return;
    }
    let state = app.state::<LauncherShortcut>();
    let active = state.0.lock().unwrap();
    if active.binding == Binding::DoubleCommand && active.double_command_ready {
        drop(active);
        crate::launcher::request_show(app);
    }
}

#[cfg(target_os = "macos")]
fn ptt_availability(app: &AppHandle, ready: bool) {
    let state = app.state::<PttShortcut>();
    let mut active = state.0.lock().unwrap();
    if active.tap_ready == ready {
        return;
    }
    active.tap_ready = ready;
    let settings = active.settings();
    drop(active);
    let _ = app.emit("ptt-shortcut-changed", &settings);
}

#[cfg(target_os = "macos")]
fn ptt_started(app: &AppHandle) {
    if crate::coexistence::is_yielding() {
        return;
    }
    let state = app.state::<PttShortcut>();
    let active = state.0.lock().unwrap();
    if !active.enabled || !active.tap_ready {
        return;
    }
    let auto_send = active.auto_send;
    drop(active);
    crate::launcher::request_ptt_event(app, "start", auto_send);
}

#[cfg(target_os = "macos")]
fn ptt_stopped(app: &AppHandle) {
    let state = app.state::<PttShortcut>();
    let active = state.0.lock().unwrap();
    let auto_send = active.auto_send;
    drop(active);
    crate::launcher::request_ptt_event(app, "stop", auto_send);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_chords_are_normalized_and_do_not_consume_ordinary_keys_unmodified() {
        let (binding, _) = Binding::chord("cmd+ctrl+k").parse().unwrap();
        assert_eq!(binding, Binding::chord("Ctrl+Super+KeyK"));
        assert!(Binding::chord("KeyK").parse().is_err());
        assert!(Binding::chord("Ctrl").parse().is_err());
        assert!(Binding::chord("F10").parse().is_ok());
        assert!(Binding::chord("Ctrl+F10").parse().is_ok());
    }

    #[test]
    fn presets_match_their_normalized_bindings() {
        for preset in presets() {
            assert_eq!(preset.binding.clone().parse().unwrap().0, preset.binding);
        }
    }

    #[test]
    fn existing_chord_stays_usable_while_waiting_for_command_monitor() {
        let binding = Binding::chord("Ctrl+Alt+KeyK");
        let chord = binding.clone().parse().unwrap().1;
        let mut active = ActiveShortcut {
            binding,
            chord,
            double_command_ready: false,
        };
        assert_eq!(active.desired_chord(&Binding::DoubleCommand, None), chord);
        active.binding = Binding::DoubleCommand;
        assert_eq!(active.fallback().as_deref(), Some("Ctrl+Alt+KeyK"));
        assert!(active.ready());
        active.double_command_ready = true;
        active.chord = None;
        assert!(active.fallback().is_none());
        assert!(active.ready());
    }

    #[test]
    fn screenshot_presets_parse_and_normalize_cleanly() {
        for preset in screenshot_presets() {
            let (binding, chord) = Binding::chord(&preset.accelerator).parse().unwrap();
            assert!(chord.is_some());
            assert_eq!(binding, Binding::chord(&preset.accelerator));
        }
    }

    #[test]
    fn ptt_keys_validate_and_presets_are_supported() {
        for preset in ptt_presets() {
            assert_eq!(normalize_ptt_key(&preset.id).unwrap(), preset.id);
        }
        assert!(normalize_ptt_key("invalid_key").is_err());
    }
}
