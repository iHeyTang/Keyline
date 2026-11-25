use std::{cell::RefCell, ptr::NonNull};

use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSEvent, NSEventMask, NSEventModifierFlags, NSFloatingWindowLevel,
    NSNormalWindowLevel, NSWindow,
};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::launcher::pinned;

thread_local! {
    static SHORTCUT: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
}

const ANSI_GRAVE_KEY: u16 = 50;

fn native_window(window: &WebviewWindow, _: MainThreadMarker) -> Option<Retained<NSWindow>> {
    // The caller has a live WebviewWindow and is on the AppKit thread.
    unsafe { Retained::retain(window.ns_window().ok()?.cast::<NSWindow>()) }
}

fn visible_pins(app: &AppHandle, marker: MainThreadMarker) -> Vec<(Retained<NSWindow>, bool)> {
    pinned::window_preferences(app)
        .into_iter()
        .filter_map(|(label, topmost)| {
            let window = native_window(&app.get_webview_window(&label)?, marker)?;
            (window.isVisible() && !window.isMiniaturized()).then_some((window, topmost))
        })
        .collect()
}

pub(crate) fn sync_pinned_window_levels(app: &AppHandle, launcher_open: bool, keep_in_front: bool) {
    let Some(marker) = MainThreadMarker::new() else {
        return;
    };
    let application = NSApplication::sharedApplication(marker);
    let mut windows = visible_pins(app, marker);
    if windows.is_empty() {
        return;
    }
    let any_always_on_top = windows.iter().any(|(_, enabled)| *enabled);
    let key = application.keyWindow().filter(|_| application.isActive());
    let order = application.orderedWindows();
    windows.sort_by_key(|(window, _)| {
        order
            .iter()
            .position(|item| item.windowNumber() == window.windowNumber())
    });
    // Restack from back to front to preserve the relative order of existing pins.
    for (window, always_on_top) in windows.into_iter().rev() {
        let key_pin = key
            .as_ref()
            .is_some_and(|key| key.windowNumber() == window.windowNumber());
        let raised = always_on_top || launcher_open || (any_always_on_top && key_pin);
        let level = if raised {
            NSFloatingWindowLevel
        } else {
            NSNormalWindowLevel
        };
        if window.level() != level {
            window.setLevel(level);
            if keep_in_front && level == NSNormalWindowLevel && window.isOnActiveSpace() {
                // Keep this dismissal click from covering the pin, while allowing
                // ordinary window ordering on the following interaction.
                window.orderFrontRegardless();
            }
        }
    }
}

fn cycle_pins(app: &AppHandle, reverse: bool, marker: MainThreadMarker) -> bool {
    let application = NSApplication::sharedApplication(marker);
    let Some(key) = application.keyWindow() else {
        return false;
    };
    if application.modalWindow().is_some() || key.attachedSheet().is_some() {
        return false;
    }
    let mut windows = visible_pins(app, marker);
    windows.retain(|(window, _)| {
        window.isOnActiveSpace() && window.canBecomeKeyWindow() && window.attachedSheet().is_none()
    });
    windows.sort_by_key(|(window, _)| window.windowNumber());
    let current = windows
        .iter()
        .position(|(window, _)| window.windowNumber() == key.windowNumber());
    let from_launcher = app
        .get_webview_window("launcher")
        .and_then(|window| native_window(&window, marker))
        .is_some_and(|launcher| launcher.windowNumber() == key.windowNumber());
    let len = windows.len();
    let index = match (current, len, from_launcher, reverse) {
        (Some(index), 2.., _, false) => (index + 1) % len,
        (Some(index), 2.., _, true) => (index + len - 1) % len,
        (None, 1.., true, false) => 0,
        (None, 1.., true, true) => len - 1,
        _ => return false,
    };
    let target = &windows[index].0;
    // A focused Keyline pin can be read even if a topmost pin overlaps it.
    if windows.iter().any(|(_, enabled)| *enabled) && target.level() != NSFloatingWindowLevel {
        target.setLevel(NSFloatingWindowLevel);
    }
    target.makeKeyAndOrderFront(None);
    true
}

pub(crate) fn install_pinned_window_shortcut(app: &AppHandle) {
    let app = app.clone();
    let monitor = RcBlock::new(move |event: NonNull<NSEvent>| {
        let key = unsafe { event.as_ref() };
        let flags = key.modifierFlags().intersection(
            NSEventModifierFlags::Command
                | NSEventModifierFlags::Shift
                | NSEventModifierFlags::Control
                | NSEventModifierFlags::Option
                | NSEventModifierFlags::Function,
        );
        let reverse = flags.contains(NSEventModifierFlags::Shift);
        let shortcut = flags.difference(NSEventModifierFlags::Shift)
            == NSEventModifierFlags::Command
            // Some input methods produce a middle dot or full-width symbol on this key.
            && (key.keyCode() == ANSI_GRAVE_KEY
                || key.charactersByApplyingModifiers(NSEventModifierFlags::empty())
                    .is_some_and(|value| value.to_string() == "`"));
        if shortcut
            && MainThreadMarker::new().is_some_and(|marker| cycle_pins(&app, reverse, marker))
        {
            std::ptr::null_mut()
        } else {
            event.as_ptr()
        }
    });
    // A local monitor covers our WKWebViews and sandboxed plug-in frames.
    let token = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &monitor)
    };
    SHORTCUT.with_borrow_mut(|slot| *slot = token);
}

pub(crate) fn remove_pinned_window_shortcut() {
    if let Some(token) = SHORTCUT.with_borrow_mut(Option::take) {
        unsafe { NSEvent::removeMonitor(&token) };
    }
}
