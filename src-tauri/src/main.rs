#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod ai;
mod command_preferences;
mod context;
mod extensions;
mod launcher;
mod node_service;
mod permissions;
mod platform;
mod raycast;
mod shortcut;
mod system_clipboard;

fn main() {
    launcher::run();
}
