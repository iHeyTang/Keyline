use std::{
    collections::BTreeSet,
    ffi::c_void,
    ptr,
    sync::atomic::{AtomicBool, AtomicU16, Ordering},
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
const CONTROL: u64 = 1 << 18;
const OPTION: u64 = 1 << 19;
const SHIFT: u64 = 1 << 17;
const SECONDARY_FN: u64 = 1 << 23;
const OTHER_MODIFIERS: u64 = SHIFT | CONTROL | OPTION | SECONDARY_FN;
const LEFT_COMMAND: u16 = 55;
const RIGHT_COMMAND: u16 = 54;
pub(super) const RIGHT_OPTION: u16 = 61;
pub(super) const LEFT_OPTION: u16 = 58;
pub(super) const RIGHT_CONTROL: u16 = 62;
pub(super) const FN_KEY: u16 = 63;
const MAX_HOLD: Duration = Duration::from_millis(300);
const MAX_GAP: Duration = Duration::from_millis(350);
const MAX_SEQUENCE: Duration = Duration::from_millis(480);
const PTT_HOLD_THRESHOLD: Duration = Duration::from_millis(260);

static SELECTED: AtomicBool = AtomicBool::new(false);
static PTT_ENABLED: AtomicBool = AtomicBool::new(false);
static PTT_KEY_CODE: AtomicU16 = AtomicU16::new(RIGHT_OPTION);

pub(super) fn set_selected(selected: bool) {
    SELECTED.store(selected, Ordering::Release);
}

pub(super) fn set_ptt_config(enabled: bool, key_code: u16) {
    PTT_KEY_CODE.store(key_code, Ordering::Release);
    PTT_ENABLED.store(enabled, Ordering::Release);
}

fn want_tap() -> bool {
    SELECTED.load(Ordering::Acquire) || PTT_ENABLED.load(Ordering::Acquire)
}

fn modifier_flag_for_key(key_code: u16) -> u64 {
    match key_code {
        LEFT_OPTION | RIGHT_OPTION => OPTION,
        LEFT_COMMAND | RIGHT_COMMAND => COMMAND,
        RIGHT_CONTROL => CONTROL,
        FN_KEY => SECONDARY_FN,
        _ => OPTION,
    }
}

fn can_listen() -> bool {
    unsafe { CGPreflightListenEventAccess() || AXIsProcessTrusted() != 0 }
}

pub(super) fn start(app: AppHandle) -> Result<(), String> {
    thread::Builder::new()
        .name("launcher-command-tap".into())
        .spawn(move || loop {
            if want_tap() && can_listen() && !crate::coexistence::is_yielding() {
                monitor(&app);
            }
            thread::sleep(Duration::from_secs(1));
        })
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn report_availability(app: &AppHandle, ready: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        super::double_command_availability(&handle, ready);
        super::ptt_availability(&handle, ready);
    });
}

fn monitor(app: &AppHandle) {
    let mut state = Tap {
        app,
        port: ptr::null_mut(),
        gesture: DoubleTap::default(),
        ptt: HoldToTalk::default(),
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
            while want_tap()
                && CGEventTapIsEnabled(port)
                && can_listen()
                && !crate::coexistence::is_yielding()
            {
                let slice = if state.ptt.is_pending() { 0.05 } else { 0.5 };
                CFRunLoopRunInMode(mode, slice, 0);
                if PTT_ENABLED.load(Ordering::Acquire) && state.ptt.tick(Instant::now()) {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || super::ptt_started(&handle));
                }
            }
            if state.ptt.reset_active() {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || super::ptt_stopped(&handle));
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
    ptt: HoldToTalk,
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
        if state.ptt.reset_active() {
            let app = state.app.clone();
            let _ = state.app.run_on_main_thread(move || super::ptt_stopped(&app));
        }
        state.held_keys.clear();
        if want_tap() && can_listen() {
            unsafe { CGEventTapEnable(state.port, true) };
        }
        return event;
    }
    if event.is_null() || !want_tap() || crate::coexistence::is_yielding() {
        return event;
    }

    match event_type {
        KEY_DOWN => {
            state.held_keys.insert(key_code(event));
            state.gesture.interrupt();
            state.ptt.interrupt_pending();
        }
        KEY_UP => {
            state.held_keys.remove(&key_code(event));
        }
        FLAGS_CHANGED => {
            state
                .held_keys
                .retain(|key| unsafe { CGEventSourceKeyState(COMBINED_SESSION_STATE, *key) });
            let flags = unsafe { CGEventGetFlags(event) };
            let code = key_code(event);
            let now = Instant::now();

            if SELECTED.load(Ordering::Acquire) {
                let command_down = flags & COMMAND != 0;
                let command_alone = flags & OTHER_MODIFIERS == 0 && state.held_keys.is_empty();
                if state
                    .gesture
                    .flags_changed(code, command_down, command_alone, now)
                {
                    let app = state.app.clone();
                    let _ = state
                        .app
                        .run_on_main_thread(move || super::double_command_detected(&app));
                }
            }

            if PTT_ENABLED.load(Ordering::Acquire) {
                let target_key = PTT_KEY_CODE.load(Ordering::Acquire);
                let target_flag = modifier_flag_for_key(target_key);
                let all_mod_flags = COMMAND | CONTROL | OPTION | SHIFT | SECONDARY_FN;
                let target_down = flags & target_flag != 0;
                let target_alone =
                    (flags & (all_mod_flags & !target_flag)) == 0 && state.held_keys.is_empty();
                match state
                    .ptt
                    .flags_changed(code, target_key, target_down, target_alone, now)
                {
                    Some(PttEvent::Stopped) => {
                        let app = state.app.clone();
                        let _ = state.app.run_on_main_thread(move || super::ptt_stopped(&app));
                    }
                    None => {}
                }
            }
        }
        LEFT_DOWN | RIGHT_DOWN | OTHER_DOWN | SCROLL_WHEEL => {
            state.gesture.interrupt();
            state.ptt.interrupt_pending();
        }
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

#[derive(Debug, PartialEq, Eq)]
enum PttEvent {
    Stopped,
}

#[derive(Default)]
struct HoldToTalk {
    pending_since: Option<(u16, Instant)>,
    active_key: Option<u16>,
}

impl HoldToTalk {
    fn is_pending(&self) -> bool {
        self.pending_since.is_some()
    }

    fn interrupt_pending(&mut self) {
        self.pending_since = None;
    }

    fn reset_active(&mut self) -> bool {
        self.pending_since = None;
        self.active_key.take().is_some()
    }

    fn tick(&mut self, now: Instant) -> bool {
        if self.active_key.is_some() {
            return false;
        }
        if let Some((key, pressed_at)) = self.pending_since {
            if now.saturating_duration_since(pressed_at) >= PTT_HOLD_THRESHOLD {
                self.pending_since = None;
                self.active_key = Some(key);
                return true;
            }
        }
        false
    }

    fn flags_changed(
        &mut self,
        key: u16,
        target_key: u16,
        target_down: bool,
        target_alone: bool,
        now: Instant,
    ) -> Option<PttEvent> {
        if let Some(active) = self.active_key {
            if !target_down || key == active && !target_down {
                self.active_key = None;
                self.pending_since = None;
                return Some(PttEvent::Stopped);
            }
            return None;
        }

        if key != target_key || !target_alone {
            self.pending_since = None;
            return None;
        }

        if target_down {
            if self.pending_since.is_none() {
                self.pending_since = Some((key, now));
            }
        } else {
            self.pending_since = None;
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hold_to_talk_triggers_after_threshold_and_stops_on_release() {
        let mut ptt = HoldToTalk::default();
        let start = Instant::now();
        assert_eq!(ptt.flags_changed(RIGHT_OPTION, RIGHT_OPTION, true, true, start), None);
        assert!(ptt.is_pending());
        assert!(!ptt.tick(start + Duration::from_millis(100)));
        assert!(ptt.tick(start + PTT_HOLD_THRESHOLD));
        assert!(!ptt.is_pending());
        assert!(!ptt.tick(start + PTT_HOLD_THRESHOLD + Duration::from_millis(50)));
        assert_eq!(
            ptt.flags_changed(
                RIGHT_OPTION,
                RIGHT_OPTION,
                false,
                true,
                start + PTT_HOLD_THRESHOLD + Duration::from_millis(200)
            ),
            Some(PttEvent::Stopped)
        );
    }

    #[test]
    fn hold_to_talk_ignores_short_taps_and_interrupted_chords() {
        let mut ptt = HoldToTalk::default();
        let start = Instant::now();
        ptt.flags_changed(RIGHT_OPTION, RIGHT_OPTION, true, true, start);
        // Short tap released before threshold
        assert_eq!(
            ptt.flags_changed(RIGHT_OPTION, RIGHT_OPTION, false, true, start + Duration::from_millis(120)),
            None
        );
        assert!(!ptt.tick(start + Duration::from_millis(400)));

        // Chord interrupted by ordinary key press
        ptt.flags_changed(RIGHT_OPTION, RIGHT_OPTION, true, true, start + Duration::from_millis(500));
        ptt.interrupt_pending();
        assert!(!ptt.tick(start + Duration::from_millis(900)));
    }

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
