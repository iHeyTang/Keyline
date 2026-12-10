use std::{
    cell::RefCell,
    ffi::c_void,
    ptr::NonNull,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject};
use objc2_app_kit::{NSEvent, NSEventMask};
use objc2_core_graphics::CGEvent;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use super::Point;

pub(super) const KEY_DOWN: u32 = 10;
pub(super) const KEY_UP: u32 = 11;
const KEY_REPEAT_FIELD: u32 = 8;
const KEY_CODE_FIELD: u32 = 9;
const KEY_MODIFIERS: u64 = (1 << 17) | (1 << 18) | (1 << 19) | (1 << 20) | (1 << 23);

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn keyline_set_context_cursor_region(window: *mut c_void, x: f64, y: f64, width: f64, height: f64);
    fn keyline_refresh_context_cursor();
    fn CGEventGetIntegerValueField(event: *mut c_void, field: u32) -> i64;
    fn CGEventGetFlags(event: *mut c_void) -> u64;
}

struct PassiveMenu {
    context_id: String,
    // Quartz screen coordinates of the visible surface, in logical points.
    bounds: [f64; 4],
    pointer: Option<[f64; 2]>,
}

static PASSIVE_MENU: Mutex<Option<PassiveMenu>> = Mutex::new(None);
static PASSIVE_MENU_OPEN: AtomicBool = AtomicBool::new(false);
static FALLBACK_POLLING: AtomicBool = AtomicBool::new(false);

thread_local! {
    static POINTER_MONITORS: RefCell<Vec<Retained<AnyObject>>> = const { RefCell::new(Vec::new()) };
}

pub(crate) fn set_passive_menu(window: &WebviewWindow, context: Option<(String, [f64; 4])>) {
    let open = context.is_some();
    if let Ok(mut menu) = PASSIVE_MENU.lock() {
        *menu = context.map(|(context_id, bounds)| PassiveMenu { context_id, bounds, pointer: None });
    }
    PASSIVE_MENU_OPEN.store(open, Ordering::Relaxed);
    let app = window.app_handle().clone();
    if open && !super::INSTALLED.load(Ordering::Relaxed) && !FALLBACK_POLLING.swap(true, Ordering::AcqRel) {
        // Fallback when CGEventTap is unavailable (e.g. shortcut invocation without Accessibility):
        // track pointer position while the passive overlay is open, and exit immediately on close.
        let poll_app = app.clone();
        if thread::Builder::new()
            .name("context-pointer-poll".into())
            .spawn(move || {
                while PASSIVE_MENU_OPEN.load(Ordering::Relaxed) {
                    sync_pointer_position(&poll_app);
                    thread::sleep(Duration::from_millis(24));
                }
                FALLBACK_POLLING.store(false, Ordering::Release);
            })
            .is_err()
        {
            FALLBACK_POLLING.store(false, Ordering::Release);
        }
    }
    let _ = window.run_on_main_thread(move || sync_pointer_monitors(&app));
}

pub(crate) fn resize_passive_menu(window: &WebviewWindow, bounds: [f64; 4], actions: Option<[f64; 4]>) {
    if let Ok(mut menu) = PASSIVE_MENU.lock() {
        let Some(menu) = menu.as_mut() else { return; };
        menu.bounds = bounds;
    }
    // Called after the native frame is updated on the main thread.
    if let Ok(native) = window.ns_window() {
        let [x, y, w, h] = actions.unwrap_or_default();
        unsafe { keyline_set_context_cursor_region(native, bounds[0] + x, bounds[1] + y, w, h) };
    }
    // A menu growing against a screen edge may move under a stationary cursor.
    sync_pointer_position(window.app_handle());
}

fn sync_pointer_position(app: &AppHandle) {
    if let Some(event) = CGEvent::new(None) {
        let p = CGEvent::location(Some(&event));
        pointer_moved(app, Point { x: p.x, y: p.y });
    }
}

pub(crate) fn is_passive_menu() -> bool {
    PASSIVE_MENU_OPEN.load(Ordering::Relaxed)
}

fn sync_pointer_monitors(app: &AppHandle) {
    POINTER_MONITORS.with_borrow_mut(|monitors| {
        if !is_passive_menu() {
            unsafe { keyline_set_context_cursor_region(std::ptr::null_mut(), 0.0, 0.0, 0.0, 0.0) };
            for token in monitors.drain(..) {
                // These tokens come from the matching NSEvent monitor registration below.
                unsafe { NSEvent::removeMonitor(&token); }
            }
            return;
        }
        if monitors.is_empty() {
            // AppKit delivers movement to either this process or the source app while
            // the menu is open without focus. Neither observer consumes the event.
            let mask = NSEventMask::MouseMoved;
            let handle = app.clone();
            let global = RcBlock::new(move |event: NonNull<NSEvent>| observe_pointer(&handle, event));
            monitors.extend(NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &global));
            let handle = app.clone();
            let local = RcBlock::new(move |event: NonNull<NSEvent>| {
                observe_pointer(&handle, event);
                event.as_ptr()
            });
            monitors.extend(unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &local) });
        }
        sync_pointer_position(app);
    });
}

fn observe_pointer(app: &AppHandle, event: NonNull<NSEvent>) {
    // AppKit retains the NSEvent for the duration of the monitor callback.
    if let Some(event) = unsafe { event.as_ref() }.CGEvent() {
        let p = CGEvent::location(Some(&event));
        pointer_moved(app, Point { x: p.x, y: p.y });
    }
}

pub(super) fn pointer_moved(app: &AppHandle, point: Point) {
    let Ok(mut menu) = PASSIVE_MENU.lock() else { return; };
    let Some(current) = menu.as_mut() else { return; };
    let [left, top, right, bottom] = current.bounds;
    let local = ((left..right).contains(&point.x) && (top..bottom).contains(&point.y))
        .then_some([point.x - left, point.y - top]);
    if current.pointer == local { return; }
    current.pointer = local;
    let id = current.context_id.clone();
    drop(menu);
    // Held right-button gestures arrive on the event-tap thread, ordinary
    // motion on AppKit's main thread. Both update the same native cursor.
    let _ = app.run_on_main_thread(|| unsafe { keyline_refresh_context_cursor() });
    let position = local.map(|[x, y]| serde_json::json!({ "x": x, "y": y }));
    let _ = app.emit_to("context", "context-menu-pointer", serde_json::json!({
        "contextId": id, "position": position,
    }));
}

pub(super) fn mouse_down(app: &AppHandle, point: Point) -> bool {
    let Ok(mut menu) = PASSIVE_MENU.try_lock() else {
        return false;
    };
    let Some(current) = menu.as_ref() else {
        return false;
    };
    let [left, top, right, bottom] = current.bounds;
    if (left..right).contains(&point.x) && (top..bottom).contains(&point.y) {
        return true;
    }
    let dismissed = menu.take().map(|current| current.context_id);
    PASSIVE_MENU_OPEN.store(false, Ordering::Relaxed);
    drop(menu);
    if let Some(id) = dismissed {
        crate::launcher::context_menu_input(app, id, None);
    }
    false
}

#[derive(Default)]
pub(super) struct MenuKeys {
    swallowed: [bool; 5],
}

impl MenuKeys {
    pub(super) fn reset(&mut self) {
        self.swallowed.fill(false);
    }

    pub(super) fn handle(&mut self, app: &AppHandle, kind: u32, event: *mut c_void) -> bool {
        let code = unsafe { CGEventGetIntegerValueField(event, KEY_CODE_FIELD) };
        let matched = match code {
            53 => Some((0, "Escape")),
            36 => Some((1, "Enter")),
            76 => Some((2, "Enter")),
            125 => Some((3, "ArrowDown")),
            126 => Some((4, "ArrowUp")),
            _ => None,
        };
        if kind == KEY_UP {
            if let Some((slot, _)) = matched {
                return std::mem::take(&mut self.swallowed[slot]);
            }
            return false;
        }
        let Ok(mut menu) = PASSIVE_MENU.try_lock() else {
            return false;
        };
        let repeating = unsafe { CGEventGetIntegerValueField(event, KEY_REPEAT_FIELD) != 0 };
        let suppressed = matched.is_some_and(|(slot, _)| self.swallowed[slot]);
        let Some(current) = menu.as_ref() else {
            return repeating && suppressed;
        };
        let plain = unsafe { CGEventGetFlags(event) } & KEY_MODIFIERS == 0;
        if let Some((slot, key)) = matched.filter(|_| plain) {
            self.swallowed[slot] = true;
            if !repeating || matches!(key, "ArrowDown" | "ArrowUp") {
                let id = current.context_id.clone();
                drop(menu);
                crate::launcher::context_menu_input(app, id, Some(key));
            }
            return true;
        }
        // Ordinary input still goes to the source application.
        let dismissed = menu.take().map(|current| current.context_id);
        PASSIVE_MENU_OPEN.store(false, Ordering::Relaxed);
        drop(menu);
        if let Some(id) = dismissed {
            crate::launcher::context_menu_input(app, id, None);
        }
        false
    }
}
