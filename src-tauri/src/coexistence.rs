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

/// Claim this user's bundle before Tauri creates windows or writes session state.
/// The open file owns the lock. Never unlink it: another launch could otherwise
/// lock a different inode while the original process is still shutting down.
#[cfg(target_os = "macos")]
pub(crate) fn claim_launcher(identifier: &str) -> std::io::Result<Option<std::fs::File>> {
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| std::io::Error::other("Cannot locate the user's home directory"))?;
    claim_launcher_in(&home.join("Library/Application Support"), identifier)
}

#[cfg(target_os = "macos")]
fn claim_launcher_in(
    support: &std::path::Path,
    identifier: &str,
) -> std::io::Result<Option<std::fs::File>> {
    use std::os::unix::{
        fs::{DirBuilderExt, OpenOptionsExt},
        io::AsRawFd,
    };

    let dir = support.join(identifier);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(dir.join("launcher.lock"))?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("Invalid launcher lock file"));
    }
    loop {
        // SAFETY: file owns this live descriptor throughout the system call.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(Some(file));
        }
        let error = std::io::Error::last_os_error();
        match error.kind() {
            std::io::ErrorKind::WouldBlock => return Ok(None),
            std::io::ErrorKind::Interrupted => continue,
            _ => return Err(error),
        }
    }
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
/// start so Keyline Dev never briefly steals active hooks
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

    #[cfg(target_os = "macos")]
    #[test]
    fn launcher_lock_has_one_winner_and_releases_with_its_owner() {
        let support = tempfile::tempdir().unwrap();
        let start = std::sync::Barrier::new(2);
        let claim = || {
            start.wait();
            claim_launcher_in(support.path(), DEV_IDENTIFIER).unwrap()
        };
        let (first, second) = std::thread::scope(|threads| {
            let other = threads.spawn(&claim);
            (claim(), other.join().unwrap())
        });
        assert_ne!(first.is_some(), second.is_some());
        let owner = first.or(second).unwrap();
        assert!(claim_launcher_in(support.path(), DEV_IDENTIFIER)
            .unwrap()
            .is_none());
        assert!(claim_launcher_in(support.path(), RELEASE_IDENTIFIER)
            .unwrap()
            .is_some());
        let other_user = tempfile::tempdir().unwrap();
        assert!(claim_launcher_in(other_user.path(), DEV_IDENTIFIER)
            .unwrap()
            .is_some());
        drop(owner);
        assert!(claim_launcher_in(support.path(), DEV_IDENTIFIER)
            .unwrap()
            .is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launcher_lock_does_not_treat_io_errors_as_another_instance() {
        let support = tempfile::tempdir().unwrap();
        let dir = support.path().join(DEV_IDENTIFIER);
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink("missing", dir.join("launcher.lock")).unwrap();
        assert!(claim_launcher_in(support.path(), DEV_IDENTIFIER).is_err());
        assert!(!dir.join("missing").exists());
    }

    #[test]
    fn recognizes_dev_identifier_distinct_from_release() {
        assert!(is_dev_identifier(DEV_IDENTIFIER));
        assert!(!is_dev_identifier(RELEASE_IDENTIFIER));
        assert!(!is_dev_identifier("dev.keyline.other"));
    }
}
