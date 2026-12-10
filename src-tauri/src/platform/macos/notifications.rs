use std::{
    ffi::{CStr, CString},
    os::raw::c_char,
    sync::OnceLock,
};

use serde_json::Value;
use tauri::AppHandle;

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
