use std::{
    cell::{Cell, RefCell},
    ptr::NonNull,
};

use block2::RcBlock;
use objc2::{rc::Retained, runtime::ProtocolObject, MainThreadMarker};
use objc2_app_kit::{
    NSAppearanceCustomization, NSColor, NSColorSpace, NSSystemColorsDidChangeNotification, NSWindow,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue};
use tauri::{AppHandle, Emitter, WebviewWindow};

use crate::platform::SystemColors;

thread_local! {
    static OBSERVER: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
        const { RefCell::new(None) };
}

pub fn observe_system_colors(app: &AppHandle) {
    stop_observing_system_colors();
    let app = app.clone();
    let notify = RcBlock::new(move |_: NonNull<NSNotification>| {
        let _ = app.emit("system-colors-changed", ());
    });
    // The block captures a thread-safe AppHandle and runs on the main operation queue.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSSystemColorsDidChangeNotification),
            None,
            Some(&NSOperationQueue::mainQueue()),
            &notify,
        )
    };
    OBSERVER.with_borrow_mut(move |token| *token = Some(observer));
}

pub fn stop_observing_system_colors() {
    OBSERVER.with_borrow_mut(|token| {
        if let Some(observer) = token.take() {
            // Remove the registration while its token is still retained.
            unsafe { NSNotificationCenter::defaultCenter().removeObserver(observer.as_ref()) };
        }
    });
}

pub fn read_system_colors(window: &WebviewWindow) -> Option<SystemColors> {
    let _main_thread = MainThreadMarker::new()?;
    let pointer = window.ns_window().ok()?;
    // The webview window retains its NSWindow for the duration of this main-thread read.
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    let appearance = window.effectiveAppearance();
    let colors = Cell::new(None);
    let resolve = RcBlock::new(|| colors.set(resolve_system_colors()));
    appearance.performAsCurrentDrawingAppearance(&resolve);
    colors.take()
}

fn resolve_system_colors() -> Option<SystemColors> {
    let space = NSColorSpace::sRGBColorSpace();
    Some(SystemColors {
        accent: css_rgb(&NSColor::controlAccentColor(), &space)?,
        selection: css_rgb(&NSColor::selectedContentBackgroundColor(), &space)?,
        selection_text: css_rgb(&NSColor::alternateSelectedControlTextColor(), &space)?,
    })
}

fn css_rgb(color: &NSColor, space: &NSColorSpace) -> Option<String> {
    let color = color.colorUsingColorSpace(space)?;
    let components = [
        color.redComponent(),
        color.greenComponent(),
        color.blueComponent(),
    ];
    if !components.iter().all(|component| component.is_finite()) {
        return None;
    }
    let [red, green, blue] =
        components.map(|component| (component.clamp(0.0, 1.0) * 255.0).round() as u8);
    Some(format!("#{red:02x}{green:02x}{blue:02x}"))
}

/// AppKit owns one sampling session across all windows.
pub fn sample_screen_color(done: impl FnOnce(Result<Option<String>, String>) + 'static) {
    thread_local! { static ACTIVE: Cell<bool> = const { Cell::new(false) }; }
    if ACTIVE.with(|active| active.replace(true)) {
        done(Err(crate::i18n::tr(
            "屏幕取色已在进行中。",
            "Screen color sampling is already in progress.",
        )
        .into()));
        return;
    }
    let done = RefCell::new(Some(done));
    let handler = RcBlock::new(move |color: *mut NSColor| {
        if let Some(done) = done.take() {
            ACTIVE.with(|active| active.set(false));
            // AppKit provides a live NSColor during this callback, or nil on Escape.
            let result = unsafe { color.as_ref() }
                .map(|color| {
                    css_rgb(color, &NSColorSpace::sRGBColorSpace()).ok_or_else(|| {
                        crate::i18n::tr(
                            "无法将颜色转换为 sRGB。",
                            "Unable to convert color to sRGB.",
                        )
                        .into()
                    })
                })
                .transpose();
            done(result);
        }
    });
    // AppKit retains the sampler and its block until selection or cancellation.
    unsafe { objc2_app_kit::NSColorSampler::new().showSamplerWithSelectionHandler(&handler) };
}
