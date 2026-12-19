use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    pub requires_approval: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[cfg(target_os = "macos")]
mod native {
    use super::AutostartStatus;

    extern "C" {
        fn keyline_autostart_status() -> std::os::raw::c_int;
        fn keyline_autostart_set_enabled(enabled: std::os::raw::c_int) -> std::os::raw::c_int;
    }

    fn map_code(code: i32) -> AutostartStatus {
        match code {
            1 => AutostartStatus {
                supported: true,
                enabled: true,
                requires_approval: false,
                reason: None,
            },
            2 => AutostartStatus {
                supported: true,
                enabled: true,
                requires_approval: true,
                reason: Some(
                    crate::i18n::tr(
                        "请在「系统设置 → 通用 → 登录项与扩展」中允许 Keyline 开机启动。",
                        "Please allow Keyline to open at login in System Settings → General → Login Items & Extensions.",
                    )
                    .into(),
                ),
            },
            0 => AutostartStatus {
                supported: true,
                enabled: false,
                requires_approval: false,
                reason: None,
            },
            _ => AutostartStatus {
                supported: false,
                enabled: false,
                requires_approval: false,
                reason: Some(
                    crate::i18n::tr(
                        "仅在打包后的 .app 应用中支持开机自启动。",
                        "Launch at login is only supported in the packaged .app bundle.",
                    )
                    .into(),
                ),
            },
        }
    }

    pub(super) fn status() -> AutostartStatus {
        map_code(unsafe { keyline_autostart_status() })
    }

    pub(super) fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
        let code = unsafe { keyline_autostart_set_enabled(i32::from(enabled)) };
        if code == -1 {
            return Err(crate::i18n::tr(
                "当前为开发进程模式，请在安装后的应用包中切换开机自启动。",
                "Running in development mode. Please toggle launch at login from the installed app bundle.",
            )
            .into());
        }
        if code < 0 {
            return Err(if enabled {
                crate::i18n::tr(
                    "无法注册开机自启动，请检查系统登录项权限。",
                    "Could not enable launch at login. Please check your system Login Items permissions.",
                )
                .into()
            } else {
                crate::i18n::tr(
                    "无法取消开机自启动，请稍后重试。",
                    "Could not disable launch at login. Please try again later.",
                )
                .into()
            });
        }
        Ok(map_code(code))
    }
}

#[cfg(target_os = "windows")]
mod native {
    use std::process::Command;

    use super::AutostartStatus;

    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    fn reg() -> Command {
        use std::os::windows::process::CommandExt;
        let mut command = Command::new("reg.exe");
        command.creation_flags(0x08000000);
        command
    }

    pub(super) fn status(value_name: &str) -> AutostartStatus {
        let enabled = reg()
            .args(["query", RUN_KEY, "/v", value_name])
            .output()
            .is_ok_and(|o| o.status.success());
        AutostartStatus {
            supported: true,
            enabled,
            requires_approval: false,
            reason: None,
        }
    }

    pub(super) fn set_enabled(value_name: &str, enabled: bool) -> Result<AutostartStatus, String> {
        if enabled {
            let exe = std::env::current_exe().map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Could not locate application path: {e}")
                } else {
                    format!("无法定位应用路径：{e}")
                }
            })?;
            let quoted = format!("\"{}\" --background", exe.display());
            let out = reg()
                .args(["add", RUN_KEY, "/v", value_name, "/t", "REG_SZ", "/d", &quoted, "/f"])
                .output()
                .map_err(|e| {
                    if crate::i18n::is_en() {
                        format!("Could not write startup entry: {e}")
                    } else {
                        format!("无法写入启动项：{e}")
                    }
                })?;
            if !out.status.success() {
                return Err(crate::i18n::tr(
                    "写入 Windows 开机启动项失败。",
                    "Failed to write Windows startup registry entry.",
                )
                .into());
            }
        } else {
            let _ = reg()
                .args(["delete", RUN_KEY, "/v", value_name, "/f"])
                .output();
        }
        let updated = status(value_name);
        if updated.enabled != enabled {
            return Err(crate::i18n::tr("启动项状态未更新。", "The startup setting did not change.").into());
        }
        Ok(updated)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod native {
    use super::AutostartStatus;

    pub(super) fn status() -> AutostartStatus {
        AutostartStatus {
            supported: false,
            enabled: false,
            requires_approval: false,
            reason: Some(
                crate::i18n::tr(
                    "当前操作系统暂不支持应用内开机自启动设置。",
                    "In-app launch-at-login settings are not supported on this operating system.",
                )
                .into(),
            ),
        }
    }

    pub(super) fn set_enabled(_enabled: bool) -> Result<AutostartStatus, String> {
        Err(crate::i18n::tr(
            "当前操作系统暂不支持应用内开机自启动设置。",
            "In-app launch-at-login settings are not supported on this operating system.",
        )
        .into())
    }
}

#[tauri::command]
pub(crate) fn autostart_status(_app: tauri::AppHandle) -> AutostartStatus {
    #[cfg(windows)]
    return native::status(crate::coexistence::app_display_name(&_app));
    #[cfg(not(windows))]
    native::status()
}

#[tauri::command]
pub(crate) fn set_autostart_enabled(_app: tauri::AppHandle, enabled: bool) -> Result<AutostartStatus, String> {
    #[cfg(windows)]
    return native::set_enabled(crate::coexistence::app_display_name(&_app), enabled);
    #[cfg(not(windows))]
    native::set_enabled(enabled)
}
