mod display_adapters;
pub(crate) mod notifications;
pub(crate) mod screenshot;
pub(crate) mod webview_browser;
mod webview_graphics;

use std::{
    collections::HashSet,
    os::windows::{ffi::OsStrExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};

use serde::Deserialize;
use tauri::Manager;
use windows_sys::Win32::{
    Foundation::HWND,
    UI::{
        Input::KeyboardAndMouse::{
            IsWindowEnabled, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
            KEYEVENTF_KEYUP, VK_CONTROL, VK_V,
        },
        Shell::ShellExecuteW,
        WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow, SetWindowPos,
            SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
            SWP_NOZORDER, SW_SHOWNORMAL,
        },
    },
};

pub(crate) use display_adapters::only_software_display_adapters;
pub(crate) use webview_graphics::{configure_webview_graphics, software_webview_arguments};
pub(crate) use notifications::{
    deliver_native_notification, deliver_native_notification_verified,
    request_notification_permission, setup_notifications,
};
pub use screenshot::{
    capture_screenshot_display, crop_screenshot_png, cursor_screen_rect,
    dismiss_screenshot_overlay, present_screenshot_overlay, screenshot_backdrop_base64,
};

#[derive(Clone, Copy, Eq, PartialEq)]
pub struct FocusAnchor {
    pub(crate) hwnd: isize,
    pub(crate) process_id: u32,
}

pub fn configure_window(_: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

pub fn desktop_material() -> &'static str {
    "solid"
}

pub fn cursor_monitor(window: &tauri::WebviewWindow) -> tauri::Result<Option<tauri::Monitor>> {
    let cursor = window.cursor_position()?;
    window.monitor_from_point(cursor.x, cursor.y)
}

pub fn has_modal_dialog(window: &tauri::WebviewWindow) -> bool {
    window
        .hwnd()
        .is_ok_and(|hwnd| unsafe { IsWindowEnabled(hwnd.0) == 0 })
}

pub fn set_panel_frame(
    window: &tauri::WebviewWindow,
    origin: tauri::PhysicalPosition<i32>,
    size: tauri::LogicalSize<f64>,
    scale: f64,
) -> tauri::Result<()> {
    let size = size.to_physical::<i32>(scale);
    let moved = unsafe {
        SetWindowPos(
            window.hwnd()?.0,
            std::ptr::null_mut(),
            origin.x,
            origin.y,
            size.width,
            size.height,
            SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER,
        )
    };
    if moved == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

pub fn animate_panel_frame(
    window: &tauri::WebviewWindow,
    origin: tauri::PhysicalPosition<i32>,
    size: tauri::LogicalSize<f64>,
    scale: f64,
    _duration: std::time::Duration,
) -> tauri::Result<()> {
    set_panel_frame(window, origin, size, scale)
}

pub fn reduce_panel_motion() -> bool {
    let mut enabled = 0i32;
    let read = unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            (&mut enabled as *mut i32).cast(),
            0,
        )
    };
    read != 0 && enabled == 0
}

pub fn capture_focus() -> Option<FocusAnchor> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut process_id = 0;
        GetWindowThreadProcessId(hwnd, &mut process_id);
        (process_id != 0 && process_id != std::process::id()).then_some(FocusAnchor {
            hwnd: hwnd as isize,
            process_id,
        })
    }
}

pub fn restore_focus(anchor: FocusAnchor) {
    unsafe {
        let hwnd = anchor.hwnd as HWND;
        let mut process_id = 0;
        GetWindowThreadProcessId(hwnd, &mut process_id);
        if process_id == anchor.process_id {
            // Invoke while the launcher still owns foreground activation.
            SetForegroundWindow(hwnd);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct StartApp {
    name: String,
    #[serde(rename = "AppID")]
    app_id: String,
}

fn start_apps() -> Result<Vec<StartApp>, String> {
    let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let powershell =
        PathBuf::from(system_root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output = Command::new(powershell)
        .args([
            "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ConvertTo-Json -InputObject @(Get-StartApps -ErrorAction Stop | Select-Object Name,AppID) -Compress",
        ])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()
        .map_err(|error| error.to_string())?;

    if !output.status.success() {
        return Err(crate::i18n::tr(
            "无法读取 Windows 开始菜单的应用列表。",
            "Unable to read the Windows Start Menu application list.",
        )
        .into());
    }
    serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())
}

pub fn list_apps() -> Result<Vec<super::AppEntry>, String> {
    let mut apps = Vec::new();
    let mut seen = HashSet::new();
    for base in ["APPDATA", "PROGRAMDATA"] {
        let Some(root) = std::env::var_os(base) else {
            continue;
        };
        let root = PathBuf::from(root).join(r"Microsoft\Windows\Start Menu\Programs");
        for path in super::entries_under(&root, "lnk", 6) {
            let Some(stem) = path.file_stem() else {
                continue;
            };
            let name = stem.to_string_lossy().into_owned();
            if seen.insert(name.to_lowercase()) {
                apps.push(super::AppEntry {
                    name,
                    alias: String::new(),
                    location: crate::i18n::tr("开始菜单", "Start Menu").into(),
                    icon: None,
                    target: path,
                });
            }
        }
    }
    match start_apps() {
        Ok(start_apps) => {
            for app in start_apps {
                if !app.name.trim().is_empty()
                    && !app.app_id.trim().is_empty()
                    && seen.insert(app.name.to_lowercase())
                {
                    apps.push(super::AppEntry {
                        name: app.name,
                        alias: String::new(),
                        location: crate::i18n::tr("应用程序", "Applications").into(),
                        icon: None,
                        target: PathBuf::from(format!(r"shell:AppsFolder\{}", app.app_id)),
                    });
                }
            }
        }
        Err(error) if apps.is_empty() => return Err(error),
        Err(_) => {}
    }
    Ok(apps)
}

pub fn open_app(target: &Path) -> Result<(), String> {
    let wide = |text: &std::ffi::OsStr| text.encode_wide().chain(Some(0)).collect::<Vec<_>>();
    let open = wide("open".as_ref());
    let file = wide(target.as_os_str());
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            open.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize > 32 {
        Ok(())
    } else {
        Err(if crate::i18n::is_en() {
            format!(
                "Windows could not open this application (error {}).",
                result as isize
            )
        } else {
            format!("Windows 无法打开这个应用（错误 {}）。", result as isize)
        })
    }
}

fn known_folder(id: &windows_sys::core::GUID) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::{System::Com::CoTaskMemFree, UI::Shell::SHGetKnownFolderPath};
    unsafe {
        let mut path = std::ptr::null_mut();
        // KF_FLAG_DONT_VERIFY avoids synchronously probing unavailable network shares.
        let hr = SHGetKnownFolderPath(id, 0x4000, std::ptr::null_mut(), &mut path);
        if path.is_null() { return None; }
        let result = (hr >= 0).then(|| {
            let wide = windows::core::PCWSTR(path);
            let units = wide.as_wide();
            PathBuf::from(std::ffi::OsString::from_wide(units))
        });
        CoTaskMemFree(path.cast());
        result
    }
}

pub fn search_local_files(query: &str, limit: usize) -> Vec<super::LocalFileHit> {
    let trimmed = query.trim();
    if trimmed.is_empty() || limit == 0 {
        return Vec::new();
    }
    use windows_sys::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads};
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    // Use the shell's actual folders (including OneDrive and enterprise redirects).
    let shallow_roots: Vec<PathBuf> = [
        (FOLDERID_Desktop, "Desktop"),
        (FOLDERID_Documents, "Documents"),
        (FOLDERID_Downloads, "Downloads"),
    ].into_iter().filter_map(|(id, fallback)| {
        known_folder(&id).or_else(|| home.as_ref().map(|p| p.join(fallback)))
    }).collect();
    let mut candidates = Vec::new();
    let query_lower = trimmed.to_lowercase();
    super::scan_shallow_dirs(&shallow_roots, &query_lower, 2, 2500, &mut candidates);
    super::rank_and_dedupe_file_hits(candidates, home.as_deref(), trimmed, limit)
}

pub fn reveal_path(target: &Path) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(format!("/select,{}", target.display()))
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            if crate::i18n::is_en() {
                format!("Unable to reveal this path in File Explorer: {error}")
            } else {
                format!("无法在资源管理器中定位该路径：{error}")
            }
        })
}

pub fn run_system_action(action_id: &str) -> Result<(), String> {
    match action_id {
        "toggle_appearance" => Err(crate::i18n::tr(
            "Windows 暂不支持一键切换深浅色模式，可在「系统设置 → 个性化」中调整。",
            "One-click Light/Dark mode toggle is not supported on Windows. You can change it in Settings → Personalization.",
        )
        .into()),
        "lock_screen" => {
            #[link(name = "user32")]
            extern "system" {
                fn LockWorkStation() -> i32;
            }
            let ok = unsafe { LockWorkStation() };
            if ok != 0 {
                Ok(())
            } else {
                Err(crate::i18n::tr("无法锁定屏幕。", "Unable to lock screen.").into())
            }
        }
        "open_system_settings" => open_app(Path::new("ms-settings:")),
        "open_trash" => open_app(Path::new("shell:RecycleBinFolder")),
        _ => Err(if crate::i18n::is_en() {
            format!("Unsupported system action: {action_id}")
        } else {
            format!("不支持的系统动作：{action_id}")
        }),
    }
}

pub fn configure_screenshot_overlay(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _ = window.set_decorations(false);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    Ok(())
}

pub fn set_desktop_pet_frame_atomic(
    window: &tauri::WebviewWindow,
    dx_logical: f64,
    dy_top_down_logical: f64,
    next_w_logical: f64,
    next_h_logical: f64,
) -> tauri::Result<()> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let prev_pos = window.outer_position().ok();
    window.set_size(tauri::LogicalSize::new(next_w_logical, next_h_logical))?;
    if let Some(pos) = prev_pos {
        let tx = pos.x + (dx_logical * scale).round() as i32;
        let ty = pos.y + (dy_top_down_logical * scale).round() as i32;
        let _ = window.set_position(tauri::PhysicalPosition::new(tx, ty));
    }
    Ok(())
}

pub fn configure_dynamic_island_window(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

pub fn set_dynamic_island_hit_rect(
    window: &tauri::WebviewWindow, x: f64, y: f64, width: f64, height: f64, _expanded: bool,
) -> tauri::Result<()> {
    use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject, SetWindowRgn};
    let scale = window.scale_factor()?;
    let px = |v: f64| (v * scale).round() as i32;
    let hwnd = window.hwnd()?.0;
    // Clip the native window itself: a transparent WebView still receives clicks.
    unsafe {
        let region = CreateRectRgn(px(x), px(y), px(x + width), px(y + height));
        if region.is_null() { return Err(std::io::Error::last_os_error().into()); }
        if SetWindowRgn(hwnd, region, 1) == 0 {
            let err = std::io::Error::last_os_error();
            DeleteObject(region);
            return Err(err.into());
        }
        // Windows owns the region following a successful SetWindowRgn.
    }
    Ok(())
}

pub fn set_dynamic_island_pointer_cursor(
    _window: &tauri::WebviewWindow,
    _interactive: bool,
) -> tauri::Result<()> {
    Ok(())
}

pub fn set_dynamic_island_follow_cursor(
    _window: &tauri::WebviewWindow,
    _follow_cursor: bool,
) -> tauri::Result<()> {
    Ok(())
}

pub fn set_dynamic_island_hover_config(
    _window: &tauri::WebviewWindow,
    _hover_to_expand: bool,
    _hover_delay_ms: u32,
) -> tauri::Result<()> {
    Ok(())
}

pub fn set_dynamic_island_enabled(
    window: &tauri::WebviewWindow,
    enabled: bool,
    _initial_boot: bool,
) -> tauri::Result<()> {
    if enabled {
        window.show()
    } else {
        window.hide()
    }
}

pub fn set_dynamic_island_stage_active(
    _window: &tauri::WebviewWindow,
    _mode: i32,
) -> tauri::Result<()> {
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn morph_dynamic_island_stage(
    _window: &tauri::WebviewWindow,
    _mode: i32,
    _width: f64,
    _height: f64,
    _ear_radius: f64,
    _bottom_radius: f64,
    _animated: bool,
) -> tauri::Result<()> {
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn sync_dynamic_island_pill(
    _window: &tauri::WebviewWindow,
    _pill_width: f64,
    _bar_height: f64,
    _expanded_width: f64,
    _expanded_height: f64,
    _left_tone: i32,
    _left_text: String,
    _right_tone: i32,
    _right_text: String,
    _right_percent: f64,
) -> tauri::Result<()> {
    Ok(())
}

pub fn query_island_screen_metrics(
    app: &tauri::AppHandle,
    follow_cursor: bool,
) -> super::IslandScreenMetrics {
    let cursor = if follow_cursor {
        app.cursor_position().ok().and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
    } else { None };
    if let Some(monitor) = cursor.or_else(|| app.primary_monitor().ok().flatten()) {
        let scale = monitor.scale_factor();
        let size = monitor.work_area().size;
        return super::IslandScreenMetrics {
            has_notch: false,
            notch_width: 0.0,
            notch_height: 30.0,
            menu_bar_height: 0.0,
            screen_width: size.width as f64 / scale.max(1.0),
            screen_height: size.height as f64 / scale.max(1.0),
            scale,
        };
    }
    super::IslandScreenMetrics {
        has_notch: false,
        notch_width: 0.0,
        notch_height: 30.0,
        menu_bar_height: 0.0,
        screen_width: 1920.0,
        screen_height: 1080.0,
        scale: 1.0,
    }
}

pub fn set_dynamic_island_frame_top_center(
    window: &tauri::WebviewWindow,
    width: f64,
    height: f64,
    top_offset: f64,
    follow_cursor: bool,
) -> tauri::Result<super::IslandScreenMetrics> {
    let monitor = if follow_cursor {
        cursor_monitor(window).ok().flatten()
    } else {
        None
    }
    .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(m) = monitor {
        let scale = m.scale_factor();
        let pos = m.work_area().position;
        let size = m.work_area().size;
        let phys_w = (width * scale).round() as i32;
        let x = pos.x + ((size.width as i32 - phys_w) / 2);
        let y = pos.y + (top_offset * scale).round() as i32;
        let origin = tauri::PhysicalPosition::new(x, y);
        if window.outer_position()? != origin {
            window.set_position(origin)?;
        }
        let target = tauri::LogicalSize::new(width, height).to_physical::<u32>(scale);
        if window.inner_size()? != target { window.set_size(target)?; }
        return Ok(super::IslandScreenMetrics {
            has_notch: false,
            notch_width: 0.0,
            notch_height: 30.0,
            menu_bar_height: 0.0,
            screen_width: size.width as f64 / scale.max(1.0),
            screen_height: size.height as f64 / scale.max(1.0),
            scale,
        });
    }
    Ok(query_island_screen_metrics(window.app_handle(), follow_cursor))
}

pub fn sample_screen_color(done: impl FnOnce(Result<Option<String>, String>) + 'static) {
    done(screenshot::sample_cursor_color_hex());
}

pub(crate) fn clipboard_sequence() -> u32 {
    unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
}

pub(crate) fn paste_if_focused(target: FocusAnchor, expected_sequence: u32) -> bool {
    // Only paste into the original application window. If focus or clipboard
    // ownership changed, leave the user in control of the next paste.
    if expected_sequence == 0 { return false; }
    for _ in 0..12 {
        if clipboard_sequence() != expected_sequence { return false; }
        match capture_focus() {
            Some(current) if current == target => break,
            Some(_) => return false,
            None => std::thread::sleep(std::time::Duration::from_millis(10)),
        }
    }
    let make_key = |vk: u16, flags: u32| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let inputs = [
        make_key(VK_CONTROL, 0),
        make_key(VK_V, 0),
        make_key(VK_V, KEYEVENTF_KEYUP),
        make_key(VK_CONTROL, KEYEVENTF_KEYUP),
    ];
    if capture_focus() != Some(target) || clipboard_sequence() != expected_sequence {
        return false;
    }
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        )
    };
    sent == inputs.len() as u32
}

pub(crate) fn start_voice_dictation(_app: &tauri::AppHandle, _locale: Option<&str>) -> Result<(), String> {
    Err(crate::i18n::tr(
        "当前系统暂不支持原生语音识别。",
        "Native speech recognition is not supported on this platform.",
    )
    .into())
}

pub(crate) fn stop_voice_dictation() {}
