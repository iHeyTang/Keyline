use std::{
    cell::RefCell,
    mem,
    path::{Path, PathBuf},
    ptr,
    sync::{atomic::Ordering, mpsc::SyncSender},
    thread,
    time::{Duration, Instant},
};

use windows::core::Interface;
use windows::Win32::{
    Foundation::{HWND as AutomationWindow, POINT as AutomationPoint},
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IServiceProvider,
        CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, COINIT_MULTITHREADED,
    },
    UI::Accessibility::{
        CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationCacheRequest,
        IUIAutomationElement, IUIAutomationLegacyIAccessiblePattern,
        IUIAutomationSelectionItemPattern, IUIAutomationTextPattern, IUIAutomationTreeWalker,
        IUIAutomationValuePattern, TreeScope_Element, UIA_ButtonControlTypeId,
        UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId, UIA_DataItemControlTypeId,
        UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_HyperlinkControlTypeId,
        UIA_ImageControlTypeId, UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId,
        UIA_LegacyIAccessiblePatternId, UIA_ListControlTypeId, UIA_ListItemControlTypeId,
        UIA_LocalizedControlTypePropertyId, UIA_NativeWindowHandlePropertyId,
        UIA_SelectionItemPatternId, UIA_TextControlTypeId, UIA_TextPatternId,
        UIA_TreeControlTypeId, UIA_TreeItemControlTypeId, UIA_ValuePatternId,
        UIA_WindowControlTypeId, UIA_CONTROLTYPE_ID,
    },
    UI::Shell::{
        IFolderView2, IShellBrowser, IShellWindows, SID_STopLevelBrowser, ShellWindows,
        SIGDN_FILESYSPATH,
    },
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, HMODULE, HWND, LPARAM, LRESULT, POINT, WPARAM},
    Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY},
    System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::{
        Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_MOUSE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEINPUT,
        },
        WindowsAndMessaging::{
            CallNextHookEx, GetAncestor, GetForegroundWindow, GetMessageW, GetWindowTextW,
            GetWindowThreadProcessId, KillTimer, SetTimer, SetWindowsHookExW, UnhookWindowsHookEx,
            WindowFromPoint, GA_ROOT, HC_ACTION, MSG, MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_LBUTTONDOWN,
            WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_TIMER, WM_XBUTTONDOWN,
        },
    },
};

use super::{
    selected_text, ContextDemand, ContextElement, ContextField, ContextFile, ContextFolder,
    ContextPage,
    ContextSnapshot, ContextWindow, Gesture, Point, CONFIGURED, INSTALLED, SELECTION_LIMIT,
};

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> HMODULE;
}

const REPLAY_MARKER: usize = 0x4B4C_4358;
const ENRICHMENT_BUDGET: Duration = Duration::from_millis(950);
const ENRICHMENT_TIMEOUT_MS: u32 = 85;
const NAME_LIMIT: usize = 240;
const URL_LIMIT: usize = 2048;
const OUTLINE_LIMIT: usize = 24;
const OUTLINE_NODE_LIMIT: usize = 48;
const OUTLINE_DEPTH: usize = 4;
const PAGE_ANCESTOR_LIMIT: usize = 16;

struct MouseHook {
    gesture: Gesture<()>,
    captures: SyncSender<(Point, Instant)>,
    timer: usize,
    elevated: bool,
}

thread_local! {
    static MOUSE_HOOK: RefCell<Option<MouseHook>> = const { RefCell::new(None) };
}

pub(super) fn permissions() -> (bool, bool) {
    // Standard desktop processes can use these APIs without an opt-in system permission.
    (true, true)
}

pub(super) fn start(captures: SyncSender<(Point, Instant)>) -> Result<(), String> {
    thread::Builder::new()
        .name("context-mouse".into())
        .spawn(move || unsafe {
            let hook = SetWindowsHookExW(
                WH_MOUSE_LL,
                Some(mouse_event),
                GetModuleHandleW(ptr::null()),
                0,
            );
            if hook.is_null() {
                eprintln!(
                    "Could not install context mouse hook: {}",
                    std::io::Error::last_os_error()
                );
                return;
            }
            let elevated = token_is_elevated(GetCurrentProcess()).unwrap_or(false);
            MOUSE_HOOK.with(|state| {
                state.replace(Some(MouseHook {
                    gesture: Gesture::Idle,
                    captures,
                    timer: 0,
                    elevated,
                }))
            });
            INSTALLED.store(true, Ordering::Relaxed);

            let mut message = MSG::default();
            while GetMessageW(&mut message, ptr::null_mut(), 0, 0) > 0 {
                if message.message != WM_TIMER {
                    continue;
                }
                MOUSE_HOOK.with(|state| {
                    if let Some(state) = state.borrow_mut().as_mut() {
                        if state.timer == message.wParam {
                            state.gesture.trigger(&state.captures);
                            if !matches!(state.gesture, Gesture::Pending { .. }) {
                                state.stop_timer();
                            }
                        }
                    }
                });
            }
            MOUSE_HOOK.with(|state| {
                if let Some(mut state) = state.take() {
                    state.stop_timer();
                }
            });
            INSTALLED.store(false, Ordering::Relaxed);
            UnhookWindowsHookEx(hook);
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

impl MouseHook {
    fn stop_timer(&mut self) {
        let timer = mem::take(&mut self.timer);
        if timer != 0 {
            unsafe { KillTimer(ptr::null_mut(), timer) };
        }
    }
}

fn cancel_pending(state: &mut MouseHook) -> bool {
    if state.gesture.forward_pending().is_none() {
        return false;
    }
    state.stop_timer();
    true
}

enum MouseAction {
    Pass,
    Suppress,
    ReplayDown,
    ReplayClick,
}

unsafe extern "system" fn mouse_event(code: i32, message: WPARAM, value: LPARAM) -> LRESULT {
    if code != HC_ACTION as i32 {
        return CallNextHookEx(ptr::null_mut(), code, message, value);
    }
    // The hook parameter is valid during this callback.
    let event = &*(value as *const MSLLHOOKSTRUCT);
    if event.dwExtraInfo == REPLAY_MARKER {
        return CallNextHookEx(ptr::null_mut(), code, message, value);
    }

    let action = MOUSE_HOOK.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(state) = slot.as_mut() else {
            return MouseAction::Pass;
        };
        let point = Point {
            x: f64::from(event.pt.x),
            y: f64::from(event.pt.y),
        };
        match message as u32 {
            WM_RBUTTONDOWN
                if matches!(state.gesture, Gesture::Idle)
                    && CONFIGURED.load(Ordering::Relaxed)
                    && (state.elevated || can_replay(event.pt)) =>
            {
                use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                    GetAsyncKeyState, VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN,
                };
                let browser = crate::platform::webview_browser::dispatch_press_hit(event.pt);
                if browser && (crate::browser::dispatch::disabled() ||
                    [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN].iter()
                        .any(|key| GetAsyncKeyState(i32::from(*key)) < 0)) {
                    return MouseAction::Pass;
                }
                // The system marks timers as low priority. Periodic ticks also give the capture
                // worker time to finish its previous gesture without delaying the mouse hook.
                state.timer = SetTimer(ptr::null_mut(), 0, 16, None);
                if state.timer != 0 {
                    state.gesture.press(point, (), browser);
                    return MouseAction::Suppress;
                }
            }
            WM_RBUTTONUP => {
                state.stop_timer();
                return match mem::take(&mut state.gesture) {
                    Gesture::Pending { .. } => MouseAction::ReplayClick,
                    Gesture::Triggered => MouseAction::Suppress,
                    _ => MouseAction::Pass,
                };
            }
            WM_MOUSEMOVE if state.gesture.crossed_tolerance(point) && cancel_pending(state) => {
                return MouseAction::ReplayDown
            }
            WM_LBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN if cancel_pending(state) => {
                return MouseAction::ReplayDown
            }
            _ => {}
        }
        MouseAction::Pass
    });

    // Release the thread-local state before injecting input, which can itself invoke hooks.
    match action {
        MouseAction::Suppress => return 1,
        MouseAction::ReplayDown => {
            replay(&[mouse_input(MOUSEEVENTF_RIGHTDOWN)]);
        }
        MouseAction::ReplayClick => {
            if replay(&[
                mouse_input(MOUSEEVENTF_RIGHTDOWN),
                mouse_input(MOUSEEVENTF_RIGHTUP),
            ]) {
                return 1;
            }
        }
        MouseAction::Pass => {}
    }
    CallNextHookEx(ptr::null_mut(), code, message, value)
}

fn mouse_input(flags: u32) -> INPUT {
    let mut input = INPUT {
        r#type: INPUT_MOUSE,
        ..INPUT::default()
    };
    input.Anonymous.mi = MOUSEINPUT {
        dwFlags: flags,
        dwExtraInfo: REPLAY_MARKER,
        ..MOUSEINPUT::default()
    };
    input
}

fn replay(inputs: &[INPUT]) -> bool {
    (unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            mem::size_of::<INPUT>() as i32,
        )
    }) == inputs.len() as u32
}

struct ProcessHandle(HANDLE);

impl Drop for ProcessHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn window_pid(window: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    pid
}

fn open_process(pid: u32) -> Option<ProcessHandle> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    (!handle.is_null()).then(|| ProcessHandle(handle))
}

fn token_is_elevated(process: HANDLE) -> Option<bool> {
    unsafe {
        let mut token = ptr::null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let token = ProcessHandle(token);
        let mut elevation = TOKEN_ELEVATION::default();
        let mut size = 0;
        if GetTokenInformation(
            token.0,
            TokenElevation,
            (&mut elevation as *mut TOKEN_ELEVATION).cast(),
            mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        ) == 0
        {
            return None;
        }
        Some(elevation.TokenIsElevated != 0)
    }
}

fn can_replay(point: POINT) -> bool {
    let under_cursor = window_pid(unsafe { WindowFromPoint(point) });
    let foreground = window_pid(unsafe { GetForegroundWindow() });
    // SendInput cannot replay a held event to a higher-integrity process.
    let ordinary = |pid| open_process(pid).and_then(|p| token_is_elevated(p.0)) == Some(false);
    ordinary(under_cursor) && (under_cursor == foreground || ordinary(foreground))
}

fn app_identity(pid: u32) -> Option<(String, String)> {
    let process = open_process(pid)?;
    let mut path = vec![0u16; 32_768];
    let mut length = path.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process.0, 0, path.as_mut_ptr(), &mut length) } == 0 {
        return None;
    }
    let string = String::from_utf16_lossy(&path[..length as usize]);
    let path = Path::new(&string);
    Some((
        path.file_stem()?.to_string_lossy().into_owned(),
        path.file_name()?.to_string_lossy().to_ascii_lowercase(),
    ))
}

fn bounded_name(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.chars().take(NAME_LIMIT).collect())
}

fn window_context(window: HWND) -> Option<ContextWindow> {
    if window.is_null() {
        return None;
    }
    let mut buffer = [0u16; 512];
    let length = unsafe { GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
    let title = (length > 0)
        .then(|| String::from_utf16_lossy(&buffer[..length as usize]))
        .and_then(|value| bounded_name(&value));
    Some(ContextWindow {
        id: Some(format!("0x{:x}", window as usize)),
        title,
        elements: Vec::new(),
    })
}

fn browser_app(id: &str) -> bool {
    matches!(
        id,
        "chrome.exe"
            | "chromium.exe"
            | "msedge.exe"
            | "firefox.exe"
            | "brave.exe"
            | "opera.exe"
            | "vivaldi.exe"
    )
}

#[allow(non_upper_case_globals)] // Bindings preserve the Windows SDK names.
fn ui_role(control: UIA_CONTROLTYPE_ID, app: &str) -> (&'static str, &'static str) {
    let (role, region) = match control {
        UIA_EditControlTypeId => ("Edit", "text"),
        UIA_TextControlTypeId => ("Text", "text"),
        UIA_ComboBoxControlTypeId => ("ComboBox", "text"),
        UIA_DocumentControlTypeId => ("Document", "document"),
        UIA_HyperlinkControlTypeId => ("Hyperlink", "link"),
        UIA_ImageControlTypeId => ("Image", "image"),
        UIA_ListItemControlTypeId => ("ListItem", "app"),
        UIA_ListControlTypeId => ("List", "app"),
        UIA_TreeItemControlTypeId => ("TreeItem", "app"),
        UIA_TreeControlTypeId => ("Tree", "app"),
        UIA_DataItemControlTypeId => ("DataItem", "app"),
        UIA_ButtonControlTypeId => ("Button", "app"),
        UIA_WindowControlTypeId => ("Window", "app"),
        _ => ("", "app"),
    };
    if app == "explorer.exe"
        && matches!(role, "ListItem" | "List" | "TreeItem" | "Tree" | "DataItem")
    {
        return (role, "file");
    }
    (role, region)
}

fn ui_name(element: &IUIAutomationElement, deadline: Instant) -> Option<String> {
    if Instant::now() >= deadline {
        return None;
    }
    let name = unsafe { element.CurrentName().ok()? };
    bounded_name(&name.to_string())
}

fn editable_control(control: UIA_CONTROLTYPE_ID) -> bool {
    control == UIA_EditControlTypeId || control == UIA_ComboBoxControlTypeId
}

fn element_kind(control: UIA_CONTROLTYPE_ID, region: &'static str, browser: bool) -> &'static str {
    if control == UIA_WindowControlTypeId {
        "window"
    } else if browser && control == UIA_DocumentControlTypeId {
        "webpage"
    } else if region == "app" {
        "control"
    } else {
        region
    }
}

fn web_url(value: &str) -> Option<String> {
    let value = value.trim();
    if value.len() > URL_LIMIT || value.chars().any(char::is_control) {
        return None;
    }
    let (_, tail) = value.split_once("://")?;
    let authority = tail.split(['/', '\\', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let url = tauri::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(value.to_owned())
}

fn ui_url(element: &IUIAutomationElement, deadline: Instant) -> Option<String> {
    // Only callers with a Document or Hyperlink role use this. The same patterns
    // can read editable content on other controls.
    if Instant::now() >= deadline {
        return None;
    }
    let value = unsafe {
        let pattern: Option<IUIAutomationValuePattern> =
            element.GetCurrentPatternAs(UIA_ValuePatternId).ok();
        pattern
            .filter(|_| Instant::now() < deadline)
            .and_then(|value| value.CurrentValue().ok())
    };
    if let Some(url) = value.and_then(|value| web_url(&value.to_string())) {
        return Some(url);
    }
    if Instant::now() >= deadline {
        return None;
    }
    unsafe {
        let pattern: IUIAutomationLegacyIAccessiblePattern = element
            .GetCurrentPatternAs(UIA_LegacyIAccessiblePatternId)
            .ok()?;
        if Instant::now() >= deadline {
            return None;
        }
        web_url(&pattern.CurrentValue().ok()?.to_string())
    }
}

fn ui_metadata_cache(uia: &IUIAutomation) -> Option<IUIAutomationCacheRequest> {
    unsafe {
        let cache = uia.CreateCacheRequest().ok()?;
        cache.SetTreeScope(TreeScope_Element).ok()?;
        // Read names separately, once password controls and editable fields are excluded.
        for property in [
            UIA_ControlTypePropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_LocalizedControlTypePropertyId,
            UIA_NativeWindowHandlePropertyId,
        ] {
            cache.AddProperty(property).ok()?;
        }
        Some(cache)
    }
}

fn browser_document(
    uia: &IUIAutomation,
    cache: &IUIAutomationCacheRequest,
    hit: &IUIAutomationElement,
    mut control: UIA_CONTROLTYPE_ID,
    window: AutomationWindow,
    deadline: Instant,
) -> Option<IUIAutomationElement> {
    unsafe {
        let walker = uia.RawViewWalker().ok()?;
        let mut current = hit.clone();
        let mut document = None;
        for _ in 0..PAGE_ANCESTOR_LIMIT {
            if Instant::now() >= deadline {
                return None;
            }
            if control == UIA_DocumentControlTypeId {
                document = Some(current.clone());
            }
            current = walker.GetParentElementBuildCache(&current, cache).ok()?;
            if current.CachedIsPassword().ok()?.as_bool() {
                return None;
            }
            control = current.CachedControlType().ok()?;
            if control == UIA_WindowControlTypeId
                && current
                    .CachedNativeWindowHandle()
                    .is_ok_and(|handle| handle == window)
            {
                // Only publish the outer document when the ancestry reaches the
                // actual gesture window, which avoids returning a frame URL.
                return document;
            }
        }
        None
    }
}

struct WindowOutline<'a> {
    walker: IUIAutomationTreeWalker,
    cache: &'a IUIAutomationCacheRequest,
    app_id: &'a str,
    browser: bool,
    deadline: Instant,
    remaining: usize,
    elements: Vec<ContextElement>,
}

impl WindowOutline<'_> {
    fn has_budget(&self) -> bool {
        self.remaining > 0 && self.elements.len() < OUTLINE_LIMIT && Instant::now() < self.deadline
    }

    fn visit_children(&mut self, parent: &IUIAutomationElement, depth: usize) {
        if !self.has_budget() {
            return;
        }
        unsafe {
            let mut next = self
                .walker
                .GetFirstChildElementBuildCache(parent, self.cache);
            while self.has_budget() {
                let Ok(element) = next else {
                    break;
                };
                self.remaining -= 1;
                let visible = element
                    .CachedIsOffscreen()
                    .is_ok_and(|value| !value.as_bool());
                let unprotected = element
                    .CachedIsPassword()
                    .is_ok_and(|value| !value.as_bool());
                let control = element.CachedControlType().unwrap_or_default();
                if visible && unprotected && !editable_control(control) {
                    let (role, region) = ui_role(control, self.app_id);
                    if let Some(name) = ui_name(&element, self.deadline) {
                        self.elements.push(ContextElement {
                            kind: element_kind(control, region, self.browser).into(),
                            role: if role.is_empty() {
                                element
                                    .CachedLocalizedControlType()
                                    .ok()
                                    .and_then(|value| bounded_name(&value.to_string()))
                                    .unwrap_or_else(|| "Control".into())
                            } else {
                                role.into()
                            },
                            name: Some(name),
                            url: None,
                        });
                    }
                    if depth < OUTLINE_DEPTH {
                        self.visit_children(&element, depth + 1);
                    }
                }
                if !self.has_budget() {
                    break;
                }
                next = self
                    .walker
                    .GetNextSiblingElementBuildCache(&element, self.cache);
            }
        }
    }
}

fn ui_selection(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        // A missing protection indicator cannot establish that the text is readable.
        if element.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        let pattern: IUIAutomationTextPattern =
            element.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
        let ranges = pattern.GetSelection().ok()?;
        for index in 0..ranges.Length().ok()?.min(8) {
            let range = ranges.GetElement(index).ok()?;
            let text = range.GetText(SELECTION_LIMIT as i32).ok()?;
            if let Some(value) = selected_text(text.to_string()) {
                return Some(value);
            }
        }
        None
    }
}

struct Com;

impl Com {
    fn enter() -> Option<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .ok()
            .map(|_| Self)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn explorer_items(
    uia: &IUIAutomation,
    hit: &IUIAutomationElement,
    window: HWND,
    deadline: Instant,
) -> (Vec<ContextFile>, Vec<ContextFolder>) {
    (|| unsafe {
        let walker = uia.RawViewWalker().ok()?;
        let mut element = hit.clone();
        let mut selected_item = false;
        for _ in 0..4 {
            if Instant::now() >= deadline {
                return None;
            }
            let control = element.CurrentControlType().ok()?;
            if control == UIA_ListItemControlTypeId || control == UIA_DataItemControlTypeId {
                selected_item = element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                    .ok()?
                    .CurrentIsSelected()
                    .ok()?
                    .as_bool();
                break;
            }
            element = walker.GetParentElement(&element).ok()?;
        }
        if !selected_item {
            return None;
        }
        let mut files = Vec::new();
        let mut folders = Vec::new();
        for path in explorer_selection_paths(window, deadline) {
            if let Some(file) = ContextFile::open(&path) {
                files.push(file);
            } else if let Some(folder) = ContextFolder::open(&path) {
                folders.push(folder);
            }
        }
        Some((files, folders))
    })()
    .unwrap_or_default()
}

fn explorer_selection_paths(window: HWND, deadline: Instant) -> Vec<PathBuf> {
    (|| unsafe {
        let shell: IShellWindows = CoCreateInstance(
            &ShellWindows,
            None,
            CLSCTX_INPROC_SERVER | CLSCTX_LOCAL_SERVER,
        )
        .ok()?;
        let count = shell.Count().ok()?.clamp(0, 64);
        let browser = (0..count)
            .take_while(|_| Instant::now() < deadline)
            .find_map(|index| {
                let dispatch = shell.Item(&index.into()).ok()?;
                let service: IServiceProvider = dispatch.cast().ok()?;
                let browser: IShellBrowser = service.QueryService(&SID_STopLevelBrowser).ok()?;
                let handle = browser.GetWindow().ok()?;
                (GetAncestor(handle.0, GA_ROOT) == window).then_some(browser)
            })?;
        let view: IFolderView2 = browser.QueryActiveShellView().ok()?.cast().ok()?;
        let selection = view.GetSelection(false).ok()?;
        let count = selection.GetCount().ok()?.min(crate::context::MAX_MATERIAL_FILES as u32);
        let mut paths = Vec::new();
        for index in 0..count {
            if Instant::now() >= deadline {
                break;
            }
            let Some(item) = selection.GetItemAt(index).ok() else {
                continue;
            };
            let Some(address) = item.GetDisplayName(SIGDN_FILESYSPATH).ok() else {
                continue;
            };
            let path = address.to_string();
            CoTaskMemFree(Some(address.0.cast()));
            let Ok(path_str) = path else {
                continue;
            };
            paths.push(PathBuf::from(path_str));
        }
        Some(paths)
    })()
    .unwrap_or_default()
}

pub(super) fn pointer_color(point: Point) -> super::ColorSample {
    use windows_sys::Win32::Graphics::Gdi::{GetDC, GetPixel, ReleaseDC};
    unsafe {
        let dc = GetDC(ptr::null_mut());
        if dc.is_null() {
            return Ok(None);
        }
        let color = GetPixel(dc, point.x as i32, point.y as i32);
        ReleaseDC(ptr::null_mut(), dc);
        Ok((color != u32::MAX).then(|| {
            format!(
                "#{:02X}{:02X}{:02X}",
                color & 255,
                color >> 8 & 255,
                color >> 16 & 255
            )
        }))
    }
}

pub(super) fn capture(point: Point, demand: &ContextDemand) -> ContextSnapshot {
    use ContextField::*;
    let deadline = Instant::now() + ENRICHMENT_BUDGET;
    let point = POINT {
        x: point.x as i32,
        y: point.y as i32,
    };
    let window = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) };
    let window_pid = window_pid(window);
    let mut snapshot = ContextSnapshot {
        region: "app".into(),
        window: if demand.contains(&Window) {
            window_context(window)
        } else {
            demand
                .contains(&WindowElements)
                .then(ContextWindow::default)
        },
        ..ContextSnapshot::default()
    };
    if let Some((name, id)) = app_identity(window_pid) {
        snapshot.app_name = name;
        snapshot.app_id = id;
    }
    if demand.iter().all(|field| matches!(field, Application | Window | PointerColor)) {
        return snapshot;
    }

    let Some(_com) = Com::enter() else {
        return snapshot;
    };
    unsafe {
        let Ok(uia) =
            CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        else {
            return snapshot;
        };
        let options = uia.cast::<IUIAutomation2>().ok();
        if let Some(options) = &options {
            let _ = options.SetConnectionTimeout(350);
            let _ = options.SetTransactionTimeout(350);
        }
        let Ok(hit) = uia.ElementFromPoint(AutomationPoint {
            x: point.x,
            y: point.y,
        }) else {
            return snapshot;
        };
        let hit_pid = hit.CurrentProcessId().unwrap_or_default() as u32;
        if hit_pid != 0 && hit_pid != window_pid {
            if let Some((name, id)) = app_identity(hit_pid) {
                snapshot.app_name = name;
                snapshot.app_id = id;
            }
        }
        let browser = browser_app(&snapshot.app_id);
        let control = hit.CurrentControlType().unwrap_or_default();
        let (role, region) = ui_role(control, &snapshot.app_id);
        snapshot.role = if role.is_empty() {
            hit.CurrentLocalizedControlType()
                .map(|role| role.to_string())
                .unwrap_or_default()
        } else {
            role.into()
        };
        snapshot.region = region.into();

        let password = hit.CurrentIsPassword().ok().map(|value| value.as_bool());
        if password == Some(true) {
            return snapshot;
        }
        if demand.contains(&SelectedText) {
            snapshot.selected_text = ui_selection(&hit);
        }
        if demand.contains(&SelectedText)
            && snapshot.selected_text.is_none()
            && matches!(region, "text" | "document" | "link")
        {
            let parent = uia
                .RawViewWalker()
                .and_then(|walker| walker.GetParentElement(&hit))
                .ok();
            let focused = if GetAncestor(GetForegroundWindow(), GA_ROOT) == window {
                uia.GetFocusedElement().ok()
            } else {
                None
            };
            snapshot.selected_text = parent
                .as_ref()
                .into_iter()
                .chain(focused.as_ref())
                .filter(|element| element.CurrentProcessId().ok() == Some(hit_pid as i32))
                .find_map(ui_selection);
        }

        let mut target = ContextElement {
            kind: element_kind(control, region, browser).into(),
            role: snapshot.role.clone(),
            name: None,
            url: None,
        };
        // Keep the existing selection path before the shorter, optional metadata reads.
        if password == Some(false)
            && Instant::now() < deadline
            && options.is_some_and(|options| {
                options.SetConnectionTimeout(ENRICHMENT_TIMEOUT_MS).is_ok()
                    && options.SetTransactionTimeout(ENRICHMENT_TIMEOUT_MS).is_ok()
            })
        {
            if demand.contains(&SelectedFiles)
                && snapshot.app_id == "explorer.exe"
                && !window.is_null()
            {
                let (files, folders) = explorer_items(&uia, &hit, window, deadline);
                snapshot.selected_files = files;
                snapshot.selected_folders = folders;
            }
            if demand.contains(&Target) && !editable_control(control) {
                target.name = ui_name(&hit, deadline);
            }
            if demand.contains(&Target) && control == UIA_HyperlinkControlTypeId {
                target.url = ui_url(&hit, deadline);
            }
            if demand.contains(&Page)
                || demand.contains(&WindowElements)
                || (demand.contains(&Target) && control == UIA_DocumentControlTypeId)
            {
                if let Some(cache) = ui_metadata_cache(&uia) {
                    let window_handle = AutomationWindow(window);
                    let document = if browser && !window.is_null() && Instant::now() < deadline {
                        browser_document(&uia, &cache, &hit, control, window_handle, deadline)
                    } else {
                        None
                    };
                    if let Some(element) = &document {
                        let title = demand
                            .contains(&Page)
                            .then(|| ui_name(element, deadline))
                            .flatten();
                        let url = ui_url(element, deadline);
                        if control == UIA_DocumentControlTypeId {
                            target.url = url.clone();
                        }
                        if demand.contains(&Page) {
                            snapshot.page = Some(ContextPage { title, url });
                        }
                    }
                    if let Some(window) = &mut snapshot.window {
                        if demand.contains(&WindowElements) && Instant::now() < deadline {
                            if let (Ok(walker), Ok(root)) = (
                                uia.ControlViewWalker(),
                                document.map_or_else(|| uia.ElementFromHandle(window_handle), Ok),
                            ) {
                                let mut outline = WindowOutline {
                                    walker,
                                    cache: &cache,
                                    app_id: &snapshot.app_id,
                                    browser,
                                    deadline,
                                    remaining: OUTLINE_NODE_LIMIT,
                                    elements: Vec::new(),
                                };
                                outline.visit_children(&root, 1);
                                window.elements = outline.elements;
                            }
                        }
                    }
                }
            }
        }
        if demand.contains(&Location) || demand.contains(&Target) {
            snapshot.target = Some(target);
        }
    }
    snapshot
}

pub(super) fn desktop_references(
    focus: Option<crate::platform::FocusAnchor>,
) -> Option<super::DesktopReferences> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetGUIThreadInfo, GetWindow, IsWindowVisible, GUITHREADINFO, GW_HWNDNEXT,
    };
    let anchor = focus.or_else(|| unsafe {
        let mut window = GetForegroundWindow();
        for _ in 0..64 {
            if window.is_null() { break; }
            let pid = window_pid(window);
            if pid != 0 && pid != std::process::id() && IsWindowVisible(window) != 0
                && window_context(window).and_then(|w| w.title).is_some()
            {
                return Some(crate::platform::FocusAnchor {
                    hwnd: window as isize,
                    process_id: pid,
                });
            }
            window = GetWindow(window, GW_HWNDNEXT);
        }
        None
    })?;
    let window = anchor.hwnd as HWND;
    if window.is_null() || window_pid(window) != anchor.process_id {
        return None;
    }
    let mut snapshot = super::DesktopReferences {
        source: capture_frontmost(Some(anchor))?,
        ..Default::default()
    };
    let Some(_com) = Com::enter() else {
        return Some(snapshot);
    };
    let deadline = Instant::now() + ENRICHMENT_BUDGET;
    if snapshot.source.app_id == "explorer.exe" {
        snapshot.selected_paths = explorer_selection_paths(window, deadline)
            .into_iter()
            .filter(|path| path.is_file())
            .collect();
        return Some(snapshot);
    }
    unsafe {
        let thread = GetWindowThreadProcessId(window, ptr::null_mut());
        let mut info = GUITHREADINFO::default();
        info.cbSize = mem::size_of::<GUITHREADINFO>() as u32;
        if thread == 0 || GetGUIThreadInfo(thread, &mut info) == 0 || info.hwndFocus.is_null()
            || GetAncestor(info.hwndFocus, GA_ROOT) != window
        {
            return Some(snapshot);
        }
        let Ok(uia) = CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        else {
            return Some(snapshot);
        };
        if let Ok(options) = uia.cast::<IUIAutomation2>() {
            let _ = options.SetConnectionTimeout(350);
            let _ = options.SetTransactionTimeout(350);
        }
        if let Ok(hit) = uia.ElementFromHandle(AutomationWindow(info.hwndFocus)) {
            if hit.CurrentIsPassword().is_ok_and(|value| !value.as_bool()) {
                snapshot.selected_text = ui_selection(&hit);
                if browser_app(&snapshot.source.app_id) {
                    if let Some(cache) = ui_metadata_cache(&uia) {
                        let control = hit.CurrentControlType().unwrap_or_default();
                        let document = browser_document(
                            &uia, &cache, &hit, control, AutomationWindow(window), deadline,
                        );
                        snapshot.source.page_url = document.and_then(|doc| ui_url(&doc, deadline));
                    }
                }
            }
        }
    }
    Some(snapshot)
}

pub(super) fn capture_frontmost(
    focus: Option<crate::platform::FocusAnchor>,
) -> Option<super::FrontmostContext> {
    let hwnd = match focus {
        Some(anchor) => anchor.hwnd as HWND,
        None => unsafe { GetForegroundWindow() },
    };
    if hwnd.is_null() {
        return None;
    }
    let pid = window_pid(hwnd);
    if pid == 0 || pid == std::process::id() {
        return None;
    }
    let (app_name, app_id) = app_identity(pid)?;
    let window_title = window_context(hwnd).and_then(|win| win.title);
    Some(super::FrontmostContext {
        app_name,
        app_id,
        window_title,
        page_url: None,
        document_path: None,
    })
}
