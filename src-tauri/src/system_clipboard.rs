use std::{
    collections::BTreeMap,
    fs,
    io::{self, Cursor},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use base64::Engine as _;
use crossbeam_channel::{bounded, Receiver, Sender};
use image::{codecs::png::PngDecoder, DynamicImage, ImageDecoder, Limits, RgbaImage};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::launcher::pinned::is_pinned_label;
use crate::records::{self, RecordStore};

#[path = "system_clipboard/legacy.rs"]
mod legacy;

#[cfg(target_os = "macos")]
#[path = "system_clipboard/macos.rs"]
mod native;
#[cfg(target_os = "windows")]
#[path = "system_clipboard/windows.rs"]
mod native;

const POLL_INTERVAL: Duration = Duration::from_millis(350);
const MAX_ENTRIES: usize = 100;
const MAX_TEXT_BYTES: usize = 32 * 1024;
const MAX_TOOL_CLIPBOARD_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_PREVIEW_TEXT_BYTES: usize = 16 * 1024;
const MAX_PREVIEW_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CAPTURE_TEXT_BYTES: usize = 1024 * 1024;
const MAX_IMAGE_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE_PIXELS: u64 = 16_777_216;
const MAX_IMAGE_BYTES: usize = 24 * 1024 * 1024;
const MAX_CAPTURE_IMAGE_BYTES: usize = 128 * 1024 * 1024;
const MAX_PREFERENCES_BYTES: u64 = 512 * 1024;

const BUILTIN_IGNORED_APP_IDS: &[&str] = &[
    "com.agilebits.onepassword7",
    "com.1password.1password",
    "com.bitwarden.desktop",
    "com.apple.keychainaccess",
    "com.lastpass.lastpass",
    "org.keepassxc.keepassxc",
    "com.dashlane.dashlanephonefinal",
    "com.enpass.enpass",
];

fn normalize_ignored_app_list(raw: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for entry in raw {
        let clean = entry.trim();
        if clean.is_empty() || clean.len() > 160 {
            continue;
        }
        let lower = clean.to_lowercase();
        if !out.iter().any(|existing: &String| existing.to_lowercase() == lower) {
            out.push(clean.to_owned());
        }
        if out.len() >= 64 {
            break;
        }
    }
    out
}

fn load_ignored_apps(app: &AppHandle) -> Result<Vec<String>, String> {
    let path = records::data_path(app, "clipboard-ignored-apps.json")?;
    match fs::symlink_metadata(&path) {
        Ok(_) => Ok(normalize_ignored_app_list(records::read_json(
            &path,
            MAX_PREFERENCES_BYTES,
        )?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(records::friendly(error)),
    }
}

fn app_matches_ignored_list(
    bundle_id: Option<&str>,
    app_name: Option<&str>,
    custom_ignored: &[String],
) -> bool {
    let bid_lower = bundle_id.map(|s| s.trim().to_lowercase());
    let name_lower = app_name.map(|s| s.trim().to_lowercase());
    if let Some(ref bid) = bid_lower {
        if BUILTIN_IGNORED_APP_IDS.iter().any(|b| bid == b) {
            return true;
        }
    }
    for rule in custom_ignored {
        let r = rule.trim().to_lowercase();
        if r.is_empty() {
            continue;
        }
        if bid_lower.as_deref().is_some_and(|b| b == r || b.contains(&r)) {
            return true;
        }
        if name_lower.as_deref().is_some_and(|n| n == r || n.contains(&r)) {
            return true;
        }
    }
    false
}

enum ClipboardRead {
    Retry,
    Skip,
    Text(String),
    Image(ClipboardImage),
}

struct ImageMetadata {
    width: u32,
    height: u32,
    bytes: usize,
}
struct ClipboardImage {
    png: Vec<u8>,
    metadata: ImageMetadata,
    fingerprint: String,
}

impl ClipboardImage {
    fn from_png(png: &[u8]) -> Option<Self> {
        let pixels = decode_png(png)?;
        Self::from_rgba(pixels.width(), pixels.height(), pixels.as_raw())
    }

    fn from_rgba(width: u32, height: u32, rgba: &[u8]) -> Option<Self> {
        if !valid_dimensions(width, height)
            || rgba.len() as u64 != u64::from(width) * u64::from(height) * 4
        {
            return None;
        }
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header().ok()?.write_image_data(rgba).ok()?;
        (png.len() <= MAX_IMAGE_BYTES).then(|| Self {
            metadata: ImageMetadata {
                width,
                height,
                bytes: png.len(),
            },
            png,
            fingerprint: image_fingerprint(width, height, rgba),
        })
    }
}

fn valid_dimensions(width: u32, height: u32) -> bool {
    width > 0 && height > 0 && u64::from(width) * u64::from(height) <= MAX_IMAGE_PIXELS
}

pub(crate) fn decode_png(data: &[u8]) -> Option<RgbaImage> {
    if data.len() > MAX_IMAGE_SOURCE_BYTES {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_alloc = Some((MAX_IMAGE_PIXELS * 8) + MAX_IMAGE_SOURCE_BYTES as u64);
    let decoder = PngDecoder::with_limits(Cursor::new(data), limits).ok()?;
    let (width, height) = decoder.dimensions();
    if !valid_dimensions(width, height) {
        return None;
    }
    Some(DynamicImage::from_decoder(decoder).ok()?.into_rgba8())
}

fn text_fingerprint(text: &str) -> String {
    format!("text-{:x}", Sha256::digest(text.as_bytes()))
}

fn image_fingerprint(width: u32, height: u32, rgba: &[u8]) -> String {
    let mut fingerprint = Sha256::new();
    fingerprint.update(width.to_le_bytes());
    fingerprint.update(height.to_le_bytes());
    fingerprint.update(rgba);
    format!("image-{:x}", fingerprint.finalize())
}

struct Capture {
    metadata: Value,
    png: Option<Vec<u8>>,
}

impl Capture {
    fn text(text: String) -> Option<Self> {
        if text.len() > MAX_TEXT_BYTES || text.trim().is_empty() || text.contains('\0') {
            return None;
        }
        let fingerprint = text_fingerprint(&text);
        Some(Self {
            metadata: json!({"kind":"clipboard.text","fingerprint":fingerprint,"text":text}),
            png: None,
        })
    }

    fn image(image: ClipboardImage) -> Self {
        let ImageMetadata {
            width,
            height,
            bytes,
        } = image.metadata;
        Self {
            metadata: json!({
                "kind":"clipboard.image",
                "fingerprint":image.fingerprint,
                "width":width,
                "height":height,
                "bytes":bytes,
            }),
            png: Some(image.png),
        }
    }
}

// Only clipboard captures participate in the monitor's retention policy. Other
// records in the same extension remain owned by the extension.
fn capture_sizes(metadata: &Value) -> Option<(usize, usize)> {
    match metadata.get("kind")?.as_str()? {
        "clipboard.text" => Some((metadata.get("text")?.as_str()?.len(), 0)),
        "clipboard.image" => Some((0, usize::try_from(metadata.get("bytes")?.as_u64()?).ok()?)),
        _ => None,
    }
}

fn store_capture(app: &AppHandle, id: &str, capture: &Capture) -> Result<(), String> {
    let previous = records::list_records(app, id)?;
    let pinned_fps = records::load_pinned_fingerprints(app).unwrap_or_default();
    let attachments = capture.png.as_deref().map(|png| [("png", png)]);
    records::create_record(
        app,
        id,
        capture.metadata.clone(),
        attachments.as_ref().map_or(&[], |files| files.as_slice()),
    )?;
    let (mut text_bytes, mut image_bytes) = capture_sizes(&capture.metadata).unwrap_or_default();
    let mut entries = 1;
    let mut limit_reached = false;
    let fingerprint = capture.metadata.get("fingerprint");
    for record in previous {
        let Some((text, image)) = capture_sizes(&record.metadata) else {
            continue;
        };
        let rec_fp = record.metadata.get("fingerprint").and_then(Value::as_str);
        if record.metadata.get("fingerprint") != fingerprint {
            // Pinned items are protected from rolling eviction
            if rec_fp.is_some_and(|fp| pinned_fps.contains(fp)) {
                continue;
            }
            text_bytes = text_bytes.saturating_add(text);
            image_bytes = image_bytes.saturating_add(image);
            entries += 1;
            limit_reached |= entries > MAX_ENTRIES
                || text_bytes > MAX_CAPTURE_TEXT_BYTES
                || image_bytes > MAX_CAPTURE_IMAGE_BYTES;
            if !limit_reached {
                continue;
            }
        }
        records::delete_record(app, id, &record.id)?;
    }
    Ok(())
}

#[derive(Default)]
struct Recorder {
    enabled: bool,
    sequence: Option<u64>,
    generation: u64,
    ignored_write: Option<(u64, String)>,
}

impl Recorder {
    fn reset(&mut self, enabled: bool, sequence: Option<u64>) {
        self.enabled = enabled;
        self.sequence = sequence;
        self.ignored_write = None;
        self.generation = self.generation.wrapping_add(1);
    }

    fn wants_capture(&mut self, sequence: u64) -> bool {
        if !self.enabled {
            return false;
        }
        match self.sequence {
            Some(previous) => previous != sequence,
            None => {
                self.sequence = Some(sequence);
                false
            }
        }
    }

    fn accepts(&self, generation: u64, sequence: u64) -> bool {
        self.enabled && self.generation == generation && self.sequence != Some(sequence)
    }

    fn ignores(&mut self, sequence: u64, capture: &Capture) -> bool {
        if self
            .ignored_write
            .as_ref()
            .is_none_or(|(ignored, _)| *ignored != sequence)
        {
            return false;
        }
        self.ignored_write.take().is_some_and(|(_, fingerprint)| {
            capture.metadata.get("fingerprint").and_then(Value::as_str)
                == Some(fingerprint.as_str())
        })
    }
}

pub(crate) struct SystemClipboard {
    recorders: Mutex<BTreeMap<String, Recorder>>,
    notify: Sender<()>,
    wake: Receiver<()>,
    stopped: AtomicBool,
}

impl Default for SystemClipboard {
    fn default() -> Self {
        let (notify, wake) = bounded(1);
        Self {
            recorders: Mutex::default(),
            notify,
            wake,
            stopped: AtomicBool::new(false),
        }
    }
}

fn load_preferences(app: &AppHandle) -> Result<BTreeMap<String, bool>, String> {
    let path = records::data_path(app, "clipboard-capture.json")?;
    match fs::symlink_metadata(&path) {
        Ok(_) => records::read_json(&path, MAX_PREFERENCES_BYTES),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(records::friendly(error)),
    }
}

pub(crate) fn is_capture_enabled(app: &AppHandle) -> Result<bool, String> {
    Ok(load_preferences(app)?
        .get(records::CLIPBOARD_NAMESPACE)
        .copied()
        .unwrap_or(true))
}

pub(crate) fn start(app: &AppHandle) -> Result<(), String> {
    let app = app.clone();
    thread::Builder::new()
        .name("system-clipboard".into())
        .spawn(move || monitor(&app))
        .map(|_| ())
        .map_err(records::friendly)
}

pub(crate) fn shutdown(app: &AppHandle) {
    let state = app.state::<SystemClipboard>();
    state.stopped.store(true, Ordering::Release);
    let _ = state.notify.try_send(());
}

pub(crate) fn sync_coexistence_yield(app: &AppHandle, yielding: bool) {
    let state = app.state::<SystemClipboard>();
    if !yielding {
        // Resuming from yield: advance sequence baseline so items copied while the
        // production Keyline app was running are not retroactively captured into Dev.
        if let Ok(mut recorders) = state.recorders.lock() {
            let current = native::sequence();
            for recorder in recorders.values_mut() {
                if recorder.enabled {
                    recorder.reset(true, current);
                }
            }
        }
    }
    let _ = state.notify.try_send(());
}

fn initialize(app: &AppHandle) -> Result<(), String> {
    let access = app.state::<RecordStore>();
    let _guard = access.0.lock().map_err(records::friendly)?;
    let mut preferences = load_preferences(app)?;
    if let Err(error) = legacy::migrate(app, &mut preferences) {
        eprintln!("Could not migrate clipboard history: {error}");
    }
    let enabled = preferences
        .get(records::CLIPBOARD_NAMESPACE)
        .copied()
        .unwrap_or(true);
    let state = app.state::<SystemClipboard>();
    let mut recorders = state.recorders.lock().map_err(records::friendly)?;
    let recorder = recorders
        .entry(records::CLIPBOARD_NAMESPACE.to_owned())
        .or_default();
    if recorder.enabled != enabled {
        recorder.reset(enabled, native::sequence());
    }
    let _ = state.notify.try_send(());
    Ok(())
}

type CaptureTargets = Vec<(String, u64)>;

fn capture_targets(app: &AppHandle) -> Result<(bool, Option<(u64, CaptureTargets)>), String> {
    let state = app.state::<SystemClipboard>();
    let mut recorders = state.recorders.lock().map_err(records::friendly)?;
    if !recorders.values().any(|recorder| recorder.enabled) {
        return Ok((false, None));
    }
    let Some(sequence) = native::sequence() else {
        return Ok((true, None));
    };
    let targets = recorders
        .iter_mut()
        .filter_map(|(id, recorder)| {
            recorder
                .wants_capture(sequence)
                .then(|| (id.clone(), recorder.generation))
        })
        .collect::<Vec<_>>();
    Ok((true, (!targets.is_empty()).then_some((sequence, targets))))
}

fn commit_capture(
    app: &AppHandle,
    sequence: u64,
    targets: CaptureTargets,
    read: ClipboardRead,
) -> Result<(), String> {
    let capture = match read {
        ClipboardRead::Retry => return Ok(()),
        ClipboardRead::Skip => None,
        ClipboardRead::Text(text) => Capture::text(text),
        ClipboardRead::Image(image) => Some(Capture::image(image)),
    };
    let access = app.state::<RecordStore>();
    let _guard = access.0.lock().map_err(records::friendly)?;
    let state = app.state::<SystemClipboard>();
    if state.stopped.load(Ordering::Acquire) || crate::coexistence::is_yielding() {
        return Ok(());
    }
    let custom_ignored = load_ignored_apps(app).unwrap_or_default();
    let frontmost = native::frontmost_app_identity();
    let frontmost_ignored = frontmost.as_ref().is_some_and(|(bid, name)| {
        app_matches_ignored_list(bid.as_deref(), name.as_deref(), &custom_ignored)
    });
    let mut recorders = state.recorders.lock().map_err(records::friendly)?;
    for (id, generation) in targets {
        let Some(recorder) = recorders.get_mut(&id) else {
            continue;
        };
        if !recorder.accepts(generation, sequence) {
            continue;
        }
        recorder.sequence = Some(sequence);
        if frontmost_ignored {
            continue;
        }
        if let Some(capture) = capture
            .as_ref()
            .filter(|capture| !recorder.ignores(sequence, capture))
        {
            if let Err(error) = store_capture(app, &id, capture) {
                eprintln!("Could not store clipboard capture: {error}");
            }
        }
    }
    Ok(())
}

fn monitor(app: &AppHandle) {
    if let Err(error) = initialize(app) {
        eprintln!("Could not initialize clipboard capture: {error}");
    }
    let state = app.state::<SystemClipboard>();
    while !state.stopped.load(Ordering::Acquire) {
        if crate::coexistence::is_yielding() {
            let _ = state.wake.recv_timeout(Duration::from_secs(1));
            continue;
        }
        let (active, capture) = capture_targets(app).unwrap_or((false, None));
        if let Some((sequence, targets)) = capture {
            // Release application locks before reading a potentially delayed OS provider.
            if !state.stopped.load(Ordering::Acquire) && !crate::coexistence::is_yielding() {
                let _ = commit_capture(app, sequence, targets, native::read(sequence));
            }
        }
        if active {
            let _ = state.wake.recv_timeout(POLL_INTERVAL);
        } else {
            let _ = state.wake.recv();
        }
    }
}

fn ignore_write(app: &AppHandle, id: &str, fingerprint: String) {
    let state = app.state::<SystemClipboard>();
    let (Some(sequence), Ok(mut recorders)) = (native::sequence(), state.recorders.lock()) else {
        return;
    };
    if let Some(recorder) = recorders.get_mut(id) {
        recorder.ignored_write = Some((sequence, fingerprint));
    }
}

pub(crate) fn ignore_text_write(app: &AppHandle, id: &str, text: &str) {
    ignore_write(app, id, text_fingerprint(text));
}

pub(crate) fn ignore_image_write(app: &AppHandle, id: &str, pixels: &RgbaImage) {
    ignore_write(
        app,
        id,
        image_fingerprint(pixels.width(), pixels.height(), pixels.as_raw()),
    );
}

fn capture_window(window: &WebviewWindow) -> Result<(), String> {
    if matches!(
        window.label(),
        "launcher"
            | "context"
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | "settings"
    ) || is_pinned_label(window.label())
    {
        Ok(())
    } else {
        Err(crate::i18n::tr(
            "此窗口无法使用剪贴板记录能力。",
            "Clipboard recording is not available in this window.",
        )
        .into())
    }
}

#[tauri::command]
pub async fn clipboard_capture_status(window: WebviewWindow) -> Result<bool, String> {
    capture_window(&window)?;
    records::store_job(window.app_handle().clone(), |app| is_capture_enabled(app)).await
}

#[tauri::command]
pub async fn clipboard_set_capture(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    capture_window(&window)?;
    records::store_job(window.app_handle().clone(), move |app| {
        let key = records::CLIPBOARD_NAMESPACE.to_owned();
        let mut preferences = load_preferences(app)?;
        let state = app.state::<SystemClipboard>();
        let mut recorders = state.recorders.lock().map_err(records::friendly)?;
        if preferences.get(&key).copied().unwrap_or(true) != enabled {
            preferences.insert(key.clone(), enabled);
            let path = records::data_path(app, "clipboard-capture.json")?;
            records::save_json(&path, &preferences, MAX_PREFERENCES_BYTES)?;
        }
        let recorder = recorders.entry(key).or_default();
        if recorder.enabled != enabled {
            recorder.reset(enabled, native::sequence());
        }
        let _ = state.notify.try_send(());
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn clipboard_ignored_apps_get(window: WebviewWindow) -> Result<Vec<String>, String> {
    capture_window(&window)?;
    records::store_job(window.app_handle().clone(), load_ignored_apps).await
}

#[tauri::command]
pub async fn clipboard_ignored_apps_set(
    window: WebviewWindow,
    apps: Vec<String>,
) -> Result<Vec<String>, String> {
    capture_window(&window)?;
    let normalized = normalize_ignored_app_list(apps);
    records::store_job(window.app_handle().clone(), move |app| {
        let path = records::data_path(app, "clipboard-ignored-apps.json")?;
        records::save_json(&path, &normalized, MAX_PREFERENCES_BYTES)?;
        Ok(normalized)
    })
    .await
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClipboardPreview {
    pub sequence: u64,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
}

impl ClipboardPreview {
    fn empty(sequence: u64) -> Self {
        Self {
            sequence,
            kind: "empty",
            text: None,
            image_base64: None,
            image_width: None,
            image_height: None,
        }
    }

    fn from_text(sequence: u64, raw: String) -> Self {
        if raw.trim().is_empty() || raw.contains('\0') {
            return Self::empty(sequence);
        }
        let text = if raw.len() > MAX_PREVIEW_TEXT_BYTES {
            let mut end = MAX_PREVIEW_TEXT_BYTES;
            while end > 0 && !raw.is_char_boundary(end) {
                end -= 1;
            }
            raw[..end].to_owned()
        } else {
            raw
        };
        Self {
            sequence,
            kind: "text",
            text: Some(text),
            image_base64: None,
            image_width: None,
            image_height: None,
        }
    }

    fn from_image(sequence: u64, image: ClipboardImage) -> Self {
        if image.png.is_empty() || image.png.len() > MAX_PREVIEW_IMAGE_BYTES {
            return Self::empty(sequence);
        }
        Self {
            sequence,
            kind: "image",
            text: None,
            image_base64: Some(base64::engine::general_purpose::STANDARD.encode(&image.png)),
            image_width: Some(image.metadata.width),
            image_height: Some(image.metadata.height),
        }
    }
}

pub(crate) fn read_preview() -> ClipboardPreview {
    for _ in 0..3 {
        let Some(sequence) = native::sequence() else {
            return ClipboardPreview::empty(0);
        };
        match native::read(sequence) {
            ClipboardRead::Retry => continue,
            ClipboardRead::Skip => return ClipboardPreview::empty(sequence),
            ClipboardRead::Text(text) => return ClipboardPreview::from_text(sequence, text),
            ClipboardRead::Image(image) => return ClipboardPreview::from_image(sequence, image),
        }
    }
    ClipboardPreview::empty(0)
}

#[tauri::command]
pub(crate) async fn launcher_clipboard_preview(
    window: WebviewWindow,
) -> Result<ClipboardPreview, String> {
    let label = window.label();
    if !matches!(
        label,
        "launcher" | "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) && !is_pinned_label(label)
    {
        return Err(crate::i18n::tr(
            "当前窗口无法读取剪贴板预览。",
            "This window cannot read the clipboard preview.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(read_preview)
        .await
        .map_err(|_| {
            crate::i18n::tr("无法读取剪贴板内容。", "Could not read clipboard contents.").into()
        })
}

#[tauri::command]
pub(crate) async fn read_clipboard_text(window: WebviewWindow) -> Result<Option<String>, String> {
    let label = window.label();
    if !matches!(
        label,
        "launcher" | "context" | "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) && !is_pinned_label(label)
    {
        return Err(crate::i18n::tr(
            "当前窗口无法读取剪贴板文本。",
            "This window cannot read clipboard text.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(|| native::read_plain_text(MAX_TOOL_CLIPBOARD_TEXT_BYTES))
        .await
        .map_err(|_| {
            crate::i18n::tr("无法读取剪贴板文本。", "Could not read clipboard text.").into()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paused_generation_cannot_commit_and_resuming_skips_existing_clipboard() {
        let mut recorder = Recorder::default();
        recorder.reset(true, Some(5));
        assert!(!recorder.wants_capture(5));
        assert!(recorder.wants_capture(6));
        let pending = recorder.generation;
        recorder.reset(false, None);
        assert!(!recorder.accepts(pending, 6));
        recorder.reset(true, Some(6));
        assert!(!recorder.wants_capture(6));
        assert!(!recorder.accepts(pending, 7));
        assert!(recorder.accepts(recorder.generation, 7));
    }

    #[test]
    fn bounds_and_preserves_capture_contents() {
        let capture = Capture::text("  details\n".into()).unwrap();
        assert_eq!(capture.metadata["text"], "  details\n");
        assert_eq!(capture_sizes(&capture.metadata), Some((10, 0)));
        assert!(Capture::text(" \n".into()).is_none());
        assert!(Capture::text("x".repeat(MAX_TEXT_BYTES + 1)).is_none());
        assert!(Capture::text("invalid\0".into()).is_none());
        let pixels = [25, 70, 110, 80, 10, 20, 30, 255];
        let image = ClipboardImage::from_rgba(2, 1, &pixels).unwrap();
        let capture = Capture::image(image);
        let png = capture.png.unwrap();
        assert_eq!(capture_sizes(&capture.metadata), Some((0, png.len())));
        assert_eq!(decode_png(&png).unwrap().as_raw(), &pixels);
    }

    #[test]
    fn ignores_only_the_requested_clipboard_write() {
        let returned = Capture::text("returned".into()).unwrap();
        let external = Capture::text("external".into()).unwrap();
        let mut recorder = Recorder {
            ignored_write: Some((6, text_fingerprint("returned"))),
            ..Recorder::default()
        };
        assert!(!recorder.ignores(5, &external));
        assert!(recorder.ignores(6, &returned));
        assert!(!recorder.ignores(7, &returned));
    }

    #[test]
    fn clipboard_preview_sanitizes_empty_and_truncates_utf8_safely() {
        assert_eq!(ClipboardPreview::from_text(1, "  \n ".into()).kind, "empty");
        assert_eq!(ClipboardPreview::from_text(2, "bad\0text".into()).kind, "empty");
        let long_cjk = "汉".repeat(MAX_PREVIEW_TEXT_BYTES);
        let preview = ClipboardPreview::from_text(3, long_cjk);
        assert_eq!(preview.kind, "text");
        assert!(preview.text.as_deref().unwrap().len() <= MAX_PREVIEW_TEXT_BYTES);
        assert!(preview.text.as_deref().unwrap().ends_with('汉'));
    }
}
