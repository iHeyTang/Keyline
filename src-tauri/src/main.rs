#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod autostart;
mod browser;
mod browser_favicons;
mod browser_import;
mod coexistence;
mod context;
mod credentials;
mod file_dialogs;
mod html_preview;
mod i18n;
mod launcher;
mod ota;
mod permissions;
mod platform;
mod qr_decode;
mod table_ocr;
mod records;
mod session_lifecycle;
mod shortcut;
mod system_clipboard;
mod updater;
mod video_poster;

fn main() {
    launcher::run();
}
