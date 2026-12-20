use crate::{
    bridge::{install_directory, Action, Job},
    engine, FALLBACK,
};
use serde_json::{json, Value};
use std::{
    path::{Component, Path, PathBuf, Prefix},
    process::Command,
    thread,
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalSize, PhysicalPosition},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{IconExtWindows, MonitorHandleExtWindows, WindowBuilderExtWindows},
    },
    window::{Icon, Theme, Window, WindowBuilder},
};
use windows_sys::Win32::{
    Foundation::POINT,
    Graphics::Gdi::{GetMonitorInfoW, MONITORINFO},
    UI::WindowsAndMessaging::GetCursorPos,
};
use wry::{
    NewWindowResponse, PermissionResponse, WebContext, WebView, WebViewBuilder,
    WebViewBuilderExtWindows,
};

const SIZE: LogicalSize<f64> = LogicalSize::new(528., 340.);

enum Message {
    Request(Action),
    Update(Value),
    Finished(Result<Option<PathBuf>, String>),
}

enum State {
    Loading,
    Ready,
    Running(Job),
    Installed(PathBuf),
}

fn window(events: &EventLoop<Message>) -> Result<Window, tao::error::OsError> {
    let icon = Icon::from_resource(32512, None).ok();
    let mut builder = WindowBuilder::new()
        .with_title("安装 Keyline")
        .with_window_icon(icon.clone())
        .with_taskbar_icon(icon)
        .with_inner_size(SIZE)
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_resizable(false)
        .with_maximizable(false)
        .with_minimizable(true)
        .with_drag_and_drop(false)
        .with_visible(false);

    // Get the cursor's monitor before creating the HWND so its initial DPI
    // matches the display where the installer was opened.
    let mut cursor = POINT::default();
    // SAFETY: cursor is a valid, writable POINT.
    let monitor = (unsafe { GetCursorPos(&mut cursor) } != 0)
        .then(|| events.monitor_from_point(cursor.x.into(), cursor.y.into()))
        .flatten()
        .or_else(|| events.primary_monitor());
    if let Some(monitor) = monitor {
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: Tao supplies the monitor handle. The initialized cbSize
        // describes the full writable MONITORINFO buffer.
        if unsafe { GetMonitorInfoW(monitor.hmonitor() as _, &mut info) } != 0 {
            let work = info.rcWork;
            let size = SIZE.to_physical::<i32>(monitor.scale_factor());
            builder = builder.with_position(PhysicalPosition::new(
                work.left + (work.right - work.left - size.width).max(0) / 2,
                work.top + (work.bottom - work.top - size.height).max(0) / 2,
            ));
        }
    }
    builder.build(events)
}

fn webview(
    window: &Window,
    profile: &Path,
    proxy: EventLoopProxy<Message>,
) -> wry::Result<WebView> {
    let mut context = WebContext::new(Some(profile.to_owned()));
    let background = match window.theme() {
        Theme::Dark => (28, 28, 30, 255),
        _ => (255, 255, 255, 255),
    };
    WebViewBuilder::new_with_web_context(&mut context)
        .with_html(include_str!("../installer.html"))
        .with_theme(wry::Theme::Auto)
        .with_background_color(background)
        .with_incognito(true)
        .with_additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI --disable-background-networking",
        )
        .with_devtools(false)
        .with_autoplay(false)
        .with_clipboard(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_browser_extensions_enabled(false)
        .with_hotkeys_zoom(false)
        .with_back_forward_navigation_gestures(false)
        .with_general_autofill_enabled(false)
        .with_permission_handler(|_| PermissionResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_drag_drop_handler(|_| true)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        // NavigateToString uses about:blank for the embedded page.
        .with_navigation_handler(|url| url == "about:blank")
        .with_ipc_handler(move |request| {
            if request.uri() == "about:blank" {
                if let Ok(action) = serde_json::from_str(request.body()) {
                    let _ = proxy.send_event(Message::Request(action));
                }
            }
        })
        .build(window)
}

fn browse(window: &Window, current: &Path) -> Option<Value> {
    let mut picker = rfd::FileDialog::new()
        .set_parent(window)
        .set_title("选择 Keyline 的安装位置");
    // Don't resolve arbitrary UNC paths typed into the input in the UI thread.
    if current.is_absolute()
        && matches!(current.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    {
        picker = picker.set_directory(current.parent().unwrap_or(current));
    }
    let selected = install_directory(picker.pick_folder()?);
    Some(match selected.to_str() {
        Some(dir) => json!({"type":"directory","dir":dir}),
        None => json!({"type":"error","message":"此目录名称包含无法识别的字符，请选择其他目录。"}),
    })
}

fn start(
    setup: PathBuf,
    dir: PathBuf,
    shortcut: bool,
    proxy: EventLoopProxy<Message>,
) -> std::io::Result<Job> {
    let job = Job::default();
    let cancel = job.cancel.clone();
    thread::Builder::new()
        .name("install".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(|| {
                engine::install(&setup, &dir, shortcut, &cancel, |event| {
                    let _ = proxy.send_event(Message::Update(event));
                })
            })
            .unwrap_or_else(|_| Err("安装意外中断，请检查目标目录后重试。".into()));
            let _ = proxy.send_event(Message::Finished(result));
        })?;
    Ok(job)
}

fn open(exe: &Path) -> std::io::Result<()> {
    let dir = exe
        .parent()
        .ok_or_else(|| std::io::Error::other("找不到应用目录"))?;
    Command::new(exe).current_dir(dir).spawn()?;
    Ok(())
}

pub fn run(setup: &Path, dir: &Path, profile: &Path) -> Result<u8, Box<dyn std::error::Error>> {
    wry::webview_version()?;
    let mut events = EventLoopBuilder::<Message>::with_user_event().build();
    let window = window(&events)?;
    let view = webview(&window, profile, events.create_proxy())?;
    let proxy = events.create_proxy();
    let send = |event: Value| view.evaluate_script(&format!("window.keylineEvent({event})"));
    let deadline = Instant::now() + Duration::from_secs(12);
    let mut state = State::Loading;
    // Returning from the loop drops the controller before profile cleanup.
    let code = events.run_return(|event, _, flow| {
        *flow = if matches!(state, State::Loading) {
            if Instant::now() >= deadline {
                *flow = ControlFlow::ExitWithCode(FALLBACK.into());
                return;
            }
            ControlFlow::WaitUntil(deadline)
        } else {
            ControlFlow::Wait
        };
        let message = match event {
            Event::UserEvent(message) => message,
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => Message::Request(Action::Close),
            Event::WindowEvent {
                event:
                    WindowEvent::ScaleFactorChanged {
                        scale_factor,
                        new_inner_size,
                        ..
                    },
                ..
            } => {
                *new_inner_size = SIZE.to_physical(scale_factor);
                return;
            }
            _ => return,
        };
        match message {
            Message::Request(Action::Ready) if matches!(state, State::Loading) => {
                if send(json!({"type": "config", "dir": dir})).is_err() {
                    *flow = ControlFlow::ExitWithCode(FALLBACK.into());
                    return;
                }
                state = State::Ready;
                window.set_visible(true);
                window.set_focus();
                let _ = view.focus();
            }
            Message::Request(Action::Drag) => {
                let _ = window.drag_window();
            }
            Message::Request(Action::Minimize) => window.set_minimized(true),
            Message::Request(Action::Close) => match &mut state {
                State::Running(job) => job.request_cancel(true),
                State::Installed(_) => *flow = ControlFlow::Exit,
                _ => *flow = ControlFlow::ExitWithCode(1),
            },
            Message::Request(Action::Cancel) => {
                if let State::Running(job) = &mut state {
                    job.request_cancel(false);
                }
            }
            Message::Request(Action::Browse { dir }) if matches!(state, State::Ready) => {
                if let Some(event) = browse(&window, &dir) {
                    let _ = send(event);
                }
            }
            Message::Request(Action::Install { dir, shortcut })
                if matches!(state, State::Ready) =>
            {
                match start(setup.to_owned(), dir, shortcut, proxy.clone()) {
                    Ok(job) => state = State::Running(job),
                    Err(e) => {
                        let message = format!("无法启动安装：{e}");
                        let _ = send(json!({"type": "error", "message": message}));
                    }
                }
            }
            Message::Update(event) => {
                if let State::Running(job) = &mut state {
                    if event["type"] == "locked" {
                        job.locked = true;
                        window.set_closable(false);
                    }
                    let _ = send(event);
                }
            }
            Message::Finished(result) => {
                let State::Running(job) = &state else {
                    return;
                };
                window.set_closable(true);
                // Cancellation may race the point of no return. Only a
                // confirmed cancellation can discard the installation UI.
                match result {
                    Ok(Some(exe)) => {
                        state = State::Installed(exe);
                        let _ = send(json!({"type": "done"}));
                    }
                    Ok(None) if job.close_on_cancel => *flow = ControlFlow::ExitWithCode(1),
                    Ok(None) => {
                        state = State::Ready;
                        let _ = send(json!({"type": "cancelled"}));
                    }
                    Err(message) => {
                        state = State::Ready;
                        let _ = send(json!({"type": "error", "message": message}));
                    }
                }
            }
            Message::Request(Action::Open) => {
                if let State::Installed(exe) = &state {
                    match open(exe) {
                        Ok(()) => *flow = ControlFlow::Exit,
                        Err(e) => {
                            let message = format!("请从开始菜单打开 Keyline。{e}");
                            let _ = send(json!({
                                "type": "error", "message": message, "installed": true
                            }));
                        }
                    }
                }
            }
            _ => {}
        }
    });
    // WM_QUIT can also end the loop with zero before installation completes.
    Ok(match state {
        State::Installed(_) => 0,
        State::Loading if code == i32::from(FALLBACK) => FALLBACK,
        _ => 1,
    })
}
