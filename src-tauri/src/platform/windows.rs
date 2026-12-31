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
    sync::{
        atomic::{AtomicBool, Ordering},
        Condvar, Mutex, OnceLock,
    },
    time::Duration,
};

use serde::Deserialize;
use tauri::{Emitter, Manager};
use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    },
    System::Threading::CREATE_NEW_CONSOLE,
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, IsWindowEnabled, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD,
            KEYBDINPUT, KEYEVENTF_KEYUP, VK_CONTROL, VK_LBUTTON, VK_V,
        },
        Shell::ShellExecuteW,
        WindowsAndMessaging::{
            GetCursorPos, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId,
            SetForegroundWindow, SetWindowPos, SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION,
            SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, SW_SHOWNORMAL,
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

pub fn configure_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    sync_window_theme_chrome(window, window.theme().ok());
    Ok(())
}

pub fn sync_window_theme_chrome(window: &tauri::WebviewWindow, theme: Option<tauri::Theme>) {
    let label = window.label();
    if label == crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL
        || label == crate::launcher::DESKTOP_PET_WINDOW_LABEL
        || label == crate::launcher::SCREENSHOT_WINDOW_LABEL
        || crate::launcher::pinned::is_pinned_shot_label(label)
    {
        return;
    }
    let is_dark = match theme {
        Some(tauri::Theme::Dark) => true,
        Some(tauri::Theme::Light) => false,
        _ => matches!(window.theme(), Ok(tauri::Theme::Dark)),
    };
    if let Ok(hwnd) = window.hwnd() {
        let dark_mode: i32 = if is_dark { 1 } else { 0 };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                (&dark_mode as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
        if label == "launcher" || label == "context" {
            let corner_pref = DWMWCP_ROUND;
            unsafe {
                let _ = DwmSetWindowAttribute(
                    hwnd.0,
                    DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                    std::ptr::addr_of!(corner_pref).cast(),
                    std::mem::size_of_val(&corner_pref) as u32,
                );
            }
            let bg = if is_dark {
                tauri::window::Color(28, 28, 30, 255)
            } else {
                tauri::window::Color(255, 255, 255, 255)
            };
            let _ = window.set_background_color(Some(bg));
        }
    }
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
    let target = dunce::simplified(target);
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

struct ComApartmentGuard {
    should_uninit: bool,
}

impl ComApartmentGuard {
    fn enter() -> Self {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self {
            should_uninit: hr.is_ok(),
        }
    }
}

impl Drop for ComApartmentGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

fn take_com_pwstr(ptr: windows::core::PWSTR) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let text = unsafe { ptr.to_string() }.ok();
    unsafe {
        windows::Win32::System::Com::CoTaskMemFree(Some(ptr.0.cast()));
    }
    text.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn query_default_assoc_string(dot_ext: &str, assoc_str: windows::Win32::UI::Shell::ASSOCSTR) -> Option<String> {
    use windows::{
        core::{HSTRING, PCWSTR, PWSTR},
        Win32::UI::Shell::{AssocQueryStringW, ASSOCF_NONE},
    };
    let ext_w = HSTRING::from(dot_ext);
    let mut len: u32 = 0;
    let hr = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            assoc_str,
            &ext_w,
            PCWSTR::null(),
            None,
            &mut len,
        )
    };
    if hr.is_err() || len <= 1 || len > 4096 {
        return None;
    }
    let mut buf = vec![0u16; len as usize];
    let hr = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            assoc_str,
            &ext_w,
            PCWSTR::null(),
            Some(PWSTR(buf.as_mut_ptr())),
            &mut len,
        )
    };
    if hr.is_err() {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let text = String::from_utf16_lossy(&buf[..end]).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

fn hicon_to_png_data_url(hicon: windows_sys::Win32::UI::WindowsAndMessaging::HICON) -> Option<String> {
    use base64::Engine as _;
    use windows_sys::Win32::{
        Graphics::Gdi::{
            CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        },
        UI::WindowsAndMessaging::{GetIconInfo, ICONINFO},
    };

    if hicon.is_null() {
        return None;
    }
    let mut info: ICONINFO = unsafe { std::mem::zeroed() };
    if unsafe { GetIconInfo(hicon, &mut info) } == 0 {
        return None;
    }
    let result = (|| -> Option<String> {
        if info.hbmColor.is_null() {
            return None;
        }
        let mut bmp: BITMAP = unsafe { std::mem::zeroed() };
        if unsafe {
            GetObjectW(
                info.hbmColor,
                std::mem::size_of::<BITMAP>() as i32,
                (&mut bmp as *mut BITMAP).cast(),
            )
        } == 0
        {
            return None;
        }
        let width = bmp.bmWidth;
        let height = bmp.bmHeight.abs();
        if width <= 0 || height <= 0 || width > 256 || height > 256 {
            return None;
        }
        let hdc = unsafe { CreateCompatibleDC(std::ptr::null_mut()) };
        if hdc.is_null() {
            return None;
        }
        let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..unsafe { std::mem::zeroed() }
        };
        let pixel_count = (width as usize) * (height as usize);
        let mut bgra = vec![0u8; pixel_count * 4];
        let lines = unsafe {
            GetDIBits(
                hdc,
                info.hbmColor,
                0,
                height as u32,
                bgra.as_mut_ptr().cast(),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        let mut mask_bgra = Vec::new();
        let has_alpha = lines > 0 && bgra.chunks_exact(4).any(|px| px[3] != 0);
        if lines > 0 && !has_alpha && !info.hbmMask.is_null() {
            mask_bgra.resize(pixel_count * 4, 0u8);
            let mut mask_bmi = bmi;
            let _ = unsafe {
                GetDIBits(
                    hdc,
                    info.hbmMask,
                    0,
                    height as u32,
                    mask_bgra.as_mut_ptr().cast(),
                    &mut mask_bmi,
                    DIB_RGB_COLORS,
                )
            };
        }
        unsafe {
            DeleteDC(hdc);
        }
        if lines <= 0 {
            return None;
        }
        let mut rgba = vec![0u8; pixel_count * 4];
        for i in 0..pixel_count {
            let base = i * 4;
            rgba[base] = bgra[base + 2];
            rgba[base + 1] = bgra[base + 1];
            rgba[base + 2] = bgra[base];
            rgba[base + 3] = if has_alpha {
                bgra[base + 3]
            } else if !mask_bgra.is_empty() {
                if mask_bgra[base] == 0 { 255 } else { 0 }
            } else {
                255
            };
        }
        let img = image::RgbaImage::from_raw(width as u32, height as u32, rgba)?;
        let mut png_bytes = Vec::new();
        let encoder = image::codecs::png::PngEncoder::new(&mut png_bytes);
        image::ImageEncoder::write_image(
            encoder,
            img.as_raw(),
            img.width(),
            img.height(),
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
        Some(format!("data:image/png;base64,{encoded}"))
    })();
    unsafe {
        if !info.hbmColor.is_null() {
            DeleteObject(info.hbmColor);
        }
        if !info.hbmMask.is_null() {
            DeleteObject(info.hbmMask);
        }
    }
    result
}

fn cached_windows_icon(icon_path: &str, icon_index: i32) -> Option<String> {
    use std::collections::HashMap;
    use windows_sys::Win32::UI::{
        Shell::SHDefExtractIconW,
        WindowsAndMessaging::{DestroyIcon, HICON},
    };

    let trimmed = icon_path.trim();
    if trimmed.is_empty() || trimmed.starts_with('@') {
        return None;
    }
    static CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    let key = format!("{}#{icon_index}", trimmed.to_ascii_lowercase());
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(found) = guard.get(&key) {
            return found.clone();
        }
    }
    let wide: Vec<u16> = std::ffi::OsStr::new(trimmed)
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut hicon: HICON = std::ptr::null_mut();
    let hr = unsafe {
        SHDefExtractIconW(
            wide.as_ptr(),
            icon_index,
            0,
            &mut hicon,
            std::ptr::null_mut(),
            32,
        )
    };
    let icon = if hr >= 0 && !hicon.is_null() {
        let data = hicon_to_png_data_url(hicon);
        unsafe {
            DestroyIcon(hicon);
        }
        data
    } else {
        None
    };
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 256 {
            guard.clear();
        }
        guard.insert(key, icon.clone());
    }
    icon
}

pub fn file_manager_icon() -> Option<String> {
    static EXPLORER_ICON: OnceLock<Option<String>> = OnceLock::new();
    EXPLORER_ICON
        .get_or_init(|| {
            let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
            let explorer = PathBuf::from(system_root).join("explorer.exe");
            cached_windows_icon(&explorer.to_string_lossy(), 0)
        })
        .clone()
}

fn dot_extension_from(file_path: Option<&Path>, file_name: &str) -> Option<String> {
    let ext = Path::new(file_name)
        .extension()
        .or_else(|| file_path.and_then(|p| p.extension()))
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())?;
    Some(format!(".{ext}"))
}

pub fn list_open_apps_for_file(
    file_path: Option<&Path>,
    file_name: &str,
    _mime_type: Option<&str>,
) -> super::FileOpenAppsResponse {
    use windows::{
        core::{HSTRING, PWSTR},
        Win32::{
            Foundation::S_OK,
            UI::Shell::{
                SHAssocEnumHandlers, ASSOCSTR_EXECUTABLE, ASSOCSTR_FRIENDLYAPPNAME,
                ASSOC_FILTER_RECOMMENDED,
            },
        },
    };

    let fm_icon = file_manager_icon();
    let Some(dot_ext) = dot_extension_from(file_path, file_name) else {
        return super::FileOpenAppsResponse {
            apps: Vec::new(),
            file_manager_icon: fm_icon,
        };
    };

    let _com = ComApartmentGuard::enter();
    let default_exe = query_default_assoc_string(&dot_ext, ASSOCSTR_EXECUTABLE)
        .map(|s| s.to_ascii_lowercase());
    let default_friendly = query_default_assoc_string(&dot_ext, ASSOCSTR_FRIENDLYAPPNAME)
        .map(|s| s.to_ascii_lowercase());

    let Ok(enumerator) = (unsafe { SHAssocEnumHandlers(&HSTRING::from(&dot_ext), ASSOC_FILTER_RECOMMENDED) }) else {
        return super::FileOpenAppsResponse {
            apps: Vec::new(),
            file_manager_icon: fm_icon,
        };
    };

    struct RawWinHandler {
        is_default: bool,
        is_recommended: bool,
        order: usize,
        id: String,
        name: String,
        icon_loc: Option<(String, i32)>,
    }

    let mut raw_handlers = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut batch = [None];

    for order in 0..64 {
        batch[0] = None;
        let mut fetched = 0u32;
        if unsafe { enumerator.Next(&mut batch, Some(&mut fetched)) }.is_err() || fetched == 0 {
            break;
        }
        let Some(handler) = batch[0].take() else {
            continue;
        };
        let Some(id) = unsafe { handler.GetName() }.ok().and_then(take_com_pwstr) else {
            continue;
        };
        let Some(name) = unsafe { handler.GetUIName() }.ok().and_then(take_com_pwstr) else {
            continue;
        };
        let name_lower = name.to_ascii_lowercase();
        let id_lower = id.to_ascii_lowercase();
        if name_lower.contains("keyline") || id_lower.contains("keyline") {
            continue;
        }
        if !seen_ids.insert(id_lower.clone()) || !seen_names.insert(name_lower.clone()) {
            continue;
        }
        let is_default = default_exe.as_deref() == Some(id_lower.as_str())
            || default_friendly.as_deref() == Some(name_lower.as_str());
        let is_recommended = unsafe { handler.IsRecommended() } == S_OK;
        let mut icon_path_ptr = PWSTR::null();
        let mut icon_index = 0i32;
        let icon_loc =
            if unsafe { handler.GetIconLocation(&mut icon_path_ptr, &mut icon_index) }.is_ok() {
                take_com_pwstr(icon_path_ptr).map(|p| (p, icon_index))
            } else {
                None
            };
        raw_handlers.push(RawWinHandler {
            is_default,
            is_recommended,
            order,
            id,
            name,
            icon_loc,
        });
    }

    raw_handlers.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| b.is_recommended.cmp(&a.is_recommended))
            .then_with(|| a.order.cmp(&b.order))
    });
    raw_handlers.truncate(12);
    let apps = raw_handlers
        .into_iter()
        .map(|item| {
            let icon = item
                .icon_loc
                .and_then(|(p, idx)| cached_windows_icon(&p, idx));
            super::FileOpenApp {
                id: item.id,
                name: item.name,
                bundle_id: None,
                icon,
                is_default: item.is_default,
            }
        })
        .collect();
    super::FileOpenAppsResponse {
        apps,
        file_manager_icon: fm_icon,
    }
}

pub fn open_file_with_app(
    target: &Path,
    _mime_type: Option<&str>,
    app_id: &str,
) -> Result<(), String> {
    use windows::{
        core::HSTRING,
        Win32::{
            System::Com::IDataObject,
            UI::Shell::{
                BHID_DataObject, IShellItem, SHAssocEnumHandlers, SHCreateItemFromParsingName,
                ASSOC_FILTER_NONE, ASSOC_FILTER_RECOMMENDED,
            },
        },
    };

    let simplified = dunce::simplified(target);
    if !simplified.is_file() {
        return Err(crate::i18n::tr("找不到要打开的目标文件。", "Target file to open was not found.").into());
    }
    let Some(dot_ext) = dot_extension_from(Some(simplified), "") else {
        return Err(crate::i18n::tr("无法识别目标文件类型。", "Unable to determine target file type.").into());
    };
    let wanted = app_id.trim().to_ascii_lowercase();
    if wanted.is_empty() {
        return Err(crate::i18n::tr("未指定打开方式。", "No application was specified.").into());
    }

    let _com = ComApartmentGuard::enter();
    let mut matched = None;
    for filter in [ASSOC_FILTER_RECOMMENDED, ASSOC_FILTER_NONE] {
        let Ok(enumerator) = (unsafe { SHAssocEnumHandlers(&HSTRING::from(&dot_ext), filter) }) else {
            continue;
        };
        let mut batch = [None];
        for _ in 0..64 {
            batch[0] = None;
            let mut fetched = 0u32;
            if unsafe { enumerator.Next(&mut batch, Some(&mut fetched)) }.is_err() || fetched == 0 {
                break;
            }
            let Some(handler) = batch[0].take() else {
                continue;
            };
            let Some(id) = unsafe { handler.GetName() }.ok().and_then(take_com_pwstr) else {
                continue;
            };
            if id.to_ascii_lowercase() == wanted {
                matched = Some(handler);
                break;
            }
        }
        if matched.is_some() {
            break;
        }
    }

    let Some(handler) = matched else {
        return Err(crate::i18n::tr(
            "所选应用不在系统允许打开此文件的应用列表中。",
            "The selected application is not registered by the system to open this file.",
        )
        .into());
    };

    let item: IShellItem = unsafe {
        SHCreateItemFromParsingName(&HSTRING::from(simplified.as_os_str()), None)
    }
    .map_err(|e| {
        if crate::i18n::is_en() {
            format!("Unable to prepare target file for Windows Shell: {e}")
        } else {
            format!("无法为 Windows Shell 准备目标文件：{e}")
        }
    })?;
    let data_object: IDataObject = unsafe { item.BindToHandler(None, &BHID_DataObject) }.map_err(|e| {
        if crate::i18n::is_en() {
            format!("Unable to bind file data object: {e}")
        } else {
            format!("无法绑定文件数据对象：{e}")
        }
    })?;
    unsafe { handler.Invoke(&data_object) }.map_err(|e| {
        if crate::i18n::is_en() {
            format!("Windows could not open this file with the selected application: {e}")
        } else {
            format!("Windows 无法使用所选应用打开该文件：{e}")
        }
    })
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
    let simplified = dunce::simplified(target);
    let text = simplified.to_string_lossy();
    if text.contains('"') || text.chars().any(char::is_control) {
        return Err(crate::i18n::tr(
            "路径包含非法字符，无法在资源管理器中定位。",
            "Path contains invalid characters and cannot be revealed in File Explorer.",
        )
        .into());
    }
    Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{text}\""))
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

pub fn trash_path(target: &Path) -> Result<(), String> {
    use windows::{
        core::HSTRING,
        Win32::{
            Foundation::RPC_E_CHANGED_MODE,
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL,
                COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{
                FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName,
                FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO, FOF_NO_UI,
            },
        },
    };
    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _guard = if hr.is_ok() {
        Some(ComGuard)
    } else if hr == RPC_E_CHANGED_MODE {
        None
    } else {
        return Err(crate::i18n::tr(
            "无法初始化系统回收站接口。",
            "Unable to initialize the Windows Recycle Bin COM interface.",
        )
        .into());
    };
    let simplified = dunce::simplified(target);
    let path_str = HSTRING::from(simplified.as_os_str());
    let aborted = (|| -> windows::core::Result<bool> {
        unsafe {
            let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
            op.SetOperationFlags(
                FOF_ALLOWUNDO | FOF_NO_UI | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE,
            )?;
            let item: IShellItem = SHCreateItemFromParsingName(&path_str, None)?;
            op.DeleteItem(&item, None)?;
            op.PerformOperations()?;
            Ok(op.GetAnyOperationsAborted()?.as_bool())
        }
    })()
    .map_err(|_| -> String {
        crate::i18n::tr(
            "无法移到回收站（该位置可能不支持回收站或缺少权限）。",
            "Unable to move item to Recycle Bin (location may not support Recycle Bin or permissions denied).",
        )
        .into()
    })?;
    if aborted {
        return Err(crate::i18n::tr(
            "移到回收站操作已中止。",
            "Move to Recycle Bin was aborted.",
        )
        .into());
    }
    Ok(())
}

pub fn open_terminal_dir(target: &Path) -> Result<(), String> {
    let dir = dunce::simplified(target);
    if Command::new("wt.exe").arg("-d").arg(dir).spawn().is_ok() {
        return Ok(());
    }
    Command::new("cmd.exe")
        .current_dir(dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            if crate::i18n::is_en() {
                format!("Unable to open terminal in directory: {error}")
            } else {
                format!("无法在该目录中打开终端：{error}")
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

pub fn is_screenshot_overlay_visible(window: &tauri::WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false)
}

struct PetHitMonitorState {
    window: Option<tauri::WebviewWindow>,
    hwnd: isize,
    rects: Vec<(f64, f64, f64, f64)>,
    ignoring: Option<bool>,
    was_inside: bool,
}

impl Default for PetHitMonitorState {
    fn default() -> Self {
        Self {
            window: None,
            hwnd: 0,
            rects: Vec::new(),
            ignoring: None,
            was_inside: false,
        }
    }
}

static PET_HIT_MONITOR: OnceLock<(Mutex<PetHitMonitorState>, Condvar)> = OnceLock::new();
static PET_MONITOR_STARTED: AtomicBool = AtomicBool::new(false);

fn pet_hit_monitor() -> &'static (Mutex<PetHitMonitorState>, Condvar) {
    PET_HIT_MONITOR.get_or_init(|| (Mutex::new(PetHitMonitorState::default()), Condvar::new()))
}

fn ensure_pet_hit_monitor_started() {
    if PET_MONITOR_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("keyline-win-pet-hit".into())
        .spawn(|| {
            let (lock, cvar) = pet_hit_monitor();
            loop {
                let snapshot = {
                    let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    while state.window.is_none() || state.hwnd == 0 || state.rects.is_empty() {
                        state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
                    }
                    (
                        state.window.clone().unwrap(),
                        state.hwnd,
                        state.rects.clone(),
                        state.ignoring,
                        state.was_inside,
                    )
                };
                let (window, hwnd, rects, prev_ignoring, prev_inside) = snapshot;
                if !window.is_visible().unwrap_or(false) {
                    if prev_ignoring == Some(true) {
                        let _ = window.set_ignore_cursor_events(false);
                        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                        state.ignoring = Some(false);
                        state.was_inside = false;
                    }
                    let state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = cvar.wait_timeout(state, Duration::from_millis(250));
                    continue;
                }

                let mut pt = POINT { x: 0, y: 0 };
                let mut wr = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                let ok = unsafe {
                    GetCursorPos(&mut pt) != 0 && GetWindowRect(hwnd as HWND, &mut wr) != 0
                };
                if ok {
                    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                    let pad = (4.0 * scale).round() as i32;
                    let inside = rects.iter().any(|&(rx, ry, rw, rh)| {
                        let left = wr.left + (rx * scale).round() as i32 - pad;
                        let top = wr.top + (ry * scale).round() as i32 - pad;
                        let right = wr.left + ((rx + rw) * scale).round() as i32 + pad;
                        let bottom = wr.top + ((ry + rh) * scale).round() as i32 + pad;
                        pt.x >= left && pt.x <= right && pt.y >= top && pt.y <= bottom
                    });
                    let lbutton_down =
                        unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 };
                    let want_ignore = if lbutton_down && prev_inside {
                        false
                    } else {
                        !inside
                    };
                    if prev_ignoring != Some(want_ignore) {
                        let _ = window.set_ignore_cursor_events(want_ignore);
                    }
                    let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    state.ignoring = Some(want_ignore);
                    state.was_inside = inside;
                }

                let state = lock.lock().unwrap_or_else(|e| e.into_inner());
                let _ = cvar.wait_timeout(state, Duration::from_millis(24));
            }
        });
}

pub fn configure_desktop_pet_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _ = window.set_decorations(false);
    let _ = window.set_shadow(false);
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_always_on_top(true);
    if let Ok(hwnd) = window.hwnd() {
        let (lock, cvar) = pet_hit_monitor();
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.window = Some(window.clone());
        state.hwnd = hwnd.0 as isize;
        state.ignoring = None;
        cvar.notify_all();
    }
    Ok(())
}

pub fn set_desktop_pet_hit_rects(
    window: &tauri::WebviewWindow,
    rects: Vec<(f64, f64, f64, f64)>,
) -> tauri::Result<()> {
    let hwnd = window.hwnd()?.0 as isize;
    let empty = rects.is_empty();
    let (lock, cvar) = pet_hit_monitor();
    {
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.window = Some(window.clone());
        state.hwnd = hwnd;
        state.rects = rects;
        if empty {
            state.ignoring = Some(false);
            state.was_inside = false;
        }
        cvar.notify_all();
    }
    if empty {
        let _ = window.set_ignore_cursor_events(false);
    } else {
        ensure_pet_hit_monitor_started();
    }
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
    if let Ok(pos) = window.outer_position() {
        let tx = pos.x + (dx_logical * scale).round() as i32;
        let ty = pos.y + (dy_top_down_logical * scale).round() as i32;
        return set_panel_frame(
            window,
            tauri::PhysicalPosition::new(tx, ty),
            tauri::LogicalSize::new(next_w_logical, next_h_logical),
            scale,
        );
    }
    window.set_size(tauri::LogicalSize::new(next_w_logical, next_h_logical))
}

struct IslandHitMonitorState {
    window: Option<tauri::WebviewWindow>,
    hwnd: isize,
    rect: (f64, f64, f64, f64),
    expanded: bool,
    enabled: bool,
    ignoring: Option<bool>,
    was_inside: bool,
    was_lbutton_down: bool,
}

impl Default for IslandHitMonitorState {
    fn default() -> Self {
        Self {
            window: None,
            hwnd: 0,
            rect: (0.0, 0.0, 0.0, 0.0),
            expanded: false,
            enabled: false,
            ignoring: None,
            was_inside: false,
            was_lbutton_down: false,
        }
    }
}

static ISLAND_HIT_MONITOR: OnceLock<(Mutex<IslandHitMonitorState>, Condvar)> = OnceLock::new();
static ISLAND_MONITOR_STARTED: AtomicBool = AtomicBool::new(false);

fn island_hit_monitor() -> &'static (Mutex<IslandHitMonitorState>, Condvar) {
    ISLAND_HIT_MONITOR
        .get_or_init(|| (Mutex::new(IslandHitMonitorState::default()), Condvar::new()))
}

fn ensure_island_hit_monitor_started() {
    if ISLAND_MONITOR_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("keyline-win-island-hit".into())
        .spawn(|| {
            let (lock, cvar) = island_hit_monitor();
            loop {
                let snapshot = {
                    let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    while !state.enabled || state.window.is_none() || state.hwnd == 0 {
                        state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
                    }
                    (
                        state.window.clone().unwrap(),
                        state.hwnd,
                        state.rect,
                        state.expanded,
                        state.ignoring,
                        state.was_inside,
                        state.was_lbutton_down,
                    )
                };
                let (window, hwnd, rect, expanded, prev_ignoring, prev_inside, prev_lbutton) =
                    snapshot;
                if !window.is_visible().unwrap_or(false) {
                    let state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = cvar.wait_timeout(state, Duration::from_millis(200));
                    continue;
                }

                let mut pt = POINT { x: 0, y: 0 };
                let mut wr = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                let ok = unsafe {
                    GetCursorPos(&mut pt) != 0 && GetWindowRect(hwnd as HWND, &mut wr) != 0
                };
                if ok {
                    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                    let (rx, ry, rw, rh) = rect;
                    let inside = if rw > 0.0 && rh > 0.0 {
                        let left = wr.left + (rx * scale).round() as i32;
                        let top = wr.top + (ry * scale).round() as i32;
                        let right = wr.left + ((rx + rw) * scale).round() as i32;
                        let bottom = wr.top + ((ry + rh) * scale).round() as i32;
                        pt.x >= left && pt.x <= right && pt.y >= top && pt.y <= bottom
                    } else {
                        false
                    };
                    let lbutton_down =
                        unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 };
                    let want_ignore = !inside;
                    if prev_ignoring != Some(want_ignore) {
                        let _ = window.set_ignore_cursor_events(want_ignore);
                    }
                    if inside != prev_inside {
                        let _ = window.emit(
                            "dynamic-island-hover",
                            serde_json::json!({ "inside": inside }),
                        );
                    }
                    if expanded && !inside && lbutton_down && !prev_lbutton {
                        let _ = window.emit("dynamic-island-outside-click", ());
                    }
                    let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    state.ignoring = Some(want_ignore);
                    state.was_inside = inside;
                    state.was_lbutton_down = lbutton_down;
                }

                let state = lock.lock().unwrap_or_else(|e| e.into_inner());
                let _ = cvar.wait_timeout(state, Duration::from_millis(24));
            }
        });
}

pub fn configure_dynamic_island_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _ = window.set_shadow(false);
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_always_on_top(true);
    if let Ok(hwnd) = window.hwnd() {
        let (lock, cvar) = island_hit_monitor();
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.window = Some(window.clone());
        state.hwnd = hwnd.0 as isize;
        state.ignoring = None;
        cvar.notify_all();
    }
    Ok(())
}

pub fn set_dynamic_island_hit_rect(
    window: &tauri::WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    expanded: bool,
) -> tauri::Result<()> {
    let hwnd = window.hwnd()?.0 as isize;
    let visible = window.is_visible().unwrap_or(false);
    let (lock, cvar) = island_hit_monitor();
    {
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.window = Some(window.clone());
        state.hwnd = hwnd;
        state.rect = (x, y, width, height);
        state.expanded = expanded;
        if visible {
            state.enabled = true;
        }
        cvar.notify_all();
    }
    ensure_island_hit_monitor_started();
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
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    let (lock, cvar) = island_hit_monitor();
    {
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.window = Some(window.clone());
        state.hwnd = hwnd;
        state.enabled = enabled;
        state.ignoring = None;
        state.was_inside = false;
        state.was_lbutton_down = false;
        cvar.notify_all();
    }
    if enabled {
        ensure_island_hit_monitor_started();
        window.show()
    } else {
        let _ = window.set_ignore_cursor_events(false);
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
    _right_icon_key: String,
    _right_icon_png: Vec<u8>,
    _right_label: String,
    _right_text: String,
    _right_percent: f64,
) -> tauri::Result<()> {
    Ok(())
}

const WINDOWS_ISLAND_BAR_HEIGHT: f64 = 24.0;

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
            menu_bar_height: WINDOWS_ISLAND_BAR_HEIGHT,
            screen_width: size.width as f64 / scale.max(1.0),
            screen_height: size.height as f64 / scale.max(1.0),
            scale,
        };
    }
    super::IslandScreenMetrics {
        has_notch: false,
        notch_width: 0.0,
        notch_height: 30.0,
        menu_bar_height: WINDOWS_ISLAND_BAR_HEIGHT,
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
        let target_logical = tauri::LogicalSize::new(width, height);
        let target_phys = target_logical.to_physical::<u32>(scale);
        if window.outer_position()? != origin || window.inner_size()? != target_phys {
            set_panel_frame(window, origin, target_logical, scale)?;
        }
        return Ok(super::IslandScreenMetrics {
            has_notch: false,
            notch_width: 0.0,
            notch_height: 30.0,
            menu_bar_height: WINDOWS_ISLAND_BAR_HEIGHT,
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
