#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(any(windows, test))]
mod bridge;
#[cfg(any(windows, test))]
mod engine;
#[cfg(windows)]
mod ui;

// NSIS only starts the standard wizard if the embedded guide failed to load.
const FALLBACK: u8 = 42;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use std::{path::PathBuf, process::ExitCode, time::Duration};

    let mut args = std::env::args_os().skip(1).map(PathBuf::from);
    let (Some(setup), Some(dir), None) = (args.next(), args.next(), args.next()) else {
        return ExitCode::FAILURE;
    };
    if !setup.is_absolute() || !dir.is_absolute() || dir.to_str().is_none() {
        return ExitCode::FAILURE;
    }
    let Ok(profile) = tempfile::Builder::new().prefix("KeylineSetup-").tempdir() else {
        return FALLBACK.into();
    };

    let exit = ui::run(&setup, &dir, profile.path()).unwrap_or(FALLBACK);
    // The WebView2 browser process can hold its files briefly after Close().
    // Retry only our private profile; TempDir also retries on drop.
    for delay in [50, 100, 200, 400, 800] {
        if std::fs::remove_dir_all(profile.path()).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(delay));
    }
    exit.into()
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    eprintln!("Keyline Setup requires Windows.");
    FALLBACK.into()
}
