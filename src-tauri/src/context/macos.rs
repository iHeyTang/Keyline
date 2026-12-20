use std::{
    collections::VecDeque,
    ffi::{c_void, CStr},
    mem,
    ptr::{self, NonNull},
    sync::{atomic::Ordering, mpsc::SyncSender},
    thread,
    time::{Duration, Instant},
};

use objc2::rc::autoreleasepool;
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_foundation::{NSPoint, NSRect, NSSize};

use super::{
    selected_text, ContextDemand, ContextField, ContextElement, ContextPage, ContextSnapshot, ContextWindow, Gesture, Point,
    CONFIGURED, INSTALLED, SELECTION_LIMIT,
};

#[path = "macos_image.rs"]
mod image;
#[path = "macos_input.rs"]
pub(super) mod input;

type Ref = *mut c_void;

#[repr(C)]
struct CfRange {
    location: isize,
    length: isize,
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopDefaultMode: Ref;
    fn CFRetain(object: Ref) -> Ref;
    fn CFRelease(object: Ref);
    fn CFGetTypeID(object: Ref) -> usize;
    fn CFEqual(left: Ref, right: Ref) -> u8;
    fn CFMachPortCreateRunLoopSource(allocator: Ref, port: Ref, order: isize) -> Ref;
    fn CFRunLoopGetCurrent() -> Ref;
    fn CFRunLoopAddSource(run_loop: Ref, source: Ref, mode: Ref);
    fn CFRunLoopRemoveSource(run_loop: Ref, source: Ref, mode: Ref);
    fn CFRunLoopRunInMode(mode: Ref, seconds: f64, return_after_source: u8) -> i32;
    fn CFStringCreateWithCString(
        allocator: Ref,
        value: *const std::ffi::c_char,
        encoding: u32,
    ) -> Ref;
    fn CFStringGetTypeID() -> usize;
    fn CFStringGetLength(value: Ref) -> isize;
    fn CFStringGetCharacters(value: Ref, range: CfRange, buffer: *mut u16);
    fn CFURLGetTypeID() -> usize;
    fn CFURLGetString(value: Ref) -> Ref;
    fn CFURLCreateWithString(allocator: Ref, url_string: Ref, base_url: Ref) -> Ref;
    fn CFURLCreateFilePathURL(allocator: Ref, url: Ref, error: *mut Ref) -> Ref;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetCount(array: Ref) -> isize;
    fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGEventTapCreate(
        tap: u32,
        place: u32,
        options: u32,
        mask: u64,
        callback: extern "C" fn(Ref, u32, Ref, Ref) -> Ref,
        state: Ref,
    ) -> Ref;
    fn CGEventGetLocation(event: Ref) -> NSPoint;
    fn CGEventTapEnable(tap: Ref, enabled: bool);
    fn CGEventTapPostEvent(proxy: Ref, event: Ref);
    fn CGEventTapIsEnabled(tap: Ref) -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXUIElementCreateSystemWide() -> Ref;
    fn AXUIElementCreateApplication(pid: i32) -> Ref;
    fn AXUIElementGetTypeID() -> usize;
    fn AXUIElementSetMessagingTimeout(element: Ref, seconds: f32) -> i32;
    fn AXUIElementCopyElementAtPosition(element: Ref, x: f32, y: f32, result: *mut Ref) -> i32;
    fn AXUIElementCopyAttributeValue(element: Ref, attribute: Ref, result: *mut Ref) -> i32;
    fn AXUIElementCopyParameterizedAttributeValue(
        element: Ref,
        attribute: Ref,
        parameter: Ref,
        result: *mut Ref,
    ) -> i32;
    fn AXUIElementCopyAttributeValues(
        element: Ref,
        attribute: Ref,
        index: isize,
        max_values: isize,
        result: *mut Ref,
    ) -> i32;
    fn AXUIElementGetPid(element: Ref, pid: *mut i32) -> i32;
    fn AXValueCreate(kind: u32, value: *const c_void) -> Ref;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: Ref, kind: u32, output: Ref) -> u8;
}

const SESSION_TAP: u32 = 1;
const HEAD_INSERT: u32 = 0;
const FILTER_EVENTS: u32 = 0;
const LEFT_DOWN: u32 = 1;
const RIGHT_DOWN: u32 = 3;
const RIGHT_UP: u32 = 4;
const MOUSE_MOVED: u32 = 5;
const RIGHT_DRAG: u32 = 7;
const OTHER_DOWN: u32 = 25;
const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;
const UTF8_ENCODING: u32 = 0x0800_0100;
const CAPTURE_BUDGET: Duration = Duration::from_millis(650);
const WINDOW_BUDGET: Duration = Duration::from_millis(130);
const ANCESTOR_LIMIT: usize = 20;
const WINDOW_DEPTH_LIMIT: usize = 5;
const WINDOW_NODE_LIMIT: usize = 48;
const WINDOW_ELEMENTS_LIMIT: usize = 24;
const WINDOW_CHILD_LIMIT: usize = 10;
const NAME_LIMIT: usize = 256;
const URL_LIMIT: usize = 2_048;
const HIT_RETRY_DELAY: Duration = Duration::from_millis(25);
const AX_CANNOT_COMPLETE: i32 = -25_204;
const AX_NOT_IMPLEMENTED: i32 = -25_208;
const AX_NO_VALUE: i32 = -25_212;
const AX_CF_RANGE: u32 = 4;

struct CfObject(NonNull<c_void>);

impl CfObject {
    fn from_owned(ptr: Ref) -> Option<Self> {
        NonNull::new(ptr).map(Self)
    }

    fn as_ptr(&self) -> Ref {
        self.0.as_ptr()
    }
}

impl Drop for CfObject {
    fn drop(&mut self) {
        unsafe { CFRelease(self.as_ptr()) };
    }
}

struct MouseTap {
    port: Ref,
    gesture: Gesture<CfObject>,
    captures: SyncSender<(Point, Instant)>,
    app: tauri::AppHandle,
    menu_keys: input::MenuKeys,
}

pub(super) fn permissions() -> (bool, bool) {
    unsafe { (AXIsProcessTrusted() != 0, CGPreflightListenEventAccess()) }
}

pub(super) fn start(captures: SyncSender<(Point, Instant)>, app: tauri::AppHandle) -> Result<(), String> {
    thread::Builder::new()
        .name("context-mouse".into())
        .spawn(move || loop {
            if unsafe { AXIsProcessTrusted() != 0 } && !crate::coexistence::is_yielding() {
                run_tap(captures.clone(), app.clone());
            }
            thread::sleep(Duration::from_secs(1));
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn run_tap(captures: SyncSender<(Point, Instant)>, app: tauri::AppHandle) {
    let mut state = MouseTap {
        port: ptr::null_mut(),
        gesture: Gesture::Idle,
        captures,
        app,
        menu_keys: input::MenuKeys::default(),
    };
    unsafe {
        let mut mask = (1 << RIGHT_DOWN)
            | (1 << RIGHT_UP)
            | (1 << MOUSE_MOVED)
            | (1 << RIGHT_DRAG)
            | (1 << LEFT_DOWN)
            | (1 << OTHER_DOWN);
        if CGPreflightListenEventAccess() {
            mask |= (1 << input::KEY_DOWN) | (1 << input::KEY_UP);
        }
        let Some(port) = CfObject::from_owned(CGEventTapCreate(
            SESSION_TAP,
            HEAD_INSERT,
            FILTER_EVENTS,
            mask,
            mouse_event,
            (&mut state as *mut MouseTap).cast(),
        )) else {
            return;
        };
        state.port = port.as_ptr();
        let Some(source) = CfObject::from_owned(CFMachPortCreateRunLoopSource(
            ptr::null_mut(),
            port.as_ptr(),
            0,
        )) else {
            return;
        };
        let mode = kCFRunLoopDefaultMode;
        let run_loop = CFRunLoopGetCurrent();
        CFRunLoopAddSource(run_loop, source.as_ptr(), mode);
        CGEventTapEnable(port.as_ptr(), true);
        while CGEventTapIsEnabled(port.as_ptr()) && !crate::coexistence::is_yielding() {
            INSTALLED.store(true, Ordering::Relaxed);
            let wait = match &state.gesture {
                Gesture::Pending { deadline, .. } => {
                    deadline.checked_duration_since(Instant::now()).unwrap_or(HOLD_POLL)
                }
                _ => Duration::from_secs(1),
            };
            CFRunLoopRunInMode(mode, wait.as_secs_f64(), 1);
            if !crate::coexistence::is_yielding() {
                state.gesture.trigger(&state.captures);
            }
        }
        INSTALLED.store(false, Ordering::Relaxed);
        CFRunLoopRemoveSource(run_loop, source.as_ptr(), mode);
    }
}

const HOLD_POLL: Duration = Duration::from_millis(16);

extern "C" fn mouse_event(proxy: Ref, kind: u32, event: Ref, state: Ref) -> Ref {
    // Quartz invokes this callback only on the owning run loop.
    let state = unsafe { &mut *state.cast::<MouseTap>() };
    if crate::coexistence::is_yielding() {
        state.gesture = Gesture::Idle;
        state.menu_keys.reset();
        return event;
    }
    if matches!(kind, TAP_DISABLED_BY_TIMEOUT | TAP_DISABLED_BY_USER_INPUT) {
        state.gesture = Gesture::Idle;
        state.menu_keys.reset();
        if unsafe { AXIsProcessTrusted() != 0 } {
            unsafe { CGEventTapEnable(state.port, true) };
        }
        return event;
    }
    if event.is_null() {
        return event;
    }
    if matches!(kind, input::KEY_DOWN | input::KEY_UP) {
        return if state.menu_keys.handle(&state.app, kind, event) { ptr::null_mut() } else { event };
    }
    if kind == MOUSE_MOVED {
        if input::is_passive_menu() {
            let location = unsafe { CGEventGetLocation(event) };
            input::pointer_moved(
                &state.app,
                Point {
                    x: location.x,
                    y: location.y,
                },
            );
        }
        return event;
    }
    let location = unsafe { CGEventGetLocation(event) };
    let point = Point {
        x: location.x,
        y: location.y,
    };
    let inside_menu = matches!(kind, LEFT_DOWN | RIGHT_DOWN | OTHER_DOWN)
        && input::mouse_down(&state.app, point);

    match kind {
        RIGHT_DOWN
            if !inside_menu && matches!(state.gesture, Gesture::Idle) && CONFIGURED.load(Ordering::Relaxed) =>
        {
            extern "C" {
                fn keyline_browser_press_hit(event: Ref) -> bool;
                fn CGEventGetFlags(event: Ref) -> u64;
            }
            let browser = unsafe { keyline_browser_press_hit(event) };
            // Modified clicks and site exceptions never enter the hold timer.
            const MOUSE_MODIFIERS: u64 = 0x1e0000; // Shift, Control, Option, Command
            if browser && (crate::browser::dispatch::disabled() ||
                unsafe { CGEventGetFlags(event) } & MOUSE_MODIFIERS != 0) {
                return event;
            }
            if let Some(down) = CfObject::from_owned(unsafe { CFRetain(event) }) {
                state.gesture.press(point, down, browser);
                return ptr::null_mut();
            }
        }
        RIGHT_UP => match mem::take(&mut state.gesture) {
            Gesture::Pending { down, .. } => unsafe { CGEventTapPostEvent(proxy, down.as_ptr()) },
            Gesture::Triggered => return ptr::null_mut(),
            _ => {}
        },
        RIGHT_DRAG if matches!(state.gesture, Gesture::Triggered) => {
            input::pointer_moved(&state.app, point);
            return ptr::null_mut();
        }
        RIGHT_DRAG if state.gesture.crossed_tolerance(point) => {
            replay_down(proxy, &mut state.gesture)
        }
        RIGHT_DRAG if matches!(state.gesture, Gesture::Pending { .. }) => return ptr::null_mut(),
        LEFT_DOWN | OTHER_DOWN => replay_down(proxy, &mut state.gesture),
        _ => {}
    }
    event
}

fn replay_down(proxy: Ref, gesture: &mut Gesture<CfObject>) {
    if let Some(down) = gesture.forward_pending() {
        unsafe { CGEventTapPostEvent(proxy, down.as_ptr()) };
    }
}

fn ax_attribute_name(attribute: &CStr) -> Option<CfObject> {
    CfObject::from_owned(unsafe {
        CFStringCreateWithCString(ptr::null_mut(), attribute.as_ptr(), UTF8_ENCODING)
    })
}

fn cf_string(value: Ref, limit: usize) -> Option<String> {
    unsafe {
        if value.is_null() || CFGetTypeID(value) != CFStringGetTypeID() {
            return None;
        }
        let length = CFStringGetLength(value).min(limit as isize);
        if length <= 0 {
            return None;
        }
        let mut characters = vec![0; length as usize];
        CFStringGetCharacters(
            value,
            CfRange {
                location: 0,
                length,
            },
            characters.as_mut_ptr(),
        );
        Some(String::from_utf16_lossy(&characters))
    }
}

struct AxReader {
    deadline: Instant,
}

struct AxNode {
    element: CfObject,
    role: String,
}

impl AxReader {
    fn active(&self) -> bool {
        Instant::now() < self.deadline
    }

    fn attribute(&self, element: &CfObject, attribute: &CStr) -> Option<CfObject> {
        if !self.active() {
            return None;
        }
        let name = ax_attribute_name(attribute)?;
        let mut value = ptr::null_mut();
        if unsafe { AXUIElementCopyAttributeValue(element.as_ptr(), name.as_ptr(), &mut value) }
            != 0
        {
            return None;
        }
        CfObject::from_owned(value)
    }

    fn string(&self, element: &CfObject, attribute: &CStr, limit: usize) -> Option<String> {
        let value = self.attribute(element, attribute)?;
        cf_string(value.as_ptr(), limit)
    }

    fn parameterized_string(
        &self,
        element: &CfObject,
        attribute: &CStr,
        parameter: &CfObject,
    ) -> Option<String> {
        if !self.active() {
            return None;
        }
        let name = ax_attribute_name(attribute)?;
        let mut result = ptr::null_mut();
        if unsafe {
            AXUIElementCopyParameterizedAttributeValue(
                element.as_ptr(),
                name.as_ptr(),
                parameter.as_ptr(),
                &mut result,
            )
        } != 0
        {
            return None;
        }
        let value = CfObject::from_owned(result)?;
        selected_text(cf_string(value.as_ptr(), SELECTION_LIMIT * 2)?)
    }

    fn element(&self, element: &CfObject, attribute: &CStr) -> Option<CfObject> {
        let value = self.attribute(element, attribute)?;
        (unsafe { CFGetTypeID(value.as_ptr()) == AXUIElementGetTypeID() }).then_some(value)
    }

    fn label(&self, element: &CfObject, attribute: &CStr) -> Option<String> {
        self.string(element, attribute, NAME_LIMIT)
            .and_then(|value| {
                let value = value.trim();
                (!value.is_empty()).then(|| value.to_owned())
            })
    }

    fn url_string(&self, element: &CfObject, attribute: &CStr, limit: usize) -> Option<String> {
        let value = self.attribute(element, attribute)?;
        let is_cf_url = unsafe { CFGetTypeID(value.as_ptr()) == CFURLGetTypeID() };
        let raw_text = unsafe {
            let text = if is_cf_url {
                CFURLGetString(value.as_ptr())
            } else if CFGetTypeID(value.as_ptr()) == CFStringGetTypeID() {
                value.as_ptr()
            } else {
                return None;
            };
            if text.is_null() || CFStringGetLength(text) > limit as isize {
                return None;
            }
            cf_string(text, limit)?
        };
        if raw_text.starts_with("file:///.file/") {
            if is_cf_url {
                if let Some(path_url) = CfObject::from_owned(unsafe {
                    CFURLCreateFilePathURL(ptr::null_mut(), value.as_ptr(), ptr::null_mut())
                }) {
                    let resolved = unsafe { CFURLGetString(path_url.as_ptr()) };
                    if let Some(path_text) = cf_string(resolved, limit) {
                        return Some(path_text);
                    }
                }
            } else if let Some(path_text) = resolve_file_reference_url(&raw_text) {
                return Some(path_text);
            }
        }
        Some(raw_text)
    }

    fn web_url(&self, element: &CfObject, attribute: &CStr) -> Option<String> {
        let text = self.url_string(element, attribute, URL_LIMIT)?;
        let url = tauri::Url::parse(text.trim()).ok()?;
        (matches!(url.scheme(), "http" | "https")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none())
        .then(|| url.to_string())
    }

    fn frame(&self, element: &CfObject) -> Option<NSRect> {
        fn read<T>(value: &CfObject, kind: u32, output: &mut T) -> bool {
            unsafe {
                CFGetTypeID(value.as_ptr()) == AXValueGetTypeID()
                    && AXValueGetValue(value.as_ptr(), kind, ptr::from_mut(output).cast()) != 0
            }
        }
        let mut origin = NSPoint::ZERO;
        let mut size = NSSize::ZERO;
        let position = self.attribute(element, c"AXPosition")?;
        let dimensions = self.attribute(element, c"AXSize")?;
        (read(&position, 1, &mut origin) && read(&dimensions, 2, &mut size))
            .then_some(NSRect::new(origin, size))
    }

    fn secure(&self, node: &AxNode) -> bool {
        node.role == "AXSecureTextField"
            || self.string(&node.element, c"AXSubrole", 64).as_deref() == Some("AXSecureTextField")
    }

    fn selection(&self, element: &CfObject) -> Option<String> {
        selected_text(self.string(element, c"AXSelectedText", SELECTION_LIMIT * 2)?)
    }

    fn character_range_selection(&self, element: &CfObject) -> Option<String> {
        let value = self.attribute(element, c"AXSelectedTextRange")?;
        let mut range = CfRange {
            location: 0,
            length: 0,
        };
        if unsafe {
            CFGetTypeID(value.as_ptr()) != AXValueGetTypeID()
                || AXValueGetValue(
                    value.as_ptr(),
                    AX_CF_RANGE,
                    ptr::from_mut(&mut range).cast(),
                ) == 0
        } || range.location < 0
            || range.length <= 0
        {
            return None;
        }
        range.length = range.length.min((SELECTION_LIMIT * 2) as isize);
        range.location.checked_add(range.length)?;
        let bounded = CfObject::from_owned(unsafe {
            AXValueCreate(AX_CF_RANGE, ptr::from_ref(&range).cast())
        })?;
        self.parameterized_string(element, c"AXStringForRange", &bounded)
    }

    fn marker_range_selection(&self, element: &CfObject) -> Option<String> {
        let range = self.attribute(element, c"AXSelectedTextMarkerRange")?;
        self.parameterized_string(element, c"AXStringForTextMarkerRange", &range)
    }

    fn node(&self, element: CfObject) -> Option<AxNode> {
        let role = self.string(&element, c"AXRole", 64)?;
        Some(AxNode { element, role })
    }

    fn hierarchy(&self, first: CfObject, pid: i32) -> Vec<AxNode> {
        let mut path = Vec::new();
        let mut current = first;
        for _ in 0..ANCESTOR_LIMIT {
            if !self.active() || pid_of(&current) != Some(pid) {
                break;
            }
            let Some(node) = self.node(current) else {
                break;
            };
            let parent = if matches!(node.role.as_str(), "AXApplication" | "AXWindow") {
                None
            } else {
                self.element(&node.element, c"AXParent")
            };
            path.push(node);
            let Some(parent) = parent else { break };
            current = parent;
        }
        path
    }

    fn element_list(
        &self,
        element: &CfObject,
        attribute: &CStr,
        limit: usize,
    ) -> Option<Vec<CfObject>> {
        if !self.active() {
            return None;
        }
        let name = ax_attribute_name(attribute)?;
        let mut result = ptr::null_mut();
        let array = if unsafe {
            AXUIElementCopyAttributeValues(
                element.as_ptr(),
                name.as_ptr(),
                0,
                limit as isize,
                &mut result,
            )
        } == 0
        {
            CfObject::from_owned(result)?
        } else {
            // Some AppKit/Finder controls (e.g. AXOutline AXSelectedRows) reject ranged CopyAttributeValues
            // while succeeding via single-shot AXUIElementCopyAttributeValue.
            self.attribute(element, attribute)?
        };
        unsafe {
            if CFGetTypeID(array.as_ptr()) != CFArrayGetTypeID() {
                return None;
            }
            let count = CFArrayGetCount(array.as_ptr()).min(limit as isize);
            Some(
                (0..count)
                    .filter_map(|index| {
                        let item = CFArrayGetValueAtIndex(array.as_ptr(), index);
                        if item.is_null() || CFGetTypeID(item) != AXUIElementGetTypeID() {
                            return None;
                        }
                        CfObject::from_owned(CFRetain(item))
                    })
                    .collect(),
            )
        }
    }

    fn children(&self, element: &CfObject, limit: usize) -> Vec<CfObject> {
        self.element_list(element, c"AXVisibleChildren", limit)
            .filter(|items| !items.is_empty())
            .or_else(|| self.element_list(element, c"AXChildren", limit))
            .unwrap_or_default()
    }
}

fn pid_of(element: &CfObject) -> Option<i32> {
    let mut pid = 0;
    (unsafe { AXUIElementGetPid(element.as_ptr(), &mut pid) } == 0 && pid > 0).then_some(pid)
}

fn hit_element(reader: &AxReader, point: Point) -> Option<CfObject> {
    unsafe {
        let system = CfObject::from_owned(AXUIElementCreateSystemWide())?;
        AXUIElementSetMessagingTimeout(system.as_ptr(), 0.2);
        let lookup = || {
            let mut result = ptr::null_mut();
            let status = AXUIElementCopyElementAtPosition(
                system.as_ptr(),
                point.x as f32,
                point.y as f32,
                &mut result,
            );
            (status, CfObject::from_owned(result))
        };
        match lookup() {
            (0, hit) => hit,
            (AX_CANNOT_COMPLETE | AX_NOT_IMPLEMENTED | AX_NO_VALUE, _)
                if reader.deadline.saturating_duration_since(Instant::now()) > HIT_RETRY_DELAY =>
            {
                // The first hit can start the app's accessibility tree before it can answer.
                thread::sleep(HIT_RETRY_DELAY);
                let (status, hit) = lookup();
                (status == 0).then_some(hit).flatten()
            }
            _ => None,
        }
    }
}

fn editable(role: &str) -> bool {
    matches!(
        role,
        "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox" | "AXSecureTextField"
    )
}

fn region_for(role: &str, app_id: &str) -> &'static str {
    match role {
        role if editable(role) => "text",
        "AXStaticText" | "AXHeading" => "text",
        "AXWebArea" | "AXDocument" | "AXPDFPage" => "document",
        "AXLink" => "link",
        "AXRow" | "AXCell" | "AXOutline" | "AXImage" | "AXList" if app_id == "com.apple.finder" => {
            "file"
        }
        "AXImage" => "image",
        _ => "app",
    }
}

fn element_kind(role: &str, app_id: &str) -> &'static str {
    match role {
        "AXWebArea" => "webpage",
        "AXImage" => "image",
        _ => match region_for(role, app_id) {
            "app" => "control",
            region => region,
        },
    }
}

fn element_name(reader: &AxReader, node: &AxNode, app_id: &str) -> Option<String> {
    let file_name = if region_for(&node.role, app_id) == "file" {
        reader.label(&node.element, c"AXFilename")
    } else {
        None
    };
    file_name
        .or_else(|| reader.label(&node.element, c"AXTitle"))
        .or_else(|| reader.label(&node.element, c"AXDescription"))
}

fn target_node<'a>(path: &'a [AxNode], hit: &'a AxNode, app_id: &str) -> &'a AxNode {
    // An accessibility hit on a link's text leaf describes the enclosing actionable link.
    if matches!(hit.role.as_str(), "AXStaticText" | "AXGroup" | "AXUnknown") {
        if let Some(link) = path
            .iter()
            .take_while(|node| node.role != "AXWebArea")
            .find(|node| node.role == "AXLink")
        {
            return link;
        }
        if app_id == "com.apple.finder" {
            if let Some(row) = path
                .iter()
                .find(|node| matches!(node.role.as_str(), "AXCell" | "AXRow"))
            {
                return row;
            }
        }
    }
    hit
}

fn allows_selection(region: &str) -> bool {
    matches!(region, "text" | "document" | "link")
}

fn focused_path(reader: &AxReader, window: &CfObject, pid: i32) -> Option<Vec<AxNode>> {
    let app = CfObject::from_owned(unsafe { AXUIElementCreateApplication(pid) })?;
    let focused = reader.element(&app, c"AXFocusedUIElement")?;
    let reported = reader.element(&focused, c"AXWindow");
    let path = reader.hierarchy(focused, pid);
    let focused_window = reported.as_ref().or_else(|| {
        path.iter()
            .find(|node| node.role == "AXWindow")
            .map(|node| &node.element)
    })?;
    (unsafe { CFEqual(window.as_ptr(), focused_window.as_ptr()) } != 0).then_some(path)
}

fn captured_text(
    reader: &AxReader,
    path: &[AxNode],
    window: Option<&CfObject>,
    pid: i32,
    region: &str,
    app_id: &str,
) -> Option<String> {
    let page_index = path.iter().position(|node| node.role == "AXWebArea");
    let page = page_index.map(|index| &path[index]);
    let local = path
        .iter()
        .take(page_index.map_or(6, |index| (index + 1).min(6)));
    let direct = local
        .clone()
        .enumerate()
        .filter(|(depth, node)| *depth == 0 || allows_selection(region_for(&node.role, app_id)))
        .find_map(|(_, node)| reader.selection(&node.element))
        .or_else(|| {
            let index = page_index.filter(|index| *index >= 6)?;
            reader.selection(&path[index].element)
        });
    if let Some(text) = direct {
        return Some(text);
    }
    if !allows_selection(region) && page.is_none() {
        return None;
    }

    let focused = window.and_then(|window| focused_path(reader, window, pid));
    if focused
        .as_ref()
        .is_some_and(|path| path.iter().any(|node| reader.secure(node)))
    {
        return None;
    }
    let editor = local.clone().find(|node| editable(&node.role));
    if let Some(text) = editor.and_then(|node| reader.character_range_selection(&node.element)) {
        return Some(text);
    }
    // WebKit can expose a non-editable selection solely as text markers on the hit document.
    let marker_owner = page
        .or_else(|| {
            local
                .clone()
                .find(|node| matches!(node.role.as_str(), "AXDocument" | "AXPDFPage"))
        })
        .or(editor);
    if let Some(text) = marker_owner.and_then(|node| reader.marker_range_selection(&node.element)) {
        return Some(text);
    }

    let focused = focused?;
    if let Some(page) = page {
        let focused_page = focused.iter().find(|node| node.role == "AXWebArea")?;
        if unsafe { CFEqual(page.element.as_ptr(), focused_page.element.as_ptr()) } == 0 {
            return None;
        }
    }
    let element = &focused.first()?.element;
    reader
        .selection(element)
        .or_else(|| reader.character_range_selection(element))
}

fn semantic_role(role: &str, app_id: &str) -> bool {
    element_kind(role, app_id) != "control"
        || matches!(
            role,
            "AXButton"
                | "AXCheckBox"
                | "AXRadioButton"
                | "AXPopUpButton"
                | "AXMenuButton"
                | "AXMenuItem"
                | "AXTab"
                | "AXToolbar"
        )
}

fn window_elements(
    reader: &AxReader,
    window: &CfObject,
    page: Option<&AxNode>,
    pid: i32,
    app_id: &str,
) -> Vec<ContextElement> {
    let reader = AxReader {
        deadline: reader.deadline.min(Instant::now() + WINDOW_BUDGET),
    };
    let mut queue = VecDeque::new();
    if let Some(page) = page {
        // The hit page can be nested under browser chrome deeper than the window traversal cap.
        if let Some(element) = CfObject::from_owned(unsafe { CFRetain(page.element.as_ptr()) }) {
            queue.push_back((element, 0));
        }
    }
    queue.extend(
        reader
            .children(window, WINDOW_CHILD_LIMIT)
            .into_iter()
            .map(|element| (element, 1)),
    );
    let mut elements = Vec::new();
    let mut seen: Vec<AxNode> = Vec::new();
    for examined in 0..WINDOW_NODE_LIMIT {
        let Some((element, depth)) = queue.pop_front() else {
            break;
        };
        if !reader.active()
            || elements.len() >= WINDOW_ELEMENTS_LIMIT
            || pid_of(&element) != Some(pid)
        {
            continue;
        }
        if seen
            .iter()
            .any(|node| unsafe { CFEqual(element.as_ptr(), node.element.as_ptr()) } != 0)
        {
            continue;
        }
        let Some(node) = reader.node(element) else {
            continue;
        };
        if reader.secure(&node) || matches!(node.role.as_str(), "AXWindow" | "AXApplication") {
            continue;
        }
        if semantic_role(&node.role, app_id) {
            elements.push(ContextElement {
                kind: element_kind(&node.role, app_id).into(),
                role: node.role.clone(),
                name: element_name(&reader, &node, app_id),
                url: None,
            });
        }
        let remaining = WINDOW_NODE_LIMIT.saturating_sub(examined + queue.len() + 1);
        if depth < WINDOW_DEPTH_LIMIT && !editable(&node.role) && remaining > 0 {
            let children = reader.children(&node.element, WINDOW_CHILD_LIMIT.min(remaining));
            queue.extend(children.into_iter().map(|element| (element, depth + 1)));
        }
        seen.push(node);
    }
    elements
}

fn describe_hit(
    reader: &AxReader,
    hit: CfObject,
    pid: i32,
    point: Point,
    snapshot: &mut ContextSnapshot,
    demand: &ContextDemand,
) {
    use ContextField::*;
    let path = reader.hierarchy(hit, pid);
    let Some(hit) = path.first() else { return };
    snapshot.role = hit.role.clone();
    let target = target_node(&path, hit, &snapshot.app_id);
    let region = path
        .iter()
        .map(|node| region_for(&node.role, &snapshot.app_id))
        .find(|region| *region != "app")
        .unwrap_or("app");
    let target_region = region_for(&target.role, &snapshot.app_id);
    snapshot.region = if target_region == "app" {
        region
    } else {
        target_region
    }
    .into();
    let page = path.iter().rev().find(|node| node.role == "AXWebArea");
    let path_window = path.iter().find(|node| node.role == "AXWindow");
    let needs_window = demand.iter().any(|field| matches!(field, SelectedText | SelectedImage | SelectedFiles | Page | Window | WindowElements));
    let reported_window = if needs_window && path_window.is_none() {
        reader
            .element(&hit.element, c"AXWindow")
            .filter(|element| pid_of(element) == Some(pid))
    } else {
        None
    };
    let window = path_window
        .map(|node| &node.element)
        .or(reported_window.as_ref());
    let secure = path.iter().any(|node| reader.secure(node));
    let kind = element_kind(&target.role, &snapshot.app_id);
    if demand.contains(&SelectedText) && !secure && kind != "image" {
        snapshot.selected_text = captured_text(
            reader,
            &path,
            window,
            pid,
            &snapshot.region,
            &snapshot.app_id,
        );
    }
    if demand.contains(&Location) || demand.contains(&Target) {
        let details = demand.contains(&Target) && !secure;
        snapshot.target = Some(ContextElement {
            kind: kind.into(),
            role: target.role.clone(),
            name: details
                .then(|| element_name(reader, target, &snapshot.app_id))
                .flatten(),
            url: (details && matches!(kind, "link" | "image" | "webpage"))
                .then(|| reader.web_url(&target.element, c"AXURL"))
                .flatten(),
        });
    }
    let window_title = (demand.contains(&Window) || demand.contains(&Page))
        .then(|| window.and_then(|element| reader.label(element, c"AXTitle")))
        .flatten();
    if demand.contains(&Page) {
        let page_url = page
            .and_then(|node| reader.web_url(&node.element, c"AXURL"))
            .or_else(|| window.and_then(|element| reader.web_url(element, c"AXDocument")));
        if page.is_some() || page_url.is_some() {
            snapshot.page = Some(ContextPage {
                title: page
                    .and_then(|node| reader.label(&node.element, c"AXTitle"))
                    .or_else(|| window_title.clone()),
                url: page_url,
            });
        }
    }
    if !secure && snapshot.app_id == "com.apple.finder" {
        if demand.contains(&SelectedImage) || demand.contains(&SelectedFiles) {
            let hit_path = image::finder_hit_path(reader, &path, window);
            if demand.contains(&SelectedImage) {
                snapshot.selected_image = hit_path.as_deref().and_then(image::file_image);
            }
            if demand.contains(&SelectedFiles) {
                let (files, folders) = image::finder_items(reader, &path, window, pid, hit_path.clone());
                #[cfg(debug_assertions)]
                if files.is_empty() && folders.is_empty() {
                    let roles = path.iter().map(|n| n.role.as_str()).collect::<Vec<_>>().join(" > ");
                    let doc = window.and_then(|w| reader.url_string(w, c"AXDocument", URL_LIMIT));
                    eprintln!(
                        "[context][finder] empty capture: roles=[{roles}] has_window={} doc={doc:?} hit={hit_path:?}",
                        window.is_some(),
                    );
                }
                snapshot.selected_files = files;
                snapshot.selected_folders = folders;
            }
        }
    } else if !secure && demand.contains(&SelectedImage) {
        snapshot.selected_image = image::capture(reader, &path, window, &snapshot.app_id, pid, point);
    }
    if demand.contains(&Window) || demand.contains(&WindowElements) {
        snapshot.window = window.map(|window| ContextWindow {
            id: demand
                .contains(&Window)
                .then(|| reader.label(window, c"AXIdentifier"))
                .flatten(),
            title: window_title,
            elements: if demand.contains(&WindowElements) && !secure {
                window_elements(reader, window, page, pid, &snapshot.app_id)
            } else {
                Vec::new()
            },
        });
    }
}

pub(super) fn request_screen_capture_access() -> bool {
    unsafe { CGRequestScreenCaptureAccess() }
}

pub(super) fn pointer_color(point: Point) -> super::ColorSample {
    extern "C" {
        fn keyline_pointer_color(x: f64, y: f64) -> i32;
    }
    let color = unsafe { keyline_pointer_color(point.x, point.y) };
    if color == -2 { return Err(super::PermissionRequired); }
    Ok((color >= 0).then(|| format!("#{color:06X}")))
}

pub(super) fn resolve_file_reference_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("file:///.file/") {
        return None;
    }
    let c_str = std::ffi::CString::new(trimmed).ok()?;
    let cf_str = CfObject::from_owned(unsafe {
        CFStringCreateWithCString(ptr::null_mut(), c_str.as_ptr(), UTF8_ENCODING)
    })?;
    let cf_url = CfObject::from_owned(unsafe {
        CFURLCreateWithString(ptr::null_mut(), cf_str.as_ptr(), ptr::null_mut())
    })?;
    let path_url = CfObject::from_owned(unsafe {
        CFURLCreateFilePathURL(ptr::null_mut(), cf_url.as_ptr(), ptr::null_mut())
    })?;
    let resolved = unsafe { CFURLGetString(path_url.as_ptr()) };
    cf_string(resolved, URL_LIMIT)
}

pub(super) fn capture(point: Point, demand: &ContextDemand) -> ContextSnapshot {
    autoreleasepool(|_| {
        let reader = AxReader {
            deadline: Instant::now() + CAPTURE_BUDGET,
        };
        let hit = hit_element(&reader, point);
        let pid = hit.as_ref().and_then(pid_of);
        let app = match pid {
            Some(pid) => NSRunningApplication::runningApplicationWithProcessIdentifier(pid),
            None => NSWorkspace::sharedWorkspace().frontmostApplication(),
        };
        let mut snapshot = ContextSnapshot {
            app_name: app
                .as_ref()
                .filter(|_| demand.contains(&ContextField::Application))
                .and_then(|app| app.localizedName())
                .map(|name| name.to_string())
                .unwrap_or_default(),
            app_id: app
                .as_ref()
                .and_then(|app| app.bundleIdentifier())
                .map(|id| id.to_string())
                .unwrap_or_default(),
            region: "app".into(),
            ..Default::default()
        };
        if demand.iter().all(|field| matches!(field, ContextField::Application | ContextField::PointerColor)) {
            return snapshot;
        }
        if let Some((hit, pid)) = hit.zip(pid) {
            describe_hit(&reader, hit, pid, point, &mut snapshot, demand);
        }
        snapshot
    })
}

pub(super) fn desktop_references(
    focus: Option<crate::platform::FocusAnchor>,
) -> Option<super::DesktopReferences> {
    extern "C" {
        fn keyline_reference_app_pid() -> i32;
    }
    let pid = focus.unwrap_or_else(|| unsafe { keyline_reference_app_pid() });
    if pid <= 0 || pid as u32 == std::process::id() {
        return None;
    }
    let mut snapshot = super::DesktopReferences {
        source: capture_frontmost(Some(pid))?,
        needs_accessibility: unsafe { AXIsProcessTrusted() == 0 },
        ..Default::default()
    };
    if snapshot.needs_accessibility {
        return Some(snapshot);
    }
    let reader = AxReader {
        deadline: Instant::now() + CAPTURE_BUDGET,
    };
    let app = CfObject::from_owned(unsafe { AXUIElementCreateApplication(pid) })?;
    unsafe { AXUIElementSetMessagingTimeout(app.as_ptr(), 0.08) };
    let window = reader
        .element(&app, c"AXFocusedWindow")
        .or_else(|| reader.element(&app, c"AXMainWindow"));
    if snapshot.source.app_id == "com.apple.finder" {
        // Finder's AXDocument is the folder containing the selection.
        snapshot.source.document_path = None;
    }
    let Some(focused) = reader.element(&app, c"AXFocusedUIElement") else {
        return Some(snapshot);
    };
    let path = reader.hierarchy(focused, pid);
    if path.is_empty() || path.iter().any(|node| reader.secure(node)) || !reader.active() {
        return Some(snapshot);
    }
    if snapshot.source.app_id == "com.apple.finder" {
        snapshot.selected_paths = image::finder_selection_paths(&reader, &path, window.as_ref(), pid)
            .into_iter()
            .filter(|path| path.is_file())
            .collect();
    } else {
        let region = region_for(&path[0].role, &snapshot.source.app_id);
        snapshot.selected_text = captured_text(
            &reader,
            &path,
            window.as_ref(),
            pid,
            region,
            &snapshot.source.app_id,
        );
    }
    Some(snapshot)
}

pub(super) fn capture_frontmost(
    focus: Option<crate::platform::FocusAnchor>,
) -> Option<super::FrontmostContext> {
    autoreleasepool(|_| {
        let app = match focus.filter(|&pid| pid > 0 && pid as u32 != std::process::id()) {
            Some(pid) => NSRunningApplication::runningApplicationWithProcessIdentifier(pid),
            None => NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .filter(|app| {
                    let pid = app.processIdentifier();
                    pid > 0 && pid as u32 != std::process::id()
                }),
        }?;
        let pid = app.processIdentifier();
        let app_name = app
            .localizedName()
            .map(|name| name.to_string())
            .unwrap_or_default();
        let app_id = app
            .bundleIdentifier()
            .map(|id| id.to_string())
            .unwrap_or_default();
        if app_name.is_empty() && app_id.is_empty() {
            return None;
        }

        let mut window_title: Option<String> = None;
        let mut page_url: Option<String> = None;
        let mut document_path: Option<String> = None;

        if unsafe { AXIsProcessTrusted() != 0 } {
            let reader = AxReader {
                deadline: Instant::now() + Duration::from_millis(80),
            };
            if let Some(app_elem) = CfObject::from_owned(unsafe { AXUIElementCreateApplication(pid) }) {
                unsafe { AXUIElementSetMessagingTimeout(app_elem.as_ptr(), 0.05) };
                let window = reader
                    .element(&app_elem, c"AXFocusedWindow")
                    .or_else(|| reader.element(&app_elem, c"AXMainWindow"));
                if let Some(window) = &window {
                    window_title = reader.label(window, c"AXTitle");
                    if let Some(doc_raw) = reader.url_string(window, c"AXDocument", URL_LIMIT) {
                        if let Ok(parsed) = tauri::Url::parse(doc_raw.trim()) {
                            match parsed.scheme() {
                                "http" | "https"
                                    if parsed.host().is_some()
                                        && parsed.username().is_empty()
                                        && parsed.password().is_none() =>
                                {
                                    page_url = Some(parsed.to_string());
                                }
                                "file" => {
                                    if let Ok(path) = parsed.to_file_path() {
                                        let text = path.to_string_lossy().into_owned();
                                        if !text.is_empty() {
                                            document_path = Some(text);
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                if page_url.is_none() && reader.active() {
                    if let Some(focused) = reader.element(&app_elem, c"AXFocusedUIElement") {
                        let path = reader.hierarchy(focused, pid);
                        if let Some(web_area) = path.iter().rev().find(|node| node.role == "AXWebArea") {
                            page_url = reader.web_url(&web_area.element, c"AXURL");
                        }
                    }
                }
            }
        }

        Some(super::FrontmostContext {
            app_name,
            app_id,
            window_title,
            page_url,
            document_path,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::{ContextFile, ContextFolder};

    extern "C" {
        fn CFURLCreateFileReferenceURL(allocator: Ref, url: Ref, error: *mut Ref) -> Ref;
    }

    #[test]
    fn resolves_macos_file_reference_urls_for_folders_and_files() {
        let temp = tempfile::tempdir().unwrap();
        let sub_dir = temp.path().join("motion-gallery-part1");
        let file = sub_dir.join("notes.txt");
        std::fs::create_dir(&sub_dir).unwrap();
        std::fs::write(&file, b"hello").unwrap();

        let to_ref_url = |path: &std::path::Path| -> String {
            let file_url = tauri::Url::from_file_path(path).unwrap().to_string();
            let c_str = std::ffi::CString::new(file_url).unwrap();
            let cf_str = CfObject::from_owned(unsafe {
                CFStringCreateWithCString(ptr::null_mut(), c_str.as_ptr(), UTF8_ENCODING)
            })
            .unwrap();
            let cf_url = CfObject::from_owned(unsafe {
                CFURLCreateWithString(ptr::null_mut(), cf_str.as_ptr(), ptr::null_mut())
            })
            .unwrap();
            let ref_url = CfObject::from_owned(unsafe {
                CFURLCreateFileReferenceURL(ptr::null_mut(), cf_url.as_ptr(), ptr::null_mut())
            })
            .unwrap();
            cf_string(unsafe { CFURLGetString(ref_url.as_ptr()) }, URL_LIMIT).unwrap()
        };

        let dir_ref = to_ref_url(&sub_dir);
        assert!(
            dir_ref.starts_with("file:///.file/id="),
            "expected file reference URL, got {dir_ref}"
        );
        let resolved_dir_url = resolve_file_reference_url(&dir_ref).unwrap();
        let resolved_dir_path = tauri::Url::parse(&resolved_dir_url)
            .unwrap()
            .to_file_path()
            .unwrap();
        assert_eq!(
            std::fs::canonicalize(&resolved_dir_path).unwrap(),
            std::fs::canonicalize(&sub_dir).unwrap()
        );
        let opened_folder = ContextFolder::open(&resolved_dir_path).unwrap();
        assert_eq!(opened_folder.name, "motion-gallery-part1");
        assert_eq!(opened_folder.entry_count, 1);

        let file_ref = to_ref_url(&file);
        assert!(file_ref.starts_with("file:///.file/id="));
        let resolved_file_url = resolve_file_reference_url(&file_ref).unwrap();
        let resolved_file_path = tauri::Url::parse(&resolved_file_url)
            .unwrap()
            .to_file_path()
            .unwrap();
        let opened_file = ContextFile::open(&resolved_file_path).unwrap();
        assert_eq!(opened_file.name, "notes.txt");
    }
}
