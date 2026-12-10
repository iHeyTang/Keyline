use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

mod demand;
pub(crate) use demand::{ContextDemand, ContextField};
struct PermissionRequired;
type ColorSample = Result<Option<String>, PermissionRequired>;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition};

#[cfg(target_os = "macos")]
#[path = "context/macos.rs"]
mod native;
#[cfg(target_os = "windows")]
#[path = "context/windows.rs"]
mod native;

const DEFAULT_HOLD_MS: u32 = 200;
const HOLD_MS_RANGE: std::ops::RangeInclusive<u32> = 120..=1_500;
const HOLD_MS_FILE: &str = "context-hold-duration-ms";
static HOLD_MS: AtomicU32 = AtomicU32::new(DEFAULT_HOLD_MS);
const MOVE_TOLERANCE: f64 = 9.0;
const SELECTION_LIMIT: usize = 4_000;
static CONFIGURED: AtomicBool = AtomicBool::new(true);
static INSTALLED: AtomicBool = AtomicBool::new(false);
static CONFIG_WRITE: Mutex<()> = Mutex::new(());

#[cfg(target_os = "macos")]
pub(crate) use native::input::{is_passive_menu, resize_passive_menu, set_passive_menu};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextSnapshot {
    pub(crate) app_name: String,
    pub(crate) app_id: String,
    pub(crate) region: String,
    pub(crate) role: String,
    pub(crate) selected_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pointer_color: Option<String>,
    #[serde(default, skip_serializing_if = "ContextDemand::is_empty")]
    pub(crate) missing_permissions: ContextDemand,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) window: Option<ContextWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) target: Option<ContextElement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) page: Option<ContextPage>,
    #[serde(skip)]
    pub(crate) selected_image: Option<ContextImage>,
    #[serde(skip)]
    pub(crate) selected_files: Vec<ContextFile>,
}

pub(super) const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_CONTEXT_FILE_BYTES: usize = 10 * 1024 * 1024;

#[derive(Clone, Serialize)]
pub(crate) struct ContextImage {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(rename = "type")]
    pub(crate) mime: &'static str,
    #[serde(skip)]
    pub(crate) bytes: Arc<[u8]>,
}

#[derive(Clone, Serialize)]
pub(crate) struct ContextFile {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(rename = "type")]
    pub(crate) mime: &'static str,
    #[serde(skip)]
    file: Arc<Mutex<File>>,
}

impl ContextFile {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(super) fn open(path: &std::path::Path) -> Option<Self> {
        use std::fs::OpenOptions;

        let name: String = path
            .file_name()?
            .to_string_lossy()
            .chars()
            .filter(|ch| !ch.is_control())
            .take(240)
            .collect();
        if name.is_empty() {
            return None;
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        #[cfg(target_os = "windows")]
        {
            use std::{
                os::windows::fs::OpenOptionsExt,
                path::{Component, Prefix},
            };
            use windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

            if !path.is_absolute()
                || !matches!(
                    path.components().next(),
                    Some(Component::Prefix(prefix))
                        if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
                )
            {
                return None;
            }
            options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0);
        }
        let file = options.open(path).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() > MAX_CONTEXT_FILE_BYTES as u64 {
            return None;
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::MetadataExt;
            use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                return None;
            }
        }
        let extension = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let mime = match extension.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "json" => "application/json",
            "pdf" => "application/pdf",
            "csv" => "text/csv",
            "md" | "markdown" => "text/markdown",
            "txt" => "text/plain",
            _ => "application/octet-stream",
        };
        Some(Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            mime,
            file: Arc::new(Mutex::new(file)),
        })
    }

    pub(crate) fn read(&self, max: usize) -> Result<Vec<u8>, String> {
        let error = "无法读取选中的文件。";
        let mut file = self.file.lock().map_err(|_| error)?;
        let size = file.metadata().map_err(|_| error)?.len();
        if size > max as u64 {
            return Err("单个附件不能超过 10 MB，合计不能超过 16 MB。".into());
        }
        file.seek(SeekFrom::Start(0)).map_err(|_| error)?;
        let mut bytes = Vec::with_capacity(size as usize);
        (&mut *file)
            .take(max as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| error)?;
        if bytes.len() > max {
            return Err("单个附件不能超过 10 MB，合计不能超过 16 MB。".into());
        }
        Ok(bytes)
    }
}

impl ContextImage {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
        Some(if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            ("image/png", "png")
        } else if bytes.starts_with(b"\xff\xd8\xff") {
            ("image/jpeg", "jpg")
        } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
            ("image/gif", "gif")
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            ("image/webp", "webp")
        } else if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
            ("image/tiff", "tiff")
        } else if bytes.starts_with(b"BM") && bytes.len() >= 26 {
            ("image/bmp", "bmp")
        } else if bytes.starts_with(b"\0\0\x01\0") && bytes.len() >= 22 {
            ("image/vnd.microsoft.icon", "ico")
        } else if bytes.get(4..8) == Some(b"ftyp") {
            match bytes.get(8..12)? {
                b"avif" | b"avis" => ("image/avif", "avif"),
                b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" => ("image/heic", "heic"),
                _ => return None,
            }
        } else {
            return None;
        })
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn from_bytes(name: Option<String>, bytes: Vec<u8>) -> Option<Self> {
        if bytes.len() > MAX_IMAGE_BYTES {
            return None;
        }
        let (mime, extension) = Self::format(&bytes)?;
        let name = name
            .map(|name| {
                name.chars()
                    .filter(|ch| !ch.is_control())
                    .take(240)
                    .collect::<String>()
            })
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| format!("随境图片.{extension}"));
        Some(Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            mime,
            bytes: bytes.into(),
        })
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(crate) struct ContextWindow {
    pub(crate) id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) elements: Vec<ContextElement>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(crate) struct ContextElement {
    pub(crate) kind: String,
    pub(crate) role: String,
    pub(crate) name: Option<String>,
    pub(crate) url: Option<String>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(crate) struct ContextPage {
    pub(crate) title: Option<String>,
    pub(crate) url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextPermissionStatus {
    supported: bool,
    configured: bool,
    enabled: bool,
    hold_duration_ms: u32,
    accessibility: bool,
    input_monitoring: bool,
}

#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    fn moved_from(self, origin: Self) -> bool {
        (self.x - origin.x).hypot(self.y - origin.y) > MOVE_TOLERANCE
    }

    fn screen_position(self) -> PhysicalPosition<i32> {
        PhysicalPosition::new(self.x.round() as i32, self.y.round() as i32)
    }
}

#[derive(Default)]
enum Gesture<T> {
    #[default]
    Idle,
    Pending {
        deadline: Instant,
        point: Point,
        #[cfg_attr(target_os = "windows", allow(dead_code))]
        down: T,
    },
    Forwarded,
    Triggered,
}

impl<T> Gesture<T> {
    fn press(&mut self, point: Point, down: T) {
        let hold_ms = HOLD_MS.load(Ordering::Relaxed);
        *self = Self::Pending {
            deadline: Instant::now() + Duration::from_millis(u64::from(hold_ms)),
            point,
            down,
        };
    }

    fn crossed_tolerance(&self, point: Point) -> bool {
        matches!(self, Self::Pending { point: start, .. } if point.moved_from(*start))
    }

    fn trigger(&mut self, captures: &SyncSender<(Point, Instant)>) {
        if let Self::Pending { deadline, point, .. } = self {
            if Instant::now() >= *deadline
                && CONFIGURED.load(Ordering::Relaxed)
                && captures.try_send((*point, Instant::now())).is_ok()
            {
                *self = Self::Triggered;
            }
        }
    }
}

fn selected_text(value: String) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.chars().take(SELECTION_LIMIT).collect())
}

pub(crate) fn setup(_app: &AppHandle) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let directory = _app.path().app_config_dir().map_err(|e| e.to_string())?;
        let stored = std::fs::read_to_string(directory.join("context-gesture"));
        CONFIGURED.store(!matches!(stored.as_deref(), Ok("off")), Ordering::Relaxed);
        let hold_ms = std::fs::read_to_string(directory.join(HOLD_MS_FILE))
            .ok()
            .and_then(|value| value.trim().parse::<u32>().ok())
            .filter(|ms| HOLD_MS_RANGE.contains(ms))
            .unwrap_or(DEFAULT_HOLD_MS);
        HOLD_MS.store(hold_ms, Ordering::Relaxed);
        let app = _app.clone();
        // Avoid queueing past gestures if another app's accessibility provider is busy.
        let (request, receive) = mpsc::sync_channel::<(Point, Instant)>(0);
        thread::Builder::new()
            .name("context-capture".into())
            .spawn(move || {
                while let Ok((point, at)) = receive.recv() {
                    let demand = demand::for_gesture(&app);
                    let snapshot = demand::capture_plan(&demand, || native::capture(point, &demand), || native::pointer_color(point));
                    if CONFIGURED.load(Ordering::Relaxed) && at.elapsed() < Duration::from_secs(2) {
                        crate::launcher::show_context(&app, snapshot, point.screen_position());
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        native::start(request, _app.clone())?;
        #[cfg(target_os = "windows")]
        native::start(request)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn context_permission_status() -> ContextPermissionStatus {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let (supported, accessibility, input_monitoring) = {
        let (accessibility, input_monitoring) = native::permissions();
        (true, accessibility, input_monitoring)
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let (supported, accessibility, input_monitoring) = (false, false, false);

    let configured = CONFIGURED.load(Ordering::Relaxed);
    ContextPermissionStatus {
        supported,
        configured,
        enabled: configured && INSTALLED.load(Ordering::Relaxed),
        hold_duration_ms: HOLD_MS.load(Ordering::Relaxed),
        accessibility,
        input_monitoring,
    }
}

#[tauri::command]
pub(crate) fn set_context_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<ContextPermissionStatus, String> {
    let _guard = CONFIG_WRITE.lock().map_err(|e| e.to_string())?;
    persist_gesture_preference(&app, "context-gesture", if enabled { b"on" } else { b"off" })?;
    CONFIGURED.store(enabled, Ordering::Relaxed);
    Ok(context_permission_status())
}

#[tauri::command]
pub(crate) fn set_context_hold_duration(
    app: AppHandle,
    hold_duration_ms: u32,
) -> Result<ContextPermissionStatus, String> {
    if !HOLD_MS_RANGE.contains(&hold_duration_ms) {
        return Err("请输入 1 到 60000 之间的整数毫秒数。".into());
    }
    let _guard = CONFIG_WRITE.lock().map_err(|e| e.to_string())?;
    persist_gesture_preference(&app, HOLD_MS_FILE, hold_duration_ms.to_string().as_bytes())?;
    HOLD_MS.store(hold_duration_ms, Ordering::Relaxed);
    Ok(context_permission_status())
}

fn persist_gesture_preference(app: &AppHandle, name: &str, value: &[u8]) -> Result<(), String> {
    let directory = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let mut setting = tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
    use std::io::Write;
    setting
        .write_all(value)
        .map_err(|e| e.to_string())?;
    setting
        .persist(directory.join(name))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn open_context_permissions(input: Option<ContextField>) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    let _ = input;
    #[cfg(target_os = "macos")]
    {
        let (accessibility, input_monitoring) = native::permissions();
        let pane = if input == Some(ContextField::PointerColor) {
            if native::request_screen_capture_access() { return Ok(()); }
            "Privacy_ScreenCapture"
        } else if accessibility && !input_monitoring {
            "Privacy_ListenEvent"
        } else {
            "Privacy_Accessibility"
        };
        let url = format!("x-apple.systempreferences:com.apple.preference.security?{pane}");
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .map_err(|error| error.to_string())?;
        if !status.success() {
            return Err("无法打开系统权限设置。".into());
        }
    }
    Ok(())
}
