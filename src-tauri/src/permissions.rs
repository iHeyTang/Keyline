use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SystemPermissionKind {
    Microphone,
    SpeechRecognition,
    ScreenRecording,
    Accessibility,
    InputMonitoring,
    Notifications,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SystemPermissionStatus {
    Granted,
    Denied,
    NotDetermined,
    Restricted,
    Unsupported,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemPermissionItem {
    pub kind: SystemPermissionKind,
    pub group: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub settings_path: &'static str,
    pub status: SystemPermissionStatus,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemPermissionsSnapshot {
    pub supported: bool,
    pub items: Vec<SystemPermissionItem>,
}

const ALL_KINDS: [SystemPermissionKind; 6] = [
    SystemPermissionKind::Microphone,
    SystemPermissionKind::SpeechRecognition,
    SystemPermissionKind::ScreenRecording,
    SystemPermissionKind::Accessibility,
    SystemPermissionKind::InputMonitoring,
    SystemPermissionKind::Notifications,
];

impl SystemPermissionKind {
    fn group(self) -> &'static str {
        match self {
            Self::Microphone | Self::SpeechRecognition | Self::ScreenRecording => "input_capture",
            Self::Accessibility | Self::InputMonitoring | Self::Notifications => "system_interaction",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::Microphone => "麦克风",
            Self::SpeechRecognition => "语音识别",
            Self::ScreenRecording => "屏幕录制",
            Self::Accessibility => "辅助功能",
            Self::InputMonitoring => "输入监控",
            Self::Notifications => "系统通知",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Self::Microphone => "语音输入指令、对话与任务描述",
            Self::SpeechRecognition => "将口述内容实时转写为文字",
            Self::ScreenRecording => "全局框选截屏（⇧⌥A）与屏幕取色",
            Self::Accessibility => "读取其他应用选区、原地替换改写文本",
            Self::InputMonitoring => "双击 Command 唤出闪派框、右键长按随境面板",
            Self::Notifications => "任务完成、待拍板确认与异常桌面提醒",
        }
    }

    fn settings_path(self) -> &'static str {
        match self {
            Self::Microphone => "系统设置 → 隐私与安全性 → 麦克风",
            Self::SpeechRecognition => "系统设置 → 隐私与安全性 → 语音识别",
            Self::ScreenRecording => "系统设置 → 隐私与安全性 → 屏幕录制",
            Self::Accessibility => "系统设置 → 隐私与安全性 → 辅助功能",
            Self::InputMonitoring => "系统设置 → 隐私与安全性 → 输入监控",
            Self::Notifications => "系统设置 → 通知 → Keyline",
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn macos_settings_url(self) -> &'static str {
        match self {
            Self::Microphone => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            Self::SpeechRecognition => "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
            Self::ScreenRecording => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            Self::Accessibility => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            Self::InputMonitoring => "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
            Self::Notifications => "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn decode_status(code: i32) -> SystemPermissionStatus {
    match code {
        0 => SystemPermissionStatus::NotDetermined,
        1 => SystemPermissionStatus::Granted,
        2 => SystemPermissionStatus::Denied,
        3 => SystemPermissionStatus::Restricted,
        _ => SystemPermissionStatus::Unsupported,
    }
}

#[cfg(target_os = "macos")]
mod native {
    use std::os::raw::c_int;

    use super::{decode_status, SystemPermissionKind, SystemPermissionStatus};

    extern "C" {
        fn keyline_perm_microphone_status() -> c_int;
        fn keyline_perm_speech_status() -> c_int;
        fn keyline_perm_accessibility_status() -> c_int;
        fn keyline_perm_input_monitoring_status() -> c_int;
        fn keyline_perm_screen_recording_status() -> c_int;
        fn keyline_perm_notifications_status() -> c_int;

        fn keyline_perm_request_microphone() -> c_int;
        fn keyline_perm_request_speech() -> c_int;
        fn keyline_perm_request_accessibility() -> c_int;
        fn keyline_perm_request_input_monitoring() -> c_int;
        fn keyline_perm_request_screen_recording() -> c_int;
        fn keyline_perm_request_notifications() -> c_int;
    }

    pub(super) fn query(kind: SystemPermissionKind) -> SystemPermissionStatus {
        let code = unsafe {
            match kind {
                SystemPermissionKind::Microphone => keyline_perm_microphone_status(),
                SystemPermissionKind::SpeechRecognition => keyline_perm_speech_status(),
                SystemPermissionKind::ScreenRecording => keyline_perm_screen_recording_status(),
                SystemPermissionKind::Accessibility => keyline_perm_accessibility_status(),
                SystemPermissionKind::InputMonitoring => keyline_perm_input_monitoring_status(),
                SystemPermissionKind::Notifications => keyline_perm_notifications_status(),
            }
        };
        decode_status(code)
    }

    pub(super) fn open_pane(kind: SystemPermissionKind) -> Result<(), String> {
        let url = kind.macos_settings_url();
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .map_err(|error| format!("无法打开系统设置：{error}"))?;
        if !status.success() {
            return Err("无法打开 macOS 系统设置对应权限页。".into());
        }
        Ok(())
    }

    pub(super) fn request_or_open(kind: SystemPermissionKind) -> Result<(), String> {
        let current = query(kind);
        if current == SystemPermissionStatus::Granted {
            return Ok(());
        }
        match kind {
            SystemPermissionKind::Microphone => {
                if current == SystemPermissionStatus::NotDetermined {
                    let _ = unsafe { keyline_perm_request_microphone() };
                    Ok(())
                } else {
                    open_pane(kind)
                }
            }
            SystemPermissionKind::SpeechRecognition => {
                if current == SystemPermissionStatus::NotDetermined {
                    let _ = unsafe { keyline_perm_request_speech() };
                    Ok(())
                } else {
                    open_pane(kind)
                }
            }
            SystemPermissionKind::Notifications => {
                if current == SystemPermissionStatus::NotDetermined {
                    let _ = unsafe { keyline_perm_request_notifications() };
                    Ok(())
                } else {
                    open_pane(kind)
                }
            }
            SystemPermissionKind::Accessibility => {
                let _ = unsafe { keyline_perm_request_accessibility() };
                open_pane(kind)
            }
            SystemPermissionKind::InputMonitoring => {
                let _ = unsafe { keyline_perm_request_input_monitoring() };
                open_pane(kind)
            }
            SystemPermissionKind::ScreenRecording => {
                let _ = unsafe { keyline_perm_request_screen_recording() };
                open_pane(kind)
            }
        }
    }
    pub(super) fn request_screen_recording_prompt_only() {
        let _ = unsafe { keyline_perm_request_screen_recording() };
    }
}

pub(crate) fn has_screen_recording_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        native::query(SystemPermissionKind::ScreenRecording) == SystemPermissionStatus::Granted
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

pub(crate) fn request_screen_recording_prompt_once() {
    #[cfg(target_os = "macos")]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        static PROMPTED: AtomicBool = AtomicBool::new(false);
        if PROMPTED
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            native::request_screen_recording_prompt_only();
        }
    }
}

fn collect_snapshot() -> SystemPermissionsSnapshot {
    #[cfg(target_os = "macos")]
    {
        let items = ALL_KINDS
            .iter()
            .map(|&kind| SystemPermissionItem {
                kind,
                group: kind.group(),
                title: kind.title(),
                description: kind.description(),
                settings_path: kind.settings_path(),
                status: native::query(kind),
            })
            .collect();
        SystemPermissionsSnapshot {
            supported: true,
            items,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let items = ALL_KINDS
            .iter()
            .map(|&kind| SystemPermissionItem {
                kind,
                group: kind.group(),
                title: kind.title(),
                description: kind.description(),
                settings_path: kind.settings_path(),
                status: SystemPermissionStatus::Granted,
            })
            .collect();
        SystemPermissionsSnapshot {
            supported: false,
            items,
        }
    }
}

#[tauri::command]
pub(crate) async fn system_permissions_status() -> Result<SystemPermissionsSnapshot, String> {
    tauri::async_runtime::spawn_blocking(collect_snapshot)
        .await
        .map_err(|_| "读取系统权限状态失败。".to_owned())
}

#[tauri::command]
pub(crate) async fn system_permission_request(
    kind: SystemPermissionKind,
) -> Result<SystemPermissionsSnapshot, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            native::request_or_open(kind)?;
            Ok(collect_snapshot())
        })
        .await
        .map_err(|_| "申请系统权限失败。".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Ok(collect_snapshot())
    }
}

#[tauri::command]
pub(crate) async fn system_permission_open_settings(
    kind: SystemPermissionKind,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || native::open_pane(kind))
            .await
            .map_err(|_| "打开系统设置失败。".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_permissions_map_to_valid_system_settings_urls() {
        for kind in ALL_KINDS {
            let url = kind.macos_settings_url();
            assert!(url.starts_with("x-apple.systempreferences:"));
            assert!(!kind.title().is_empty());
            assert!(!kind.description().is_empty());
            assert!(!kind.settings_path().is_empty());
        }
    }

    #[test]
    fn status_codes_decode_safely() {
        assert_eq!(decode_status(0), SystemPermissionStatus::NotDetermined);
        assert_eq!(decode_status(1), SystemPermissionStatus::Granted);
        assert_eq!(decode_status(2), SystemPermissionStatus::Denied);
        assert_eq!(decode_status(3), SystemPermissionStatus::Restricted);
        assert_eq!(decode_status(99), SystemPermissionStatus::Unsupported);
    }

    #[test]
    fn macos_microphone_entitlement_and_usage_descriptions_configured() {
        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let entitlements = std::fs::read_to_string(manifest_dir.join("entitlements/app.plist"))
            .expect("app.plist should exist for macOS Hardened Runtime signing");
        assert!(entitlements.contains("<key>com.apple.security.device.audio-input</key>"));
        assert!(entitlements.contains("<true/>"));

        let info_plist = std::fs::read_to_string(manifest_dir.join("Info.plist"))
            .expect("Info.plist should exist");
        assert!(info_plist.contains("<key>NSMicrophoneUsageDescription</key>"));
        assert!(info_plist.contains("<key>NSSpeechRecognitionUsageDescription</key>"));

        let macos_conf = std::fs::read_to_string(manifest_dir.join("tauri.macos.conf.json"))
            .expect("tauri.macos.conf.json should exist");
        assert!(macos_conf.contains("\"entitlements\": \"entitlements/app.plist\""));
    }
}
