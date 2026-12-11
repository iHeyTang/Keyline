use std::{
    collections::BTreeSet,
    ffi::c_void,
    ptr,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

use tauri::AppHandle;

type CfRef = *mut c_void;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopDefaultMode: CfRef;
    fn CFRelease(object: CfRef);
    fn CFMachPortCreateRunLoopSource(allocator: CfRef, port: CfRef, order: isize) -> CfRef;
    fn CFRunLoopGetCurrent() -> CfRef;
    fn CFRunLoopAddSource(run_loop: CfRef, source: CfRef, mode: CfRef);
    fn CFRunLoopRemoveSource(run_loop: CfRef, source: CfRef, mode: CfRef);
    fn CFRunLoopRunInMode(mode: CfRef, seconds: f64, return_after_source: u8) -> i32;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
    fn CGEventTapCreate(
        tap: u32,
        place: u32,
        options: u32,
        mask: u64,
        callback: extern "C" fn(CfRef, u32, CfRef, CfRef) -> CfRef,
        state: CfRef,
    ) -> CfRef;
    fn CGEventTapEnable(tap: CfRef, enabled: bool);
    fn CGEventTapIsEnabled(tap: CfRef) -> bool;
    fn CGEventGetFlags(event: CfRef) -> u64;
    fn CGEventGetIntegerValueField(event: CfRef, field: u32) -> i64;
    fn CGEventSourceKeyState(state: i32, key_code: u16) -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
}

const SESSION_TAP: u32 = 1;
const HEAD_INSERT: u32 = 0;
const LISTEN_ONLY: u32 = 1;
const COMBINED_SESSION_STATE: i32 = 0;
const LEFT_DOWN: u32 = 1;
const RIGHT_DOWN: u32 = 3;
const KEY_DOWN: u32 = 10;
const KEY_UP: u32 = 11;
const FLAGS_CHANGED: u32 = 12;
const SCROLL_WHEEL: u32 = 22;
const OTHER_DOWN: u32 = 25;
const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;
const EVENT_KEY_CODE: u32 = 9;
const COMMAND: u64 = 1 << 20;
const OTHER_MODIFIERS: u64 = (1 << 17) | (1 << 18) | (1 << 19) | (1 << 23);
const LEFT_COMMAND: u16 = 55;
const RIGHT_COMMAND: u16 = 54;
const MAX_HOLD: Duration = Duration::from_millis(300);
const MAX_GAP: Duration = Duration::from_millis(350);
const MAX_SEQUENCE: Duration = Duration::from_millis(480);

static SELECTED: AtomicBool = AtomicBool::new(false);

pub(super) fn set_selected(selected: bool) {
    SELECTED.store(selected, Ordering::Release);
}

fn can_listen() -> bool {
    unsafe { CGPreflightListenEventAccess() || AXIsProcessTrusted() != 0 }
}

pub(super) fn start(app: AppHandle) -> Result<(), String> {
    thread::Builder::new()
        .name("launcher-command-tap".into())
        .spawn(move || loop {
            if SELECTED.load(Ordering::Acquire)
                && can_listen()
                && !crate::coexistence::is_yielding()
            {
                monitor(&app);
            }
            thread::sleep(Duration::from_secs(1));
        })
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn report_availability(app: &AppHandle, ready: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || super::double_command_availability(&handle, ready));
}

fn monitor(app: &AppHandle) {
    let mut state = Tap {
        app,
        port: ptr::null_mut(),
        gesture: DoubleTap::default(),
        held_keys: BTreeSet::new(),
    };
    unsafe {
        let mut mask = (1 << KEY_DOWN) | (1 << KEY_UP) | (1 << FLAGS_CHANGED);
        // Quartz can remove disallowed events from the mask. If only Accessibility
        // is enabled, a mouse-only result must not look like a working keyboard tap.
        if CGPreflightListenEventAccess() {
            mask |= (1 << LEFT_DOWN) | (1 << RIGHT_DOWN) | (1 << SCROLL_WHEEL) | (1 << OTHER_DOWN);
        }
        let port = CGEventTapCreate(
            SESSION_TAP,
            HEAD_INSERT,
            LISTEN_ONLY,
            mask,
            observe_event,
            (&mut state as *mut Tap).cast(),
        );
        if port.is_null() {
            return;
        }
        state.port = port;

        let source = CFMachPortCreateRunLoopSource(ptr::null_mut(), port, 0);
        if source.is_null() {
            CFRelease(port);
            return;
        }
        let mode = kCFRunLoopDefaultMode;
        let run_loop = CFRunLoopGetCurrent();
        CFRunLoopAddSource(run_loop, source, mode);
        CGEventTapEnable(port, true);
        if CGEventTapIsEnabled(port) {
            report_availability(app, true);
            while SELECTED.load(Ordering::Acquire)
                && CGEventTapIsEnabled(port)
                && can_listen()
                && !crate::coexistence::is_yielding()
            {
                CFRunLoopRunInMode(mode, 1.0, 0);
            }
            report_availability(app, false);
        }
        CFRunLoopRemoveSource(run_loop, source, mode);
        CFRelease(source);
        CFRelease(port);
    }
}

struct Tap<'a> {
    app: &'a AppHandle,
    port: CfRef,
    gesture: DoubleTap,
    held_keys: BTreeSet<u16>,
}

extern "C" fn observe_event(_: CfRef, event_type: u32, event: CfRef, user_data: CfRef) -> CfRef {
    // The owning run loop invokes callbacks synchronously while its stack frame is alive.
    let state = unsafe { &mut *user_data.cast::<Tap>() };
    if matches!(
        event_type,
        TAP_DISABLED_BY_TIMEOUT | TAP_DISABLED_BY_USER_INPUT
    ) {
        state.gesture = DoubleTap::default();
        state.held_keys.clear();
        if SELECTED.load(Ordering::Acquire) && can_listen() {
            unsafe { CGEventTapEnable(state.port, true) };
        }
        return event;
    }
    if event.is_null()
        || !SELECTED.load(Ordering::Acquire)
        || crate::coexistence::is_yielding()
    {
        return event;
    }

    match event_type {
        KEY_DOWN => {
            state.held_keys.insert(key_code(event));
            state.gesture.interrupt();
        }
        KEY_UP => {
            state.held_keys.remove(&key_code(event));
        }
        FLAGS_CHANGED => {
            state
                .held_keys
                .retain(|key| unsafe { CGEventSourceKeyState(COMBINED_SESSION_STATE, *key) });
            let flags = unsafe { CGEventGetFlags(event) };
            let command_down = flags & COMMAND != 0;
            let command_alone = flags & OTHER_MODIFIERS == 0 && state.held_keys.is_empty();
            if state.gesture.flags_changed(
                key_code(event),
                command_down,
                command_alone,
                Instant::now(),
            ) {
                let app = state.app.clone();
                let _ = state
                    .app
                    .run_on_main_thread(move || super::double_command_detected(&app));
            }
        }
        LEFT_DOWN | RIGHT_DOWN | OTHER_DOWN | SCROLL_WHEEL => state.gesture.interrupt(),
        _ => {}
    }
    event
}

fn key_code(event: CfRef) -> u16 {
    unsafe { CGEventGetIntegerValueField(event, EVENT_KEY_CODE) as u16 }
}

#[derive(Default)]
struct DoubleTap {
    command_down: bool,
    current_press: Option<(u16, Instant)>,
    previous_release: Option<Instant>,
}

impl DoubleTap {
    fn interrupt(&mut self) {
        self.current_press = None;
        self.previous_release = None;
    }

    fn flags_changed(&mut self, key: u16, down: bool, alone: bool, now: Instant) -> bool {
        let was_down = std::mem::replace(&mut self.command_down, down);
        if !matches!(key, LEFT_COMMAND | RIGHT_COMMAND) || !alone || down == was_down {
            self.interrupt();
            return false;
        }

        if down {
            if self
                .previous_release
                .is_some_and(|release| now - release > MAX_GAP)
            {
                self.previous_release = None;
            }
            self.current_press = Some((key, now));
            return false;
        }

        let valid = self
            .current_press
            .take()
            .is_some_and(|(pressed_key, pressed_at)| {
                key == pressed_key && now - pressed_at <= MAX_HOLD
            });
        if !valid {
            self.previous_release = None;
            return false;
        }
        if self
            .previous_release
            .is_some_and(|release| now - release <= MAX_SEQUENCE)
        {
            self.previous_release = None;
            return true;
        }
        self.previous_release = Some(now);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completes_two_short_command_taps_once() {
        for key in [LEFT_COMMAND, RIGHT_COMMAND] {
            let mut gesture = DoubleTap::default();
            let start = Instant::now();
            let other_key = LEFT_COMMAND + RIGHT_COMMAND - key;
            assert!(!gesture.flags_changed(key, true, true, start));
            assert!(!gesture.flags_changed(key, false, true, start + Duration::from_millis(70)));
            assert!(!gesture.flags_changed(
                other_key,
                true,
                true,
                start + Duration::from_millis(140)
            ));
            assert!(gesture.flags_changed(
                other_key,
                false,
                true,
                start + Duration::from_millis(210)
            ));
            assert!(!gesture.flags_changed(key, true, true, start + Duration::from_millis(280)));
            assert!(!gesture.flags_changed(key, false, true, start + Duration::from_millis(350)));
        }
    }

    #[test]
    fn rejects_modified_keys_overlapping_command_keys_and_interrupted_taps() {
        let mut gesture = DoubleTap::default();
        let now = Instant::now();
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, now));
        gesture.interrupt();
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, true, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, now));
        assert!(!gesture.flags_changed(RIGHT_COMMAND, true, true, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, now));
        assert!(!gesture.flags_changed(RIGHT_COMMAND, false, true, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, false, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, false, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, true, now));
        gesture.interrupt();
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, now));
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, true, now));
    }

    #[test]
    fn long_holds_and_gaps_do_not_combine_into_a_gesture() {
        let mut gesture = DoubleTap::default();
        let start = Instant::now();
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, start));
        let later = start + MAX_HOLD + Duration::from_millis(1);
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, true, later));
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, later));
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, true, later));
        let later = later + MAX_GAP + Duration::from_millis(1);
        assert!(!gesture.flags_changed(LEFT_COMMAND, true, true, later));
        assert!(!gesture.flags_changed(LEFT_COMMAND, false, true, later));
    }
}
