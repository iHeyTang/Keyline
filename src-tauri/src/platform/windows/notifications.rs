use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};

use tauri::Manager;
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_INFO, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_MODIFY, NOTIFYICONDATAW,
};

use crate::platform::{
    encode_utf16_fixed, NativeNotificationDeliveryReport, NativeNotificationDeliveryStatus,
};

static NOTIFICATION_APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static ICON_REGISTERED: AtomicBool = AtomicBool::new(false);
const KEYLINE_NOTIFY_ICON_ID: u32 = 0x4B4C_0001;

pub(crate) fn setup_notifications(app: &tauri::AppHandle) {
    let _ = NOTIFICATION_APP.set(app.clone());
}

pub(crate) fn request_notification_permission() {
    // Windows desktop toast/balloon notifications do not require a separate OS runtime prompt.
}

fn resolve_owner_hwnd() -> Option<windows_sys::Win32::Foundation::HWND> {
    let app = NOTIFICATION_APP.get()?;
    let win = app
        .get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
        .or_else(|| app.get_webview_window("launcher"))?;
    win.hwnd().ok().map(|h| h.0)
}

fn dispatch_shell_notification(title: &str, subtitle: Option<&str>, body: &str) -> Result<(), String> {
    let Some(hwnd) = resolve_owner_hwnd() else {
        return Err(crate::i18n::tr(
            "Keyline 主窗口尚未初始化，无法投递 Windows 系统通知。",
            "Keyline main window is not initialized; unable to deliver Windows system notification.",
        )
        .into());
    };
    let clean_title = title.trim();
    let full_body = match subtitle.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sub) if !body.trim().is_empty() => format!("{sub} — {}", body.trim()),
        Some(sub) => sub.to_owned(),
        None => body.trim().to_owned(),
    };

    let mut nid = NOTIFYICONDATAW::default();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = KEYLINE_NOTIFY_ICON_ID;
    nid.uFlags = NIF_INFO | NIF_TIP;
    nid.dwInfoFlags = NIIF_INFO;
    encode_utf16_fixed("Keyline", &mut nid.szTip);
    encode_utf16_fixed(
        if clean_title.is_empty() {
            "Keyline"
        } else {
            clean_title
        },
        &mut nid.szInfoTitle,
    );
    encode_utf16_fixed(&full_body, &mut nid.szInfo);

    let ok = unsafe {
        if !ICON_REGISTERED.swap(true, Ordering::SeqCst) {
            let added = Shell_NotifyIconW(NIM_ADD, &nid);
            if added == 0 {
                // Retry modify if icon already existed across reloads.
                Shell_NotifyIconW(NIM_MODIFY, &nid)
            } else {
                added
            }
        } else {
            let modified = Shell_NotifyIconW(NIM_MODIFY, &nid);
            if modified == 0 {
                Shell_NotifyIconW(NIM_ADD, &nid)
            } else {
                modified
            }
        }
    };

    if ok != 0 {
        Ok(())
    } else {
        Err(crate::i18n::tr(
            "Windows Shell_NotifyIconW 投递系统通知失败。",
            "Failed to deliver system notification via Windows Shell_NotifyIconW.",
        )
        .into())
    }
}

pub(crate) fn deliver_native_notification(
    _id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    _target_json: Option<&str>,
) {
    let _ = dispatch_shell_notification(title, subtitle, body);
}

pub(crate) fn deliver_native_notification_verified(
    _id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    _target_json: Option<&str>,
) -> NativeNotificationDeliveryReport {
    match dispatch_shell_notification(title, subtitle, body) {
        Ok(()) => NativeNotificationDeliveryReport {
            status: NativeNotificationDeliveryStatus::Delivered,
            alert_style: "windows_toast",
            display_mirrored: false,
            detail: None,
        },
        Err(err) => NativeNotificationDeliveryReport {
            status: NativeNotificationDeliveryStatus::Failed,
            alert_style: "windows_toast",
            display_mirrored: false,
            detail: Some(err),
        },
    }
}
