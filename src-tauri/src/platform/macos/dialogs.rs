use std::sync::mpsc;

use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSApplication, NSAutoresizingMaskOptions, NSColor, NSView,
    NSWindow,
};
use objc2_foundation::NSString;
use tauri::WebviewWindow;

use super::PanelAppearance;

fn open_error() -> &'static str {
    crate::i18n::tr("无法打开系统对话框。", "Unable to open system dialog.")
}

// A sheet dims the full NSWindow, including the transparent area used for its
// shadow. Present the native dialog app-modally and dim only the visible panel.
fn show_panel_modal<T>(
    window: &WebviewWindow,
    present: impl FnOnce(MainThreadMarker) -> T,
) -> Result<T, String> {
    let marker = MainThreadMarker::new().ok_or_else(open_error)?;
    let pointer = window.ns_window().map_err(|_| open_error())?;
    // The caller owns this window and is running on the AppKit thread.
    let native = unsafe { &*pointer.cast::<NSWindow>() };
    let shell = native.contentView().ok_or_else(open_error)?;
    let appearance = PanelAppearance::new(window.label());
    let dimmer = NSView::initWithFrame(
        NSView::alloc(marker),
        appearance.glass_frame(shell.bounds()),
    );
    dimmer.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    dimmer.setWantsLayer(true);
    if let Some(layer) = dimmer.layer() {
        let tint = NSColor::blackColor().colorWithAlphaComponent(0.22);
        layer.setBackgroundColor(Some(&tint.CGColor()));
        layer.setCornerRadius(appearance.radius);
    }
    shell.addSubview(&dimmer);
    let was_key = native.isKeyWindow();
    let result = present(marker);
    dimmer.removeFromSuperview();
    if was_key
        && native.isVisible()
        && NSApplication::sharedApplication(marker).isActive()
        && !native.isKeyWindow()
    {
        native.makeKeyAndOrderFront(None);
    }
    Ok(result)
}

pub(crate) fn run_panel_modal<T: Send + 'static>(
    window: &WebviewWindow,
    present: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (sender, result) = mpsc::sync_channel(1);
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = sender.send(show_panel_modal(&owner, |_| present()));
        })
        .map_err(|_| open_error())?;
    result.recv().map_err(|_| open_error())?
}

#[allow(dead_code)]
pub(crate) fn panel_confirm(
    window: &WebviewWindow,
    title: String,
    message: String,
    button: String,
    done: impl FnOnce(Result<bool, String>) + Send + 'static,
) -> Result<(), String> {
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            done(show_panel_modal(&owner, |marker| {
                let alert = NSAlert::new(marker);
                alert.setMessageText(&NSString::from_str(&title));
                alert.setInformativeText(&NSString::from_str(&message));
                alert.addButtonWithTitle(&NSString::from_str(&button));
                let cancel =
                    alert.addButtonWithTitle(&NSString::from_str(crate::i18n::tr("取消", "Cancel")));
                cancel.setKeyEquivalent(&NSString::from_str("\u{1b}"));
                alert.runModal() == NSAlertFirstButtonReturn
            }))
        })
        .map_err(|_| open_error().into())
}
