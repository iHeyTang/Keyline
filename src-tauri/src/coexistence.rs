use std::{
    ffi::OsStr,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

use tauri::AppHandle;

pub(crate) const RELEASE_IDENTIFIER: &str = "dev.keyline.launcher";
pub(crate) const DEV_IDENTIFIER: &str = "dev.keyline.launcher.dev";

const ALLOW_DEBUG_RELEASE_ID_ENV: &str = "KEYLINE_ALLOW_DEBUG_RELEASE_ID";
const DISABLE_DEV_YIELD_ENV: &str = "KEYLINE_DEV_DISABLE_YIELD";
const POLL_INTERVAL_TICKS: usize = 10;
const POLL_TICK: Duration = Duration::from_millis(150);

static YIELDING: AtomicBool = AtomicBool::new(false);
static STOPPED: AtomicBool = AtomicBool::new(false);
static MONITOR_STARTED: AtomicBool = AtomicBool::new(false);

pub(crate) fn is_dev_identifier(identifier: &str) -> bool {
    identifier == DEV_IDENTIFIER
}

pub(crate) fn is_dev_app(app: &AppHandle) -> bool {
    is_dev_identifier(&app.config().identifier)
}

pub(crate) fn app_display_name(app: &AppHandle) -> &'static str {
    if is_dev_app(app) {
        "Keyline Dev"
    } else {
        "Keyline"
    }
}

pub(crate) fn allow_debug_release_id_from_env() -> bool {
    std::env::var_os(ALLOW_DEBUG_RELEASE_ID_ENV).as_deref() == Some(OsStr::new("1"))
}

fn disable_dev_yield_from_env() -> bool {
    std::env::var_os(DISABLE_DEV_YIELD_ENV).as_deref() == Some(OsStr::new("1"))
}

/// Prevent debug builds (`npm run tauri -- dev` without dev config) from accidentally
/// mounting the production bundle identifier (`dev.keyline.launcher`), which would collide
/// directly with the user's release SQLite database, keychain, and config files.
pub(crate) fn ensure_safe_runtime_identity(
    identifier: &str,
    is_debug_build: bool,
    allow_override: bool,
) -> Result<(), String> {
    if is_debug_build && identifier == RELEASE_IDENTIFIER && !allow_override {
        return Err(if crate::i18n::is_en() {
            format!(
                "Safety guardrail: Debug build is attempting to use the release bundle identifier `{RELEASE_IDENTIFIER}`, which would read and write the production data directory and keychain and cause conflicts.\n\
                 Please use `npm run dev:tauri` or `npm run dev:mac` instead (which automatically merges `src-tauri/tauri.dev-macos.conf.json` with isolated identifier `{DEV_IDENTIFIER}`).\n\
                 To override this safeguard intentionally, explicitly set `{ALLOW_DEBUG_RELEASE_ID_ENV}=1`."
            )
        } else {
            format!(
                "安全护栏：检测到 Debug 构建正尝试使用正式版标识 `{RELEASE_IDENTIFIER}`，这会直接读写正式版数据目录与钥匙串导致数据冲突。\n\
                 请改用 `npm run dev:tauri` 或 `npm run dev:mac`（自动叠加 `src-tauri/tauri.dev-macos.conf.json`，使用独立标识 `{DEV_IDENTIFIER}`）。\n\
                 如确需覆盖此保护，请显式设置环境变量 `{ALLOW_DEBUG_RELEASE_ID_ENV}=1`。"
            )
        });
    }
    Ok(())
}

pub(crate) fn is_yielding() -> bool {
    YIELDING.load(Ordering::Acquire)
}

#[cfg(target_os = "macos")]
fn release_app_running() -> bool {
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;

    autoreleasepool(|_| {
        let bundle_id = NSString::from_str(RELEASE_IDENTIFIER);
        let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);
        !running.is_empty()
    })
}

#[cfg(not(target_os = "macos"))]
fn release_app_running() -> bool {
    false
}

/// Evaluate initial coexistence yielding state before shortcuts, context gesture,
/// and clipboard monitors start so Keyline Dev never briefly steals active hooks
/// when the production Keyline app is already running.
pub(crate) fn initialize(app: &AppHandle) -> bool {
    STOPPED.store(false, Ordering::Release);
    if !is_dev_app(app) || disable_dev_yield_from_env() {
        YIELDING.store(false, Ordering::Release);
        return false;
    }
    let initial = release_app_running();
    YIELDING.store(initial, Ordering::Release);
    initial
}

pub(crate) fn start_monitor(app: &AppHandle) {
    if !is_dev_app(app) || disable_dev_yield_from_env() {
        return;
    }
    if MONITOR_STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let handle = app.clone();
    if thread::Builder::new()
        .name("keyline-coexistence-monitor".into())
        .spawn(move || {
            while !STOPPED.load(Ordering::Acquire) {
                for _ in 0..POLL_INTERVAL_TICKS {
                    if STOPPED.load(Ordering::Acquire) {
                        return;
                    }
                    thread::sleep(POLL_TICK);
                }
                let now_yielding = release_app_running();
                let previous = YIELDING.swap(now_yielding, Ordering::AcqRel);
                if previous != now_yielding {
                    crate::shortcut::sync_coexistence_yield(&handle, now_yielding);
                    crate::system_clipboard::sync_coexistence_yield(&handle, now_yielding);
                    crate::launcher::sync_coexistence_ui(&handle, now_yielding);
                }
            }
        })
        .is_err()
    {
        MONITOR_STARTED.store(false, Ordering::Release);
    }
}

pub(crate) fn shutdown() {
    STOPPED.store(true, Ordering::Release);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_debug_build_with_release_identifier_unless_overridden() {
        let blocked = ensure_safe_runtime_identity(RELEASE_IDENTIFIER, true, false);
        assert!(blocked.is_err());
        let message = blocked.unwrap_err();
        assert!(message.contains("dev:tauri"));
        assert!(message.contains(DEV_IDENTIFIER));

        assert!(ensure_safe_runtime_identity(RELEASE_IDENTIFIER, true, true).is_ok());
        assert!(ensure_safe_runtime_identity(RELEASE_IDENTIFIER, false, false).is_ok());
        assert!(ensure_safe_runtime_identity(DEV_IDENTIFIER, true, false).is_ok());
        assert!(ensure_safe_runtime_identity(DEV_IDENTIFIER, false, false).is_ok());
    }

    #[test]
    fn recognizes_dev_identifier_distinct_from_release() {
        assert!(is_dev_identifier(DEV_IDENTIFIER));
        assert!(!is_dev_identifier(RELEASE_IDENTIFIER));
        assert!(!is_dev_identifier("dev.keyline.other"));
    }
}
