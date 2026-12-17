use std::{
    ffi::{CStr, CString},
    os::raw::{c_char, c_int},
    sync::OnceLock,
};

use serde_json::Value;
use tauri::AppHandle;

use crate::platform::{NativeNotificationDeliveryReport, NativeNotificationDeliveryStatus};

type NotificationClickCallback = extern "C" fn(*const c_char);

extern "C" {
    fn keyline_notifications_install(cb: NotificationClickCallback);
    fn keyline_notifications_request_permission();
    fn keyline_notifications_deliver(
        identifier: *const c_char,
        title: *const c_char,
        subtitle: *const c_char,
        body: *const c_char,
        target_json: *const c_char,
    );
    fn keyline_notifications_deliver_sync(
        identifier: *const c_char,
        title: *const c_char,
        subtitle: *const c_char,
        body: *const c_char,
        target_json: *const c_char,
        alert_style_out: *mut c_int,
        display_mirrored_out: *mut c_int,
        error_buf: *mut c_char,
        error_buf_len: usize,
    ) -> c_int;
}

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

extern "C" fn on_notification_click(raw_target: *const c_char) {
    let Some(app) = APP_HANDLE.get().cloned() else {
        return;
    };
    let target: Option<Value> = if raw_target.is_null() {
        None
    } else {
        unsafe { CStr::from_ptr(raw_target) }
            .to_str()
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = crate::launcher::open_workspace_from_notification(&handle, target);
    });
}

fn decode_delivery_status(code: c_int) -> NativeNotificationDeliveryStatus {
    match code {
        0 => NativeNotificationDeliveryStatus::Delivered,
        1 => NativeNotificationDeliveryStatus::BannersDisabled,
        2 => NativeNotificationDeliveryStatus::DeliveredQuietly,
        3 => NativeNotificationDeliveryStatus::Denied,
        4 => NativeNotificationDeliveryStatus::Unsupported,
        _ => NativeNotificationDeliveryStatus::Failed,
    }
}

fn decode_alert_style(code: c_int) -> &'static str {
    match code {
        0 => "none",
        1 => "banner",
        2 => "alert",
        _ => "unknown",
    }
}

pub fn setup_notifications(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
    unsafe {
        keyline_notifications_install(on_notification_click);
    }
}

pub fn request_notification_permission() {
    unsafe {
        keyline_notifications_request_permission();
    }
}

pub fn deliver_native_notification(
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target_json: Option<&str>,
) {
    let Ok(c_id) = CString::new(id) else { return };
    let Ok(c_title) = CString::new(title) else { return };
    let c_subtitle = subtitle.and_then(|s| CString::new(s).ok());
    let Ok(c_body) = CString::new(body) else { return };
    let c_target = target_json.and_then(|s| CString::new(s).ok());
    unsafe {
        keyline_notifications_deliver(
            c_id.as_ptr(),
            c_title.as_ptr(),
            c_subtitle.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            c_body.as_ptr(),
            c_target.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
        );
    }
}

pub fn deliver_native_notification_verified(
    id: &str,
    title: &str,
    subtitle: Option<&str>,
    body: &str,
    target_json: Option<&str>,
) -> NativeNotificationDeliveryReport {
    let Ok(c_id) = CString::new(id) else {
        return NativeNotificationDeliveryReport {
            status: NativeNotificationDeliveryStatus::Failed,
            alert_style: "unknown",
            display_mirrored: false,
            detail: Some(
                crate::i18n::tr(
                    "通知标识包含无效字符。",
                    "Notification identifier contains invalid characters.",
                )
                .into(),
            ),
        };
    };
    let Ok(c_title) = CString::new(title) else {
        return NativeNotificationDeliveryReport {
            status: NativeNotificationDeliveryStatus::Failed,
            alert_style: "unknown",
            display_mirrored: false,
            detail: Some(
                crate::i18n::tr(
                    "通知标题包含无效字符。",
                    "Notification title contains invalid characters.",
                )
                .into(),
            ),
        };
    };
    let c_subtitle = subtitle.and_then(|s| CString::new(s).ok());
    let Ok(c_body) = CString::new(body) else {
        return NativeNotificationDeliveryReport {
            status: NativeNotificationDeliveryStatus::Failed,
            alert_style: "unknown",
            display_mirrored: false,
            detail: Some(
                crate::i18n::tr(
                    "通知正文包含无效字符。",
                    "Notification body contains invalid characters.",
                )
                .into(),
            ),
        };
    };
    let c_target = target_json.and_then(|s| CString::new(s).ok());
    let mut alert_style_code: c_int = -1;
    let mut mirrored_code: c_int = 0;
    let mut error_buf = [0 as c_char; 512];

    let status_code = unsafe {
        keyline_notifications_deliver_sync(
            c_id.as_ptr(),
            c_title.as_ptr(),
            c_subtitle.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            c_body.as_ptr(),
            c_target.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            &mut alert_style_code,
            &mut mirrored_code,
            error_buf.as_mut_ptr(),
            error_buf.len(),
        )
    };

    let detail = unsafe { CStr::from_ptr(error_buf.as_ptr()) }
        .to_string_lossy()
        .trim()
        .to_owned();

    NativeNotificationDeliveryReport {
        status: decode_delivery_status(status_code),
        alert_style: decode_alert_style(alert_style_code),
        display_mirrored: mirrored_code != 0,
        detail: (!detail.is_empty()).then_some(detail),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_delivery_status_codes() {
        assert_eq!(
            decode_delivery_status(0),
            NativeNotificationDeliveryStatus::Delivered
        );
        assert_eq!(
            decode_delivery_status(1),
            NativeNotificationDeliveryStatus::BannersDisabled
        );
        assert_eq!(
            decode_delivery_status(2),
            NativeNotificationDeliveryStatus::DeliveredQuietly
        );
        assert_eq!(
            decode_delivery_status(3),
            NativeNotificationDeliveryStatus::Denied
        );
        assert_eq!(
            decode_delivery_status(4),
            NativeNotificationDeliveryStatus::Unsupported
        );
        assert_eq!(
            decode_delivery_status(5),
            NativeNotificationDeliveryStatus::Failed
        );
        assert_eq!(
            decode_delivery_status(99),
            NativeNotificationDeliveryStatus::Failed
        );
    }

    #[test]
    fn decodes_alert_style_codes() {
        assert_eq!(decode_alert_style(0), "none");
        assert_eq!(decode_alert_style(1), "banner");
        assert_eq!(decode_alert_style(2), "alert");
        assert_eq!(decode_alert_style(-1), "unknown");
    }
}
