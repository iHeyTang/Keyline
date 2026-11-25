use std::{ffi::c_void, sync::Mutex};

use tauri::AppHandle;

use super::Point;

pub(super) const KEY_DOWN: u32 = 10;
pub(super) const KEY_UP: u32 = 11;
const KEY_REPEAT_FIELD: u32 = 8;
const KEY_CODE_FIELD: u32 = 9;
const KEY_MODIFIERS: u64 = (1 << 17) | (1 << 18) | (1 << 19) | (1 << 20) | (1 << 23);

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventGetIntegerValueField(event: *mut c_void, field: u32) -> i64;
    fn CGEventGetFlags(event: *mut c_void) -> u64;
}

struct PassiveMenu {
    context_id: String,
    // Quartz screen coordinates of the visible surface, in logical points.
    bounds: [f64; 4],
}

static PASSIVE_MENU: Mutex<Option<PassiveMenu>> = Mutex::new(None);

pub(crate) fn set_passive_menu(context: Option<(String, [f64; 4])>) {
    if let Ok(mut menu) = PASSIVE_MENU.lock() {
        *menu = context.map(|(context_id, bounds)| PassiveMenu { context_id, bounds });
    }
}

pub(crate) fn resize_passive_menu(bounds: [f64; 4]) {
    if let Ok(mut menu) = PASSIVE_MENU.lock() {
        if let Some(menu) = menu.as_mut() {
            menu.bounds = bounds;
        }
    }
}

pub(crate) fn is_passive_menu() -> bool {
    PASSIVE_MENU.lock().is_ok_and(|menu| menu.is_some())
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
        drop(menu);
        if let Some(id) = dismissed {
            crate::launcher::context_menu_input(app, id, None);
        }
        false
    }
}
