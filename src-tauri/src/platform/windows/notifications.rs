use std::ptr;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};

use tauri::Manager;
use windows_sys::Win32::{
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Shell::{
            Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_TIP, NIIF_INFO, NIIF_LARGE_ICON, NIIF_USER,
            NIM_ADD, NIM_MODIFY, NOTIFYICONDATAW,
        },
        WindowsAndMessaging::{
            LoadIconW, LoadImageW, HICON, IDI_APPLICATION, IMAGE_ICON, LR_DEFAULTSIZE, LR_SHARED,
        },
    },
};

use crate::platform::{
    encode_utf16_fixed, NativeNotificationDeliveryReport, NativeNotificationDeliveryStatus,
};

static NOTIFICATION_APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static ICON_REGISTERED: AtomicBool = AtomicBool::new(false);
static TRAY_HICON: OnceLock<isize> = OnceLock::new();
const KEYLINE_NOTIFY_ICON_ID: u32 = 0x4B4C_0001;

fn resolve_app_hicon() -> HICON {
    let raw = *TRAY_HICON.get_or_init(|| unsafe {
        let hmodule = GetModuleHandleW(ptr::null());
        // Tauri embeds the primary application icon at resource ID 32512.
        let embedded = LoadImageW(
            hmodule,
            32512usize as *const u16,
            IMAGE_ICON,
            0,
            0,
            LR_DEFAULTSIZE | LR_SHARED,
        );
        if !embedded.is_null() {
            return embedded as isize;
        }
        let fallback = LoadIconW(ptr::null_mut(), IDI_APPLICATION);
        fallback as isize
    });
    raw as HICON
}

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

fn dispatch_shell_notification(
    title: &str,
    subtitle: Option<&str>,
    body: &str,
) -> Result<(), String> {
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

    let hicon = resolve_app_hicon();
    let mut nid = NOTIFYICONDATAW::default();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = KEYLINE_NOTIFY_ICON_ID;
    nid.uFlags = if !hicon.is_null() {
        NIF_ICON | NIF_INFO | NIF_TIP
    } else {
        NIF_INFO | NIF_TIP
    };
    nid.hIcon = hicon;
    if !hicon.is_null() {
        nid.dwInfoFlags = NIIF_USER | NIIF_LARGE_ICON;
        nid.hBalloonIcon = hicon;
    } else {
        nid.dwInfoFlags = NIIF_INFO;
    }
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

// Windows keeps a notification in Action Center after its banner disappears.
// Keep a bounded set of event sources alive while this instance is running.
static RECENT_TOASTS: std::sync::Mutex<
    std::collections::VecDeque<(String, windows::UI::Notifications::ToastNotification)>,
> = std::sync::Mutex::new(std::collections::VecDeque::new());

fn dispatch_toast(
    app: &tauri::AppHandle,
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target_json: Option<&str>,
) -> windows::core::Result<NativeNotificationDeliveryStatus> {
    use sha2::{Digest, Sha256};
    use windows::{
        core::{IInspectable, HSTRING},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
    };
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { RoUninitialize() }
        }
    }
    // Tauri's UI thread is already STA. Only balance successful initializations.
    let _apartment = match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
        Ok(()) => Some(Apartment),
        Err(err) if err.code() == windows::Win32::Foundation::RPC_E_CHANGED_MODE => None,
        Err(err) => return Err(err),
    };
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
        &app.config().identifier,
    ))?;
    if notifier.Setting()? != NotificationSetting::Enabled {
        return Ok(NativeNotificationDeliveryStatus::Denied);
    }
    let doc = XmlDocument::new()?;
    doc.LoadXml(windows::core::h!(
        "<toast><visual><binding template=\"ToastGeneric\"></binding></visual></toast>"
    ))?;
    let binding = doc
        .GetElementsByTagName(windows::core::h!("binding"))?
        .Item(0)?;
    for text in [Some(title), subtitle, Some(body)]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let node = doc.CreateElement(windows::core::h!("text"))?;
        node.AppendChild(&doc.CreateTextNode(&HSTRING::from(text))?)?;
        binding.AppendChild(&node)?;
    }
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    let tag = format!("{:x}", Sha256::digest(id.as_bytes()))[..16].to_owned();
    toast.SetTag(&HSTRING::from(&tag))?;
    let target = target_json.and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok());
    let handle = app.clone();
    toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
        move |_, _| {
            let handle = handle.clone();
            let target = target.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) =
                    crate::launcher::open_workspace_from_notification(&handle, target)
                {
                    eprintln!("Could not open notification target: {error}");
                }
            });
            Ok(())
        },
    ))?;
    notifier.Show(&toast)?;
    if let Ok(mut queue) = RECENT_TOASTS.lock() {
        queue.retain(|(key, _)| key != &tag);
        if queue.len() >= 32 {
            queue.pop_front();
        }
        queue.push_back((tag, toast));
    }
    Ok(NativeNotificationDeliveryStatus::Submitted)
}

pub(crate) fn deliver_native_notification(
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target_json: Option<&str>,
) {
    let _ = deliver_native_notification_verified(id, title, subtitle, body, target_json);
}

pub(crate) fn deliver_native_notification_verified(
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target_json: Option<&str>,
) -> NativeNotificationDeliveryReport {
    let status = NOTIFICATION_APP
        .get()
        .and_then(|app| dispatch_toast(app, id, title, subtitle, body, target_json).ok());
    let (status, detail) = match status {
        Some(status) => (status, None),
        // Portable/development copies may not have a registered Start Menu ID.
        None => match dispatch_shell_notification(title, subtitle, body) {
            Ok(()) => (
                NativeNotificationDeliveryStatus::Submitted,
                Some(
                    crate::i18n::tr(
                        "已回退到托盘提醒，请在工作台查看任务。",
                        "Sent a tray alert. Open the workspace to view pending tasks.",
                    )
                    .to_owned(),
                ),
            ),
            Err(err) => (NativeNotificationDeliveryStatus::Failed, Some(err)),
        },
    };
    NativeNotificationDeliveryReport {
        status,
        alert_style: "banner",
        display_mirrored: false,
        detail,
    }
}
