use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};

use objc2::{
    define_class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::AnyClass,
    sel, AnyThread, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSAnimatablePropertyContainer, NSAnimationContext, NSApplication, NSBackingStoreType,
    NSApplicationActivationOptions, NSAutoresizingMaskOptions, NSBitmapImageFileType,
    NSBitmapImageRep, NSColor, NSEvent, NSGlassEffectView, NSGlassEffectViewStyle,
    NSGraphicsContext, NSRunningApplication, NSScreen, NSView, NSViewLayerContentsRedrawPolicy,
    NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView,
    NSWindow, NSWindowCollectionBehavior, NSWindowOrderingMode, NSWindowStyleMask, NSWorkspace,
};
use objc2_foundation::{
    NSBundle, NSDataBase64EncodingOptions, NSDictionary, NSFileManager, NSObjectProtocol, NSPoint,
    NSRect, NSSize, NSString, NSURL,
};
use tauri::{Emitter, Manager};

use objc2_core_graphics::{CGBlendMode, CGContext, CGPath};
use objc2_quartz_core::CAMediaTimingFunction;

use super::{AppEntry, ScreenRect, CONTEXT_SHADOW_INSET, LAUNCHER_SHADOW_INSET};

mod dialogs;
mod notifications;
mod pinned_windows;
mod speech;
mod system_colors;
pub(crate) use dialogs::run_panel_modal;
pub(crate) use speech::{start_voice_dictation, stop_voice_dictation};
pub(crate) use notifications::{
    deliver_native_notification, deliver_native_notification_verified,
    request_notification_permission, setup_notifications,
};
pub(crate) use pinned_windows::{install_pinned_window_shortcut, remove_pinned_window_shortcut, sync_pinned_window_levels};
pub use system_colors::{
    observe_system_colors, read_system_colors, sample_screen_color, stop_observing_system_colors,
};

pub type FocusAnchor = i32;

#[derive(Clone, Copy)]
struct PanelAppearance {
    inset: f64,
    radius: f64,
    ambient_blur: f64,
}

impl PanelAppearance {
    fn new(label: &str) -> Self {
        if label == "context" {
            Self {
                inset: CONTEXT_SHADOW_INSET,
                radius: 20.0,
                ambient_blur: 15.0,
            }
        } else if label == "launcher" {
            Self {
                inset: LAUNCHER_SHADOW_INSET,
                radius: 18.0,
                ambient_blur: 24.0,
            }
        } else if crate::launcher::pinned::is_pinned_shot_label(label) {
            Self {
                inset: 0.0,
                radius: 10.0,
                ambient_blur: 20.0,
            }
        } else {
            Self {
                // Standalone windows (pinned tools, workspace, settings) use the full native
                // macOS frame and native drop shadow with no transparent shadow gutter.
                inset: 0.0,
                radius: 0.0,
                ambient_blur: 27.0,
            }
        }
    }

    fn glass_frame(self, bounds: NSRect) -> NSRect {
        NSRect::new(
            NSPoint::new(self.inset, self.inset),
            NSSize::new(
                bounds.size.width - 2.0 * self.inset,
                bounds.size.height - 2.0 * self.inset,
            ),
        )
    }
}

define_class!(
    // The shadow view adds plain Rust layout values to NSView.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[ivars = PanelAppearance]
    #[name = "KeylinePanelShadow"]
    struct PanelShadow;

    impl PanelShadow {
        #[unsafe(method(drawRect:))]
        fn draw_shadow(&self, _: NSRect) {
            let Some(graphics) = NSGraphicsContext::currentContext() else { return; };
            let cg_context = graphics.CGContext();
            let context = Some(&*cg_context);
            // Quartz shadow offsets and blur are independent of the current transform.
            let scale = CGContext::convert_size_to_device_space(context, NSSize::new(1.0, 1.0)).width.abs().max(1.0);
            let bounds = self.bounds();
            let PanelAppearance { inset, radius, ambient_blur } = *self.ivars();
            let fill = NSRect::new(
                NSPoint::new(inset, inset),
                NSSize::new(bounds.size.width - 2.0 * inset, bounds.size.height - 2.0 * inset),
            );
            // Keep the opaque silhouette inside the cutout by more than a device pixel.
            // Drawing and clearing the same antialiased edge would leave a dark fringe.
            let clearance = 1.5 / scale;
            let silhouette = NSRect::new(
                NSPoint::new(inset + clearance, inset + clearance),
                NSSize::new(fill.size.width - 2.0 * clearance, fill.size.height - 2.0 * clearance),
            );
            let silhouette_radius = radius - clearance;
            let source = unsafe {
                CGPath::with_rounded_rect(silhouette, silhouette_radius, silhouette_radius, std::ptr::null())
            };
            let cutout = unsafe { CGPath::with_rounded_rect(fill, radius, radius, std::ptr::null()) };
            CGContext::save_g_state(context);
            CGContext::set_rgb_fill_color(context, 0.0, 0.0, 0.0, 1.0);
            let color = NSColor::blackColor().colorWithAlphaComponent(0.11);
            CGContext::set_shadow_with_color(
                context,
                NSSize::new(0.0, -3.0 * scale),
                ambient_blur * scale,
                Some(&color.CGColor()),
            );
            CGContext::add_path(context, Some(&source));
            CGContext::fill_path(context);
            // Clear the silhouette so the glass samples the original backdrop.
            CGContext::set_shadow_with_color(context, NSSize::new(0.0, 0.0), 0.0, None);
            CGContext::set_blend_mode(context, CGBlendMode::Clear);
            CGContext::add_path(context, Some(&cutout));
            CGContext::fill_path(context);
            CGContext::restore_g_state(context);
        }
    }
);

fn panel_shadow_window(window: &NSWindow) -> Option<Retained<NSWindow>> {
    window.childWindows()?.iter().find(|child| {
        child.contentView().is_some_and(|view| view.isKindOfClass(PanelShadow::class()))
    })
}

fn attach_panel_shadow(
    window: &NSWindow,
    marker: MainThreadMarker,
    appearance: PanelAppearance,
    bounds: NSRect,
) {
    // Keep actual shadow pixels out of the panel's mouse-down hit region.
    unsafe {
        let shadow: Retained<PanelShadow> = msg_send![super(PanelShadow::alloc(marker).set_ivars(appearance)), initWithFrame: bounds];
        shadow.setWantsLayer(true);
        shadow.setLayerContentsRedrawPolicy(NSViewLayerContentsRedrawPolicy::DuringViewResize);
        let child = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(marker),
            window.frame(),
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        );
        child.setReleasedWhenClosed(false);
        child.setOpaque(false);
        child.setBackgroundColor(Some(&NSColor::clearColor()));
        child.setHasShadow(false);
        child.setIgnoresMouseEvents(true);
        child.setExcludedFromWindowsMenu(true);
        child.setLevel(window.level());
        child.setCollectionBehavior(window.collectionBehavior() | NSWindowCollectionBehavior::IgnoresCycle);
        child.setContentView(Some(&shadow));
        window.addChildWindow_ordered(&child, NSWindowOrderingMode::Below);
    }
}

pub fn configure_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let window_label = window.label();
    if crate::launcher::pinned::is_pinned_tool_label(window_label) {
        let pointer = window.ns_window()?;
        // Standalone tool windows use TitleBarStyle::Overlay with native macOS traffic lights,
        // crisp system drop shadow, and an opaque surface so they stand out cleanly above other
        // windows without replacing contentView.
        unsafe {
            let ns_window = &*pointer.cast::<NSWindow>();
            let mut behavior =
                ns_window.collectionBehavior() | NSWindowCollectionBehavior::FullScreenAuxiliary;
            behavior.remove(NSWindowCollectionBehavior::Transient);
            ns_window.setCollectionBehavior(behavior);
            ns_window.setHidesOnDeactivate(false);
            ns_window.setBackgroundColor(Some(&NSColor::textBackgroundColor()));
            ns_window.setOpaque(true);
            ns_window.setHasShadow(true);
        }
        return Ok(());
    }
    let appearance = PanelAppearance::new(window_label);
    let radius = appearance.radius;
    let pointer = window.ns_window()?;
    // The Tauri setup callback runs on the main thread and owns this NSWindow.
    unsafe {
        let window = &*pointer.cast::<NSWindow>();
        let mut behavior =
            window.collectionBehavior() | NSWindowCollectionBehavior::FullScreenAuxiliary;
        if crate::launcher::pinned::is_pinned_label(window_label) {
            // Keep a pinned panel in place when Show Desktop moves other windows aside.
            behavior.remove(
                NSWindowCollectionBehavior::Managed | NSWindowCollectionBehavior::Transient,
            );
            behavior.insert(NSWindowCollectionBehavior::Stationary);
            window.setHidesOnDeactivate(false);
        } else if matches!(window_label, "launcher" | "context") {
            // Treat quick-dispatch and context overlays as transient auxiliary panels so
            // they stay out of the Window menu, Dock window list, and Mission Control.
            behavior.remove(NSWindowCollectionBehavior::Managed);
            behavior.insert(
                NSWindowCollectionBehavior::Transient | NSWindowCollectionBehavior::IgnoresCycle,
            );
            window.setExcludedFromWindowsMenu(true);
            if window_label == "context" {
                window.setAcceptsMouseMovedEvents(true);
            }
        }
        let is_pinned_shot = crate::launcher::pinned::is_pinned_shot_label(window_label);
        window.setCollectionBehavior(behavior);
        window.setOpaque(false);
        window.setBackgroundColor(Some(&NSColor::clearColor()));
        // AppKit's shadow also strokes a dark rim around transparent glass panels,
        // whereas borderless floating screenshot pins benefit from a crisp native drop shadow.
        window.setHasShadow(is_pinned_shot);

        let Some(content) = window.contentView() else {
            return Ok(());
        };
        let marker = MainThreadMarker::new().expect("window setup must run on the main thread");
        let shell_frame = content.bounds();
        let frame = appearance.glass_frame(shell_frame);
        content.setFrame(NSRect::new(NSPoint::new(0.0, 0.0), frame.size));

        let shell = NSView::initWithFrame(NSView::alloc(marker), shell_frame);
        shell.setAutoresizesSubviews(true);
        let resizing = NSAutoresizingMaskOptions::ViewWidthSizable
            | NSAutoresizingMaskOptions::ViewHeightSizable;
        window.setContentView(Some(&shell));
        if appearance.inset > 0.0 {
            attach_panel_shadow(window, marker, appearance, shell_frame);
        }
        content.setAutoresizingMask(resizing);
        content.setWantsLayer(true);
        if let Some(layer) = content.layer() {
            layer.setCornerRadius(radius);
            layer.setMasksToBounds(true);
        }

        if window_label == "launcher" || is_pinned_shot {
            // Launcher and pinned screenshots render directly without behind-window glass,
            // keeping pixel-exact imagery and clean user-controlled opacity on pinned shots.
            content.setFrame(frame);
            shell.addSubview(&content);
        } else if desktop_material() == "liquid-glass" {
            let glass = NSGlassEffectView::initWithFrame(NSGlassEffectView::alloc(marker), frame);
            glass.setStyle(NSGlassEffectViewStyle::Regular);
            glass.setCornerRadius(radius);
            glass.setAutoresizingMask(resizing);
            glass.setWantsLayer(true);
            if let Some(layer) = glass.layer() {
                layer.setCornerRadius(radius);
                layer.setMasksToBounds(true);
            }
            shell.addSubview(&glass);
            glass.setContentView(Some(&content));
        } else {
            let glass = NSVisualEffectView::initWithFrame(NSVisualEffectView::alloc(marker), frame);
            glass.setMaterial(NSVisualEffectMaterial::Popover);
            glass.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
            glass.setState(NSVisualEffectState::Active);
            glass.setAutoresizingMask(resizing);
            glass.setWantsLayer(true);
            if let Some(layer) = glass.layer() {
                layer.setCornerRadius(radius);
                layer.setMasksToBounds(true);
            }
            shell.addSubview(&glass);
            glass.addSubview(&content);
        }
    }
    Ok(())
}

pub fn desktop_material() -> &'static str {
    if AnyClass::get(c"NSGlassEffectView").is_some() {
        "liquid-glass"
    } else {
        "vibrancy"
    }
}

#[allow(dead_code)]
pub fn configure_management_sidebar(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let marker = MainThreadMarker::new().expect("window setup must run on the main thread");
    let pointer = window.ns_window()?;
    // The native frame matches the transparent sidebar in settings.css in logical points.
    const INSET: f64 = 8.0;
    const WIDTH: f64 = 200.0;
    const RADIUS: f64 = 21.0;
    // The caller owns the NSWindow on the main thread.
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    let Some(content) = window.contentView() else {
        return Err(std::io::Error::other("management window has no content view").into());
    };
    window.setBackgroundColor(Some(&NSColor::textBackgroundColor()));
    window.setOpaque(true);
    content.setAutoresizesSubviews(true);
    let frame = NSRect::new(
        NSPoint::new(INSET, INSET),
        NSSize::new(WIDTH, (content.bounds().size.height - INSET * 2.0).max(0.0)),
    );
    let resizing = NSAutoresizingMaskOptions::ViewHeightSizable;

    // Leave the webview and the system title bar in their original view hierarchy.
    if desktop_material() == "liquid-glass" {
        let glass = NSGlassEffectView::initWithFrame(NSGlassEffectView::alloc(marker), frame);
        glass.setStyle(NSGlassEffectViewStyle::Regular);
        glass.setCornerRadius(RADIUS);
        glass.setAutoresizingMask(resizing);
        content.addSubview_positioned_relativeTo(&glass, NSWindowOrderingMode::Below, None);
    } else {
        let glass = NSVisualEffectView::initWithFrame(NSVisualEffectView::alloc(marker), frame);
        glass.setMaterial(NSVisualEffectMaterial::Sidebar);
        glass.setBlendingMode(NSVisualEffectBlendingMode::WithinWindow);
        glass.setAutoresizingMask(resizing);
        glass.setWantsLayer(true);
        if let Some(layer) = glass.layer() {
            layer.setCornerRadius(RADIUS);
            layer.setMasksToBounds(true);
        }
        content.addSubview_positioned_relativeTo(&glass, NSWindowOrderingMode::Below, None);
    }
    Ok(())
}

pub fn configure_workspace_glass(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _marker = MainThreadMarker::new().expect("window setup must run on the main thread");
    let pointer = window.ns_window()?;
    // Keep the main workspace window strictly opaque so its chrome stays clean
    // and consistent regardless of what wallpaper or window sits behind it.
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    window.setBackgroundColor(Some(&NSColor::textBackgroundColor()));
    window.setOpaque(true);
    Ok(())
}

pub fn configure_desktop_pet_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _marker = MainThreadMarker::new().expect("window setup must run on the main thread");
    let pointer = window.ns_window()?;
    unsafe {
        let window = &*pointer.cast::<NSWindow>();
        let mut behavior = window.collectionBehavior()
            | NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle;
        behavior.remove(
            NSWindowCollectionBehavior::Managed | NSWindowCollectionBehavior::Transient,
        );
        window.setCollectionBehavior(behavior);
        window.setOpaque(false);
        window.setBackgroundColor(Some(&NSColor::clearColor()));
        window.setHasShadow(false);
        window.setHidesOnDeactivate(false);
        window.setExcludedFromWindowsMenu(true);
    }
    Ok(())
}

pub fn set_desktop_pet_hit_rects(
    _window: &tauri::WebviewWindow,
    _rects: Vec<(f64, f64, f64, f64)>,
) -> tauri::Result<()> {
    Ok(())
}

pub fn sync_window_theme_chrome(_window: &tauri::WebviewWindow, _theme: Option<tauri::Theme>) {}

pub fn set_desktop_pet_frame_atomic(
    window: &tauri::WebviewWindow,
    dx_logical: f64,
    dy_top_down_logical: f64,
    next_w_logical: f64,
    next_h_logical: f64,
) -> tauri::Result<()> {
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe {
            let ns_window = &*pointer.cast::<NSWindow>();
            let old_frame = ns_window.frame();
            let old_top = old_frame.origin.y + old_frame.size.height;
            let new_origin_x = old_frame.origin.x + dx_logical;
            let new_top = old_top - dy_top_down_logical;
            let new_origin_y = new_top - next_h_logical;
            let new_frame = NSRect::new(
                NSPoint::new(new_origin_x, new_origin_y),
                NSSize::new(next_w_logical, next_h_logical),
            );
            ns_window.setFrame_display(new_frame, true);
        }
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or(Ok(()))
    }
}

static ISLAND_APP_HANDLE: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

extern "C" fn on_island_hover_changed(inside: std::os::raw::c_int) {
    if let Some(app) = ISLAND_APP_HANDLE.get() {
        let _ = app.emit_to(
            crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
            "dynamic-island-hover",
            serde_json::json!({ "inside": inside != 0 }),
        );
    }
}

extern "C" fn on_island_pointer_moved(inside: std::os::raw::c_int, x: f64, y: f64) {
    if let Some(app) = ISLAND_APP_HANDLE.get() {
        let _ = app.emit_to(
            crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
            "dynamic-island-pointer",
            serde_json::json!({ "inside": inside != 0, "x": x, "y": y }),
        );
    }
}

extern "C" fn on_island_outside_click() {
    if let Some(app) = ISLAND_APP_HANDLE.get() {
        let _ = app.emit_to(
            crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
            "dynamic-island-outside-click",
            (),
        );
    }
}

extern "C" fn on_island_click_expand() {
    if let Some(app) = ISLAND_APP_HANDLE.get() {
        let _ = app.emit_to(
            crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
            "dynamic-island-click-expand",
            (),
        );
    }
}

extern "C" fn on_island_hover_expand() {
    if let Some(app) = ISLAND_APP_HANDLE.get() {
        let _ = app.emit_to(
            crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
            "dynamic-island-hover-expand",
            (),
        );
    }
}

extern "C" fn on_island_screen_changed(follow_cursor: std::os::raw::c_int) {
    if let Some(app) = ISLAND_APP_HANDLE.get() {
        let metrics = read_island_metrics_on_main(follow_cursor != 0);
        let _ = app.emit_to(
            crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
            "dynamic-island-metrics",
            metrics,
        );
    }
}

pub fn configure_dynamic_island_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _ = ISLAND_APP_HANDLE.set(window.app_handle().clone());
    let apply = |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe {
            keyline_island_set_callbacks(
                on_island_hover_changed,
                on_island_pointer_moved,
                on_island_outside_click,
                on_island_click_expand,
                on_island_hover_expand,
                on_island_screen_changed,
            );
            keyline_island_configure_window(pointer.cast());
        }
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or(Ok(()))
    }
}

pub fn set_dynamic_island_hit_rect(
    window: &tauri::WebviewWindow,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    expanded: bool,
) -> tauri::Result<()> {
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe {
            keyline_island_set_hit_rect(
                pointer.cast(),
                x,
                y,
                w,
                h,
                if expanded { 1 } else { 0 },
            );
        }
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or(Ok(()))
    }
}

pub fn set_dynamic_island_pointer_cursor(
    window: &tauri::WebviewWindow,
    interactive: bool,
) -> tauri::Result<()> {
    let flag = if interactive { 1 } else { 0 };
    if MainThreadMarker::new().is_some() {
        unsafe { keyline_island_set_pointer_cursor(flag) };
        return Ok(());
    }
    window.run_on_main_thread(move || unsafe {
        keyline_island_set_pointer_cursor(flag);
    })
}

pub fn set_dynamic_island_follow_cursor(
    window: &tauri::WebviewWindow,
    follow_cursor: bool,
) -> tauri::Result<()> {
    let flag = if follow_cursor { 1 } else { 0 };
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe { keyline_island_set_follow_cursor(pointer.cast(), flag) };
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = apply(&win);
        })
    }
}

pub fn set_dynamic_island_hover_config(
    window: &tauri::WebviewWindow,
    hover_to_expand: bool,
    hover_delay_ms: u32,
) -> tauri::Result<()> {
    let enabled = if hover_to_expand { 1 } else { 0 };
    let delay = hover_delay_ms as std::os::raw::c_int;
    if MainThreadMarker::new().is_some() {
        unsafe { keyline_island_set_hover_config(enabled, delay) };
        return Ok(());
    }
    window.run_on_main_thread(move || unsafe {
        keyline_island_set_hover_config(enabled, delay);
    })
}

pub fn set_dynamic_island_enabled(
    window: &tauri::WebviewWindow,
    enabled: bool,
    initial_boot: bool,
) -> tauri::Result<()> {
    let en_flag = if enabled { 1 } else { 0 };
    let boot_flag = if initial_boot { 1 } else { 0 };
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe { keyline_island_set_enabled(pointer.cast(), en_flag, boot_flag) };
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or(Ok(()))
    }
}

pub fn set_dynamic_island_stage_active(
    window: &tauri::WebviewWindow,
    mode: i32,
) -> tauri::Result<()> {
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe { keyline_island_set_stage_active(pointer.cast(), mode) };
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or(Ok(()))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn morph_dynamic_island_stage(
    window: &tauri::WebviewWindow,
    mode: i32,
    width: f64,
    height: f64,
    ear_radius: f64,
    bottom_radius: f64,
    animated: bool,
) -> tauri::Result<()> {
    let anim_flag = if animated { 1 } else { 0 };
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<()> {
        let pointer = win.ns_window()?;
        unsafe {
            keyline_island_morph_stage(
                pointer.cast(),
                mode,
                width,
                height,
                ear_radius,
                bottom_radius,
                anim_flag,
            );
        }
        Ok(())
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or(Ok(()))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn sync_dynamic_island_pill(
    window: &tauri::WebviewWindow,
    pill_width: f64,
    bar_height: f64,
    expanded_width: f64,
    expanded_height: f64,
    left_tone: i32,
    left_text: String,
    right_tone: i32,
    right_icon_key: String,
    right_icon_png: Vec<u8>,
    right_label: String,
    right_text: String,
    right_percent: f64,
) -> tauri::Result<()> {
    let apply = move || {
        let left_c = std::ffi::CString::new(left_text.replace('\0', "")).unwrap_or_default();
        let right_icon_key_c =
            std::ffi::CString::new(right_icon_key.replace('\0', "")).unwrap_or_default();
        let right_label_c = std::ffi::CString::new(right_label.replace('\0', "")).unwrap_or_default();
        let right_c = std::ffi::CString::new(right_text.replace('\0', "")).unwrap_or_default();
        let png_ptr = if right_icon_png.is_empty() {
            std::ptr::null()
        } else {
            right_icon_png.as_ptr()
        };
        let png_len = right_icon_png.len();
        unsafe {
            keyline_island_sync_pill(
                pill_width,
                bar_height,
                expanded_width,
                expanded_height,
                left_tone,
                left_c.as_ptr(),
                right_tone,
                right_icon_key_c.as_ptr(),
                png_ptr,
                png_len,
                right_label_c.as_ptr(),
                right_c.as_ptr(),
                right_percent,
            );
        }
    };
    if MainThreadMarker::new().is_some() {
        apply();
        Ok(())
    } else {
        window.run_on_main_thread(apply)
    }
}

fn read_island_metrics_on_main(follow_cursor: bool) -> super::IslandScreenMetrics {
    let mut sx = 0.0f64;
    let mut sy = 0.0f64;
    let mut sw = 1440.0f64;
    let mut sh = 900.0f64;
    let mut menu_bar_h = 28.0f64;
    let mut notch_w = 0.0f64;
    let mut notch_h = 28.0f64;
    let mut scale = 2.0f64;
    let mut has_notch = 0i32;
    let ok = unsafe {
        keyline_island_screen_metrics(
            if follow_cursor { 1 } else { 0 },
            &mut sx,
            &mut sy,
            &mut sw,
            &mut sh,
            &mut menu_bar_h,
            &mut notch_w,
            &mut notch_h,
            &mut scale,
            &mut has_notch,
        )
    };
    if ok == 0 {
        return super::IslandScreenMetrics {
            has_notch: false,
            notch_width: 0.0,
            notch_height: 28.0,
            menu_bar_height: 28.0,
            screen_width: 1440.0,
            screen_height: 900.0,
            scale: 2.0,
        };
    }
    super::IslandScreenMetrics {
        has_notch: has_notch != 0,
        notch_width: notch_w,
        notch_height: notch_h,
        menu_bar_height: menu_bar_h,
        screen_width: sw,
        screen_height: sh,
        scale,
    }
}

pub fn query_island_screen_metrics(
    app: &tauri::AppHandle,
    follow_cursor: bool,
) -> super::IslandScreenMetrics {
    if MainThreadMarker::new().is_some() {
        return read_island_metrics_on_main(follow_cursor);
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    if app
        .run_on_main_thread(move || {
            let _ = tx.send(read_island_metrics_on_main(follow_cursor));
        })
        .is_ok()
    {
        if let Ok(metrics) = rx.recv() {
            return metrics;
        }
    }
    super::IslandScreenMetrics {
        has_notch: false,
        notch_width: 0.0,
        notch_height: 28.0,
        menu_bar_height: 28.0,
        screen_width: 1440.0,
        screen_height: 900.0,
        scale: 2.0,
    }
}

pub fn set_dynamic_island_frame_top_center(
    window: &tauri::WebviewWindow,
    width: f64,
    height: f64,
    top_offset: f64,
    follow_cursor: bool,
) -> tauri::Result<super::IslandScreenMetrics> {
    let apply = move |win: &tauri::WebviewWindow| -> tauri::Result<super::IslandScreenMetrics> {
        let pointer = win.ns_window()?;
        unsafe {
            keyline_island_set_frame_top_center(
                pointer.cast(),
                width,
                height,
                top_offset,
                if follow_cursor { 1 } else { 0 },
            );
        }
        Ok(read_island_metrics_on_main(follow_cursor))
    };
    if MainThreadMarker::new().is_some() {
        apply(window)
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let win = window.clone();
        window.run_on_main_thread(move || {
            let _ = tx.send(apply(&win));
        })?;
        rx.recv().unwrap_or_else(|_| {
            Ok(super::IslandScreenMetrics {
                has_notch: false,
                notch_width: 0.0,
                notch_height: 28.0,
                menu_bar_height: 28.0,
                screen_width: 1440.0,
                screen_height: 900.0,
                scale: 2.0,
            })
        })
    }
}

extern "C" {
    fn keyline_island_set_callbacks(
        hover_cb: extern "C" fn(std::os::raw::c_int),
        pointer_cb: extern "C" fn(std::os::raw::c_int, f64, f64),
        outside_click_cb: extern "C" fn(),
        click_expand_cb: extern "C" fn(),
        hover_expand_cb: extern "C" fn(),
        screen_changed_cb: extern "C" fn(std::os::raw::c_int),
    );
    fn keyline_island_set_pointer_cursor(interactive: std::os::raw::c_int);
    fn keyline_island_set_hover_config(hover_to_expand: std::os::raw::c_int, hover_delay_ms: std::os::raw::c_int);
    fn keyline_island_set_follow_cursor(ns_window_ptr: *mut std::ffi::c_void, follow_cursor: std::os::raw::c_int);
    fn keyline_island_set_enabled(
        ns_window_ptr: *mut std::ffi::c_void,
        enabled: std::os::raw::c_int,
        initial_boot: std::os::raw::c_int,
    );
    fn keyline_island_set_stage_active(ns_window_ptr: *mut std::ffi::c_void, mode: std::os::raw::c_int);
    fn keyline_island_morph_stage(
        ns_window_ptr: *mut std::ffi::c_void,
        mode: std::os::raw::c_int,
        width: f64,
        height: f64,
        ear_r: f64,
        bot_r: f64,
        animated: std::os::raw::c_int,
    );
    fn keyline_island_sync_pill(
        pill_width: f64,
        bar_height: f64,
        expanded_width: f64,
        expanded_height: f64,
        left_tone: std::os::raw::c_int,
        left_text: *const std::os::raw::c_char,
        right_tone: std::os::raw::c_int,
        right_icon_key: *const std::os::raw::c_char,
        right_icon_png_bytes: *const u8,
        right_icon_png_len: usize,
        right_label: *const std::os::raw::c_char,
        right_text: *const std::os::raw::c_char,
        right_percent: f64,
    );
    fn keyline_island_configure_window(ns_window_ptr: *mut std::ffi::c_void);
    fn keyline_island_set_hit_rect(
        ns_window_ptr: *mut std::ffi::c_void,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        expanded: std::os::raw::c_int,
    );
    fn keyline_island_screen_metrics(
        follow_cursor: std::os::raw::c_int,
        screen_x: *mut f64,
        screen_y: *mut f64,
        screen_w: *mut f64,
        screen_h: *mut f64,
        menu_bar_h: *mut f64,
        notch_w: *mut f64,
        notch_h: *mut f64,
        scale: *mut f64,
        has_notch: *mut std::os::raw::c_int,
    ) -> std::os::raw::c_int;
    fn keyline_island_set_frame_top_center(
        ns_window_ptr: *mut std::ffi::c_void,
        width: f64,
        height: f64,
        top_offset: f64,
        follow_cursor: std::os::raw::c_int,
    ) -> std::os::raw::c_int;
    fn keyline_screenshot_attach_backdrop(ns_window_ptr: *mut std::ffi::c_void);
    fn keyline_screenshot_cursor_screen(
        cocoa_x: *mut f64,
        cocoa_y: *mut f64,
        quartz_x: *mut f64,
        quartz_y: *mut f64,
        width: *mut f64,
        height: *mut f64,
        scale: *mut f64,
        display_id: *mut u32,
    ) -> std::os::raw::c_int;
    fn keyline_screenshot_capture_display(
        display_id: u32,
        quartz_x: f64,
        quartz_y: f64,
        width: f64,
        height: f64,
        scale: f64,
    ) -> std::os::raw::c_int;
    fn keyline_screenshot_present(
        ns_window_ptr: *mut std::ffi::c_void,
        cocoa_x: f64,
        cocoa_y: f64,
        width: f64,
        height: f64,
        scale: f64,
    ) -> std::os::raw::c_int;
    fn keyline_screenshot_dismiss(ns_window_ptr: *mut std::ffi::c_void);
    fn keyline_screenshot_is_visible() -> std::os::raw::c_int;
    fn keyline_screenshot_crop_png(
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        copy_to_clipboard: std::os::raw::c_int,
        out_bytes: *mut *mut u8,
        out_len: *mut usize,
    ) -> std::os::raw::c_int;
    fn keyline_screenshot_free_bytes(ptr: *mut u8);
}

pub fn configure_screenshot_overlay(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _marker = MainThreadMarker::new().expect("window setup must run on the main thread");
    let pointer = window.ns_window()?;
    unsafe {
        keyline_screenshot_attach_backdrop(pointer);
    }
    Ok(())
}

pub fn cursor_screen_rect() -> Option<ScreenRect> {
    let _marker = MainThreadMarker::new()?;
    let mut cocoa_x = 0.0;
    let mut cocoa_y = 0.0;
    let mut quartz_x = 0.0;
    let mut quartz_y = 0.0;
    let mut width = 0.0;
    let mut height = 0.0;
    let mut scale = 1.0;
    let mut display_id = 0u32;
    let ok = unsafe {
        keyline_screenshot_cursor_screen(
            &mut cocoa_x,
            &mut cocoa_y,
            &mut quartz_x,
            &mut quartz_y,
            &mut width,
            &mut height,
            &mut scale,
            &mut display_id,
        )
    };
    if ok == 0 || width <= 0.0 || height <= 0.0 {
        return None;
    }
    Some(ScreenRect {
        display_id,
        quartz_x,
        quartz_y,
        cocoa_x,
        cocoa_y,
        width,
        height,
        scale,
    })
}

pub fn capture_screenshot_display(rect: ScreenRect) -> bool {
    unsafe {
        keyline_screenshot_capture_display(
            rect.display_id,
            rect.quartz_x,
            rect.quartz_y,
            rect.width,
            rect.height,
            rect.scale,
        ) != 0
    }
}

pub fn screenshot_backdrop_base64() -> Option<String> {
    // macOS renders the captured CGImage directly via a native NSImageView backdrop.
    None
}

pub fn present_screenshot_overlay(
    window: &tauri::WebviewWindow,
    rect: ScreenRect,
) -> tauri::Result<bool> {
    let _marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("screenshot overlay must be presented on the main thread"))?;
    let pointer = window.ns_window()?;
    let ok = unsafe {
        keyline_screenshot_present(
            pointer,
            rect.cocoa_x,
            rect.cocoa_y,
            rect.width,
            rect.height,
            rect.scale,
        )
    };
    Ok(ok != 0)
}

pub fn dismiss_screenshot_overlay(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("screenshot overlay must be dismissed on the main thread"))?;
    let pointer = window.ns_window()?;
    unsafe {
        keyline_screenshot_dismiss(pointer);
    }
    Ok(())
}

pub fn is_screenshot_overlay_visible(_window: &tauri::WebviewWindow) -> bool {
    unsafe { keyline_screenshot_is_visible() != 0 }
}

pub fn crop_screenshot_png(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    copy_to_clipboard: bool,
    need_bytes: bool,
) -> Result<Vec<u8>, String> {
    let mut ptr: *mut u8 = std::ptr::null_mut();
    let mut len: usize = 0;
    let ok = unsafe {
        if need_bytes {
            keyline_screenshot_crop_png(
                x,
                y,
                w,
                h,
                if copy_to_clipboard { 1 } else { 0 },
                &mut ptr,
                &mut len,
            )
        } else {
            keyline_screenshot_crop_png(
                x,
                y,
                w,
                h,
                if copy_to_clipboard { 1 } else { 0 },
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        }
    };
    if ok == 0 {
        if !ptr.is_null() {
            unsafe { keyline_screenshot_free_bytes(ptr) };
        }
        return Err(
            crate::i18n::tr("裁切截屏区域失败。", "Failed to crop screenshot region.").into(),
        );
    }
    if !need_bytes {
        return Ok(Vec::new());
    }
    if ptr.is_null() || len == 0 {
        return Err(
            crate::i18n::tr("裁切后的图片为空。", "Cropped screenshot image is empty.").into(),
        );
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len).to_vec() };
    unsafe { keyline_screenshot_free_bytes(ptr) };
    Ok(bytes)
}

pub fn reduce_panel_motion() -> bool {
    NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
}

pub fn cursor_monitor(window: &tauri::WebviewWindow) -> tauri::Result<Option<tauri::Monitor>> {
    let marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("monitor must be read on the main thread"))?;
    let Some(primary) = NSScreen::screens(marker).firstObject() else {
        return Ok(None);
    };
    let frame = primary.frame();
    let cursor = NSEvent::mouseLocation();
    window.monitor_from_point(cursor.x, frame.origin.y + frame.size.height - cursor.y)
}

pub fn has_modal_dialog(window: &tauri::WebviewWindow) -> bool {
    let Some(marker) = MainThreadMarker::new() else {
        return false;
    };
    let Ok(pointer) = window.ns_window() else {
        return false;
    };
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    window.attachedSheet().is_some()
        || NSApplication::sharedApplication(marker)
            .modalWindow()
            .is_some()
}

pub fn show_context_menu(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _main_thread = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("context menu must be shown on the main thread"))?;
    let pointer = window.ns_window()?;
    let native = unsafe { &*pointer.cast::<NSWindow>() };
    // Tauri's show() makes the window key on macOS. Ordering it directly
    // keeps the source application's focused window and text selection intact.
    native.setAcceptsMouseMovedEvents(true);
    native.orderFrontRegardless();
    Ok(())
}

pub fn focus_interactive_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("window must be focused on the main thread"))?;
    let pointer = window.ns_window()?;
    let native = unsafe { &*pointer.cast::<NSWindow>() };
    // Order and promote ONLY this target panel onto the active Space (including
    // full-screen Spaces) before activating without ActivateAllWindows, so the
    // primary Command Center window stays undisturbed behind the user's current app.
    native.orderFrontRegardless();
    native.makeMainWindow();
    native.makeKeyAndOrderFront(None);
    #[allow(deprecated)]
    let activated = NSRunningApplication::currentApplication()
        .activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
    if !activated {
        let app = NSApplication::sharedApplication(marker);
        if app.respondsToSelector(sel!(activate)) {
            app.activate();
        }
    }
    native.makeKeyAndOrderFront(None);
    Ok(())
}

pub fn context_menu_bounds(window: &tauri::WebviewWindow) -> tauri::Result<Option<[f64; 4]>> {
    let marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("context menu bounds need the main thread"))?;
    let Some(primary) = NSScreen::screens(marker).firstObject() else {
        return Ok(None);
    };
    let primary_frame = primary.frame();
    let screen_top = primary_frame.origin.y + primary_frame.size.height;
    let pointer = window.ns_window()?;
    let frame = unsafe { &*pointer.cast::<NSWindow>() }.frame();
    let inset = CONTEXT_SHADOW_INSET;
    Ok(Some([
        frame.origin.x + inset,
        screen_top - frame.origin.y - frame.size.height + inset,
        frame.origin.x + frame.size.width - inset,
        screen_top - frame.origin.y - inset,
    ]))
}

fn cocoa_top_left(
    marker: MainThreadMarker,
    position: tauri::LogicalPosition<f64>,
) -> Option<NSPoint> {
    let frame = NSScreen::screens(marker).firstObject()?.frame();
    Some(NSPoint::new(
        position.x,
        frame.origin.y + frame.size.height - position.y,
    ))
}

pub fn set_panel_frame(
    window: &tauri::WebviewWindow,
    origin: tauri::PhysicalPosition<i32>,
    size: tauri::LogicalSize<f64>,
    scale: f64,
) -> tauri::Result<()> {
    let marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("panel frame must be set on the main thread"))?;
    let Some(top_left) = cocoa_top_left(marker, origin.to_logical::<f64>(scale)) else {
        return Ok(());
    };
    let pointer = window.ns_window()?;
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    let frame = NSRect::new(
        NSPoint::new(top_left.x, top_left.y - size.height),
        NSSize::new(size.width, size.height),
    );
    if window.frame() != frame {
        window.setFrame_display(frame, false);
        if let Some(shadow) = panel_shadow_window(window) {
            shadow.setFrame_display(frame, true);
        }
    }
    Ok(())
}

pub fn animate_panel_frame(
    window: &tauri::WebviewWindow,
    origin: tauri::PhysicalPosition<i32>,
    size: tauri::LogicalSize<f64>,
    scale: f64,
    duration: Duration,
) -> tauri::Result<()> {
    if reduce_panel_motion() || duration.is_zero() {
        return set_panel_frame(window, origin, size, scale);
    }
    let marker = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("panel frame must be set on the main thread"))?;
    let Some(top_left) = cocoa_top_left(marker, origin.to_logical::<f64>(scale)) else {
        return Ok(());
    };
    let pointer = window.ns_window()?;
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    let frame = NSRect::new(
        NSPoint::new(top_left.x, top_left.y - size.height),
        NSSize::new(size.width, size.height),
    );
    if window.frame() != frame {
        NSAnimationContext::beginGrouping();
        let context = NSAnimationContext::currentContext();
        context.setDuration(duration.as_secs_f64());
        let timing = CAMediaTimingFunction::functionWithControlPoints(0.22, 1.0, 0.36, 1.0);
        context.setTimingFunction(Some(&timing));
        window.animator().setFrame_display(frame, true);
        if let Some(shadow) = panel_shadow_window(window) {
            shadow.animator().setFrame_display(frame, true);
        }
        NSAnimationContext::endGrouping();
    }
    Ok(())
}

pub fn set_panel_opacity(window: &tauri::WebviewWindow, opacity: f64) -> tauri::Result<()> {
    let _main_thread = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("panel opacity must be set on the main thread"))?;
    let pointer = window.ns_window()?;
    // A direct assignment establishes the opacity before ordering the window on screen.
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    window.setAlphaValue(opacity);
    if let Some(shadow) = panel_shadow_window(window) {
        shadow.setAlphaValue(opacity);
    }
    Ok(())
}

pub fn animate_panel_opacity(
    window: &tauri::WebviewWindow,
    opacity: f64,
    duration: Duration,
) -> tauri::Result<()> {
    let _main_thread = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("panel opacity must be set on the main thread"))?;
    let pointer = window.ns_window()?;
    // A live WebviewWindow owns this NSWindow for the duration of the animation setup.
    let window = unsafe { &*pointer.cast::<NSWindow>() };
    NSAnimationContext::beginGrouping();
    NSAnimationContext::currentContext().setDuration(duration.as_secs_f64());
    window.animator().setAlphaValue(opacity);
    if let Some(shadow) = panel_shadow_window(window) {
        shadow.animator().setAlphaValue(opacity);
    }
    NSAnimationContext::endGrouping();
    Ok(())
}

fn app_icon(path: &NSString) -> Option<String> {
    let resolved = PathBuf::from(path.to_string()).canonicalize().ok()?;
    let resolved = NSString::from_str(resolved.to_str()?);
    let image = NSWorkspace::sharedWorkspace().iconForFile(&resolved);
    image.setSize(NSSize::new(32.0, 32.0));
    let mut rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(64.0, 64.0));
    // AppKit selects an appropriate icon representation for this destination size.
    let cg_image = unsafe { image.CGImageForProposedRect_context_hints(&mut rect, None, None)? };
    let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg_image);
    let data = unsafe {
        bitmap
            .representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())?
    };
    let encoded = data.base64EncodedStringWithOptions(NSDataBase64EncodingOptions::empty());
    Some(format!("data:image/png;base64,{encoded}"))
}

#[allow(dead_code)]
pub(crate) fn application_icon(path: &Path) -> Option<String> {
    autoreleasepool(|_| app_icon(&NSString::from_str(path.to_str()?)))
}

fn cached_application_icon(path: &str) -> Option<String> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    static CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(found) = guard.get(path) {
            return found.clone();
        }
    }
    let icon = application_icon(Path::new(path));
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 256 {
            guard.clear();
        }
        guard.insert(path.to_owned(), icon.clone());
    }
    icon
}

pub fn file_manager_icon() -> Option<String> {
    use std::sync::OnceLock;
    static FINDER_ICON: OnceLock<Option<String>> = OnceLock::new();
    FINDER_ICON
        .get_or_init(|| application_icon(Path::new("/System/Library/CoreServices/Finder.app")))
        .clone()
}

extern "C" {
    fn keyline_list_open_apps_json(
        file_path: *const std::ffi::c_char,
        file_name: *const std::ffi::c_char,
        mime_type: *const std::ffi::c_char,
    ) -> *mut std::ffi::c_char;
    fn keyline_open_file_with_app(
        file_path: *const std::ffi::c_char,
        app_path: *const std::ffi::c_char,
        error_out: *mut *mut std::ffi::c_char,
    ) -> std::os::raw::c_int;
    fn keyline_open_with_free_string(ptr: *mut std::ffi::c_char);
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMacOpenApp {
    id: String,
    name: String,
    bundle_id: Option<String>,
    is_default: bool,
}

fn query_raw_open_apps(
    file_path: Option<&Path>,
    file_name: &str,
    mime_type: Option<&str>,
) -> Vec<RawMacOpenApp> {
    use std::ffi::{CStr, CString};

    let c_path = file_path
        .and_then(|p| p.to_str())
        .and_then(|s| CString::new(s).ok());
    let c_name = (!file_name.trim().is_empty())
        .then(|| CString::new(file_name.trim()).ok())
        .flatten();
    let c_mime = mime_type
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| CString::new(s).ok());

    let raw_ptr = unsafe {
        keyline_list_open_apps_json(
            c_path.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            c_name.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            c_mime.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
        )
    };
    if raw_ptr.is_null() {
        return Vec::new();
    }
    let json_text = unsafe { CStr::from_ptr(raw_ptr) }.to_string_lossy().into_owned();
    unsafe { keyline_open_with_free_string(raw_ptr) };
    serde_json::from_str::<Vec<RawMacOpenApp>>(&json_text).unwrap_or_default()
}

pub fn list_open_apps_for_file(
    file_path: Option<&Path>,
    file_name: &str,
    mime_type: Option<&str>,
) -> super::FileOpenAppsResponse {
    let raw = query_raw_open_apps(file_path, file_name, mime_type);
    let apps = raw
        .into_iter()
        .map(|item| {
            let icon = cached_application_icon(&item.id);
            super::FileOpenApp {
                id: item.id,
                name: item.name,
                bundle_id: item.bundle_id,
                icon,
                is_default: item.is_default,
            }
        })
        .collect();
    super::FileOpenAppsResponse {
        apps,
        file_manager_icon: file_manager_icon(),
    }
}

pub fn open_file_with_app(
    target: &Path,
    mime_type: Option<&str>,
    app_id: &str,
) -> Result<(), String> {
    use std::ffi::{CStr, CString};

    let canonical_target = std::fs::canonicalize(target).map_err(|_| {
        crate::i18n::tr("找不到要打开的目标文件。", "Target file to open was not found.")
            .to_owned()
    })?;
    let canonical_app = std::fs::canonicalize(Path::new(app_id.trim())).map_err(|_| {
        crate::i18n::tr("找不到所选的系统应用。", "Selected application could not be found.")
            .to_owned()
    })?;
    let target_name = canonical_target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let matches_app = |candidates: Vec<RawMacOpenApp>| {
        candidates.into_iter().any(|candidate| {
            std::fs::canonicalize(Path::new(&candidate.id))
                .map(|p| p == canonical_app)
                .unwrap_or_else(|_| Path::new(&candidate.id) == canonical_app)
        })
    };
    let allowed = matches_app(query_raw_open_apps(
        Some(&canonical_target),
        target_name,
        mime_type,
    )) || matches_app(query_raw_open_apps(None, target_name, mime_type));
    if !allowed {
        return Err(crate::i18n::tr(
            "所选应用不在系统允许打开此文件的应用列表中。",
            "The selected application is not registered by the system to open this file.",
        )
        .into());
    }
    let c_file = CString::new(canonical_target.to_string_lossy().as_ref()).map_err(|_| {
        crate::i18n::tr("目标文件路径包含无效字符。", "Target file path contains invalid characters.")
            .to_owned()
    })?;
    let c_app = CString::new(canonical_app.to_string_lossy().as_ref()).map_err(|_| {
        crate::i18n::tr("应用路径包含无效字符。", "Application path contains invalid characters.")
            .to_owned()
    })?;
    let mut err_ptr: *mut std::ffi::c_char = std::ptr::null_mut();
    let ok = unsafe { keyline_open_file_with_app(c_file.as_ptr(), c_app.as_ptr(), &mut err_ptr) };
    if ok != 0 {
        if !err_ptr.is_null() {
            unsafe { keyline_open_with_free_string(err_ptr) };
        }
        return Ok(());
    }
    let detail = if !err_ptr.is_null() {
        let msg = unsafe { CStr::from_ptr(err_ptr) }.to_string_lossy().into_owned();
        unsafe { keyline_open_with_free_string(err_ptr) };
        msg
    } else {
        String::new()
    };
    if detail.is_empty() {
        Err(crate::i18n::tr(
            "无法使用所选应用打开该文件。",
            "Unable to open this file with the selected application.",
        )
        .into())
    } else if crate::i18n::is_en() {
        Err(format!("Unable to open this file with the selected application: {detail}"))
    } else {
        Err(format!("无法使用所选应用打开该文件：{detail}"))
    }
}

pub fn capture_focus() -> Option<FocusAnchor> {
    let pid = NSWorkspace::sharedWorkspace()
        .frontmostApplication()?
        .processIdentifier();
    (pid > 0 && pid as u32 != std::process::id()).then_some(pid)
}

pub fn restore_focus(pid: FocusAnchor) {
    let Some(main_thread) = MainThreadMarker::new() else {
        return;
    };
    let Some(target) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
        return;
    };
    let application = NSApplication::sharedApplication(main_thread);
    if application.respondsToSelector(sel!(yieldActivationToApplication:)) {
        application.yieldActivationToApplication(&target);
        if target.activateFromApplication_options(
            &NSRunningApplication::currentApplication(),
            NSApplicationActivationOptions::empty(),
        ) {
            return;
        }
    }
    target.activateWithOptions(NSApplicationActivationOptions::empty());
}

extern "C" {
    fn keyline_synthesize_paste() -> std::os::raw::c_int;
}

/// Synthesizes Cmd+V to paste clipboard contents into the active target app on macOS.
/// Returns false gracefully if Accessibility permission is not granted.
pub(crate) fn synthesize_paste() -> bool {
    unsafe { keyline_synthesize_paste() != 0 }
}

pub fn list_apps() -> Result<Vec<AppEntry>, String> {
    autoreleasepool(|_| {
        let mut roots = Vec::new();
        if let Some(home) = std::env::var_os("HOME") {
            roots.push((
                PathBuf::from(home).join("Applications"),
                crate::i18n::tr("用户应用", "User Applications"),
            ));
        }
        roots.push((
            PathBuf::from("/Applications"),
            crate::i18n::tr("应用程序", "Applications"),
        ));
        roots.push((
            PathBuf::from("/System/Applications"),
            crate::i18n::tr("系统应用", "System Applications"),
        ));
        let finder = PathBuf::from("/System/Library/CoreServices/Finder.app");
        let running_identifier = NSBundle::mainBundle()
            .bundleIdentifier()
            .map(|identifier| identifier.to_string());

        let mut seen = HashSet::new();
        let mut apps = Vec::new();
        for (root, location) in roots {
            for path in super::entries_under(&root, "app", 3) {
                add_app(
                    path,
                    location,
                    running_identifier.as_deref(),
                    &mut seen,
                    &mut apps,
                );
            }
        }
        add_app(
            finder,
            crate::i18n::tr("系统应用", "System Applications"),
            running_identifier.as_deref(),
            &mut seen,
            &mut apps,
        );
        Ok(apps)
    })
}

fn add_app(
    path: PathBuf,
    location: &str,
    running_identifier: Option<&str>,
    seen: &mut HashSet<String>,
    apps: &mut Vec<AppEntry>,
) {
    let Some(path_text) = path.to_str() else {
        return;
    };
    let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
        return;
    };
    let path_string = NSString::from_str(path_text);
    let Some(bundle) = NSBundle::bundleWithPath(&path_string) else {
        return;
    };
    let Some(identifier) = bundle.bundleIdentifier() else {
        return;
    };
    let identifier = identifier.to_string();
    if identifier == "dev.keyline.launcher"
        || running_identifier == Some(identifier.as_str())
        || !seen.insert(identifier)
    {
        return;
    }
    let localized = NSFileManager::defaultManager().displayNameAtPath(&path_string);
    let name = localized.to_string();
    let name = name.strip_suffix(".app").unwrap_or(&name);
    apps.push(AppEntry {
        name: name.to_owned(),
        alias: stem.to_owned(),
        location: location.to_owned(),
        icon: app_icon(&path_string),
        target: path,
    });
}

pub fn open_app(path: &Path) -> Result<(), String> {
    let path = path
        .to_str()
        .ok_or_else(|| crate::i18n::tr("应用路径无法读取。", "Unable to read application path."))?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    let opened = NSWorkspace::sharedWorkspace().openURL(&url);
    if opened {
        Ok(())
    } else {
        Err(crate::i18n::tr(
            "macOS 无法打开这个应用。",
            "macOS could not open this application.",
        )
        .into())
    }
}

fn escape_mdfind_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '"' | '\'' | '*' | '?' => {
                out.push('\\');
                out.push(ch);
            }
            '\n' | '\r' | '\0' => {}
            _ => out.push(ch),
        }
    }
    out
}

fn mdfind_home_files(
    home: &Path,
    query: &str,
    max_raw: usize,
    max_kept: usize,
    timeout: Duration,
) -> Vec<PathBuf> {
    use std::{
        io::{BufRead, BufReader},
        process::{Command, Stdio},
        sync::mpsc,
        time::Instant,
    };

    let escaped = escape_mdfind_query(query);
    if escaped.is_empty() {
        return Vec::new();
    }
    let predicate = format!("kMDItemFSName == \"*{escaped}*\"cdw");
    let Ok(mut child) = Command::new("/usr/bin/mdfind")
        .arg("-onlyin")
        .arg(home)
        .arg(predicate)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Vec::new();
    };

    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    let deadline = Instant::now() + timeout;
    let mut kept = Vec::new();
    let mut raw_count = 0usize;
    loop {
        if raw_count >= max_raw || kept.len() >= max_kept {
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        match rx.recv_timeout(remaining) {
            Ok(line) => {
                raw_count += 1;
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let candidate = PathBuf::from(trimmed);
                if !super::is_noisy_local_path(&candidate, Some(home)) {
                    kept.push(candidate);
                }
            }
            Err(_) => break,
        }
    }

    drop(rx);
    let _ = child.kill();
    let _ = child.wait();
    kept
}

pub fn search_local_files(query: &str, limit: usize) -> Vec<super::LocalFileHit> {
    let trimmed = query.trim();
    if trimmed.is_empty() || limit == 0 {
        return Vec::new();
    }
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Vec::new();
    };
    let mut candidates = mdfind_home_files(&home, trimmed, 180, 48, Duration::from_millis(500));
    let shallow_roots = [
        home.join("Desktop"),
        home.join("Documents"),
        home.join("Downloads"),
    ];
    let query_lower = trimmed.to_lowercase();
    super::scan_shallow_dirs(&shallow_roots, &query_lower, 2, 2500, &mut candidates);
    super::rank_and_dedupe_file_hits(candidates, Some(&home), trimmed, limit)
}

pub fn reveal_path(target: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(target)
        .status()
        .map_err(|error| {
            if crate::i18n::is_en() {
                format!("Unable to reveal path in Finder: {error}")
            } else {
                format!("无法在访达中定位路径：{error}")
            }
        })?;
    if status.success() {
        Ok(())
    } else {
        Err(crate::i18n::tr(
            "无法在访达中定位该路径。",
            "Unable to reveal this path in Finder.",
        )
        .into())
    }
}

pub fn trash_path(target: &Path) -> Result<(), String> {
    let text = target.to_string_lossy();
    autoreleasepool(|_| {
        let ns_path = NSString::from_str(&text);
        let url = NSURL::fileURLWithPath(&ns_path);
        let fm = NSFileManager::defaultManager();
        let mut err: *mut objc2::runtime::AnyObject = std::ptr::null_mut();
        let ok: bool = unsafe {
            msg_send![
                &*fm,
                trashItemAtURL: &*url,
                resultingItemURL: std::ptr::null_mut::<*mut objc2::runtime::AnyObject>(),
                error: &mut err
            ]
        };
        if ok {
            Ok(())
        } else {
            Err(crate::i18n::tr(
                "无法移到废纸篓，请检查文件权限。",
                "Unable to move item to Trash. Please check file permissions.",
            )
            .into())
        }
    })
}

pub fn run_system_action(action_id: &str) -> Result<(), String> {
    match action_id {
        "toggle_appearance" => {
            let output = std::process::Command::new("/usr/bin/osascript")
                .args([
                    "-e",
                    "tell application \"System Events\" to tell appearance preferences to set dark mode to not dark mode",
                ])
                .output()
                .map_err(|error| {
                    if crate::i18n::is_en() {
                        format!("Unable to toggle appearance: {error}")
                    } else {
                        format!("无法执行外观切换：{error}")
                    }
                })?;
            if output.status.success() {
                Ok(())
            } else {
                Err(crate::i18n::tr(
                    "无法切换深浅色模式，请在「系统设置 → 隐私与安全性 → 自动化」中允许 Keyline 控制「系统事件」。",
                    "Unable to toggle Light/Dark mode. Please allow Keyline to control \"System Events\" in System Settings → Privacy & Security → Automation.",
                )
                .into())
            }
        }
        "lock_screen" => {
            let status = std::process::Command::new("/usr/bin/pmset")
                .arg("displaysleepnow")
                .status()
                .map_err(|error| {
                    if crate::i18n::is_en() {
                        format!("Unable to lock screen: {error}")
                    } else {
                        format!("无法锁定屏幕：{error}")
                    }
                })?;
            if status.success() {
                Ok(())
            } else {
                Err(crate::i18n::tr("无法锁定屏幕。", "Unable to lock screen.").into())
            }
        }
        "open_system_settings" => {
            let status = std::process::Command::new("/usr/bin/open")
                .arg("x-apple.systempreferences:")
                .status()
                .map_err(|error| {
                    if crate::i18n::is_en() {
                        format!("Unable to open System Settings: {error}")
                    } else {
                        format!("无法打开系统设置：{error}")
                    }
                })?;
            if status.success() {
                Ok(())
            } else {
                open_app(Path::new("/System/Applications/System Settings.app"))
            }
        }
        "open_trash" => {
            let home = std::env::var_os("HOME").ok_or_else(|| {
                crate::i18n::tr("无法定位用户目录。", "Unable to locate user home directory.")
            })?;
            let trash = PathBuf::from(home).join(".Trash");
            let status = std::process::Command::new("/usr/bin/open")
                .arg(&trash)
                .status()
                .map_err(|error| {
                    if crate::i18n::is_en() {
                        format!("Unable to open Trash: {error}")
                    } else {
                        format!("无法打开废纸篓：{error}")
                    }
                })?;
            if status.success() {
                Ok(())
            } else {
                Err(crate::i18n::tr("无法打开废纸篓。", "Unable to open Trash.").into())
            }
        }
        _ => Err(if crate::i18n::is_en() {
            format!("Unsupported system action: {action_id}")
        } else {
            format!("不支持的系统动作：{action_id}")
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_appearance_applies_shadow_inset_only_to_transient_panels() {
        let launcher = PanelAppearance::new("launcher");
        assert_eq!(launcher.inset, LAUNCHER_SHADOW_INSET);
        assert_eq!(launcher.radius, 18.0);

        let context = PanelAppearance::new("context");
        assert_eq!(context.inset, CONTEXT_SHADOW_INSET);
        assert_eq!(context.radius, 20.0);

        let pinned = PanelAppearance::new("pinned-tool-6359e39a-06bc-4ebc-9c58-7abaade7d901");
        assert_eq!(pinned.inset, 0.0);
        assert_eq!(pinned.radius, 0.0);

        let pinned_shot = PanelAppearance::new("pinned-shot-6359e39a-06bc-4ebc-9c58-7abaade7d901");
        assert_eq!(pinned_shot.inset, 0.0);
        assert_eq!(pinned_shot.radius, 10.0);

        let workspace = PanelAppearance::new(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL);
        assert_eq!(workspace.inset, 0.0);
        assert_eq!(workspace.radius, 0.0);

        let settings = PanelAppearance::new("settings");
        assert_eq!(settings.inset, 0.0);
        assert_eq!(settings.radius, 0.0);
    }

    #[test]
    fn list_open_apps_for_pdf_finds_preview_and_filters_cache_and_keyline() {
        let raw = query_raw_open_apps(None, "demo-preview.pdf", Some("application/pdf"));
        assert!(!raw.is_empty(), "macOS should report at least one PDF app");
        assert!(raw.len() <= 12);
        for app in &raw {
            assert!(!app.name.trim().is_empty());
            assert!(app.id.ends_with(".app"));
            let lower = app.id.to_ascii_lowercase();
            assert!(!lower.contains("/library/caches/"));
            assert!(!lower.contains("/.cache/"));
            assert!(!lower.contains(".backup.app"));
            assert_ne!(app.bundle_id.as_deref(), Some("dev.keyline.launcher"));
            assert_ne!(app.bundle_id.as_deref(), Some("dev.keyline.launcher.dev"));
        }
        let default_count = raw.iter().filter(|a| a.is_default).count();
        assert!(default_count <= 1);
        if default_count == 1 {
            assert!(raw[0].is_default, "default app must be placed first");
        }
        // NSImage/IconServices rasterization requires a live WindowServer and can deadlock
        // on headless CI macOS runners where no NSApplication runloop is active.
        if std::env::var_os("CI").is_none() {
            let res = list_open_apps_for_file(None, "demo-preview.pdf", Some("application/pdf"));
            assert!(res
                .file_manager_icon
                .as_deref()
                .is_some_and(|s| s.starts_with("data:image/png;base64,")));
        }
    }

    #[test]
    fn open_file_with_app_rejects_unregistered_binary() {
        let tmp = tempfile::Builder::new().suffix(".pdf").tempfile().expect("tmp pdf");
        let err = open_file_with_app(tmp.path(), Some("application/pdf"), "/bin/sh")
            .expect_err("non-handler binary must be rejected");
        assert!(!err.is_empty());
    }
}
