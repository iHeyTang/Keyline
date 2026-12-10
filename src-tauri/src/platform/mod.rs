#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::*;

use std::path::PathBuf;

pub const CONTEXT_SHADOW_INSET: f64 = if cfg!(target_os = "macos") { 32.0 } else { 0.0 };
pub const LAUNCHER_SHADOW_INSET: f64 = if cfg!(target_os = "macos") { 60.0 } else { 0.0 };

pub struct AppEntry {
    pub name: String,
    pub alias: String,
    pub location: String,
    pub icon: Option<String>,
    pub target: PathBuf,
}

#[derive(Clone, Copy, Debug)]
pub struct ScreenRect {
    pub display_id: u32,
    pub quartz_x: f64,
    pub quartz_y: f64,
    pub cocoa_x: f64,
    pub cocoa_y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemColors {
    pub accent: String,
    pub selection: String,
    pub selection_text: String,
}

pub(crate) fn entries_under(root: &std::path::Path, extension: &str, depth: u8) -> Vec<PathBuf> {
    let Ok(entries) = root.read_dir() else {
        return Vec::new();
    };

    let mut found = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        {
            found.push(path);
        } else if depth > 0 && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            found.extend(entries_under(&path, extension, depth - 1));
        }
    }
    found
}
