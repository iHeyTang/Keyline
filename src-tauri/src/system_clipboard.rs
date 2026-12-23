use std::{io::Cursor, path::PathBuf};

use base64::Engine as _;
use image::{codecs::png::PngDecoder, DynamicImage, ImageDecoder, Limits, RgbaImage};
use serde::Serialize;
use tauri::WebviewWindow;

use crate::launcher::pinned::is_pinned_label;

#[cfg(target_os = "macos")]
#[path = "system_clipboard/macos.rs"]
mod native;
#[cfg(target_os = "windows")]
#[path = "system_clipboard/windows.rs"]
mod native;

const MAX_TEXT_BYTES: usize = 32 * 1024;
const MAX_TOOL_CLIPBOARD_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_PREVIEW_TEXT_BYTES: usize = 16 * 1024;
const MAX_PREVIEW_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGE_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE_PIXELS: u64 = 16_777_216;
const MAX_IMAGE_BYTES: usize = 24 * 1024 * 1024;

enum ClipboardRead {
    Retry,
    Skip,
    Text(String),
    Image(ClipboardImage),
}

struct ImageMetadata {
    width: u32,
    height: u32,
}
struct ClipboardImage {
    png: Vec<u8>,
    metadata: ImageMetadata,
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
            },
            png,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClipboardFilePreview {
    pub name: String,
    pub mime: String,
    pub size: u64,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<ClipboardFilePreview>>,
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
            files: None,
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
            files: None,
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
            files: None,
        }
    }

    fn from_files(sequence: u64, paths: &[PathBuf]) -> Self {
        let mut items = Vec::new();
        for path in paths.iter().take(6) {
            let Ok(meta) = std::fs::symlink_metadata(path) else {
                continue;
            };
            if !meta.is_file() || meta.file_type().is_symlink() || meta.len() == 0 {
                continue;
            }
            let Some(raw_name) = path.file_name().map(|n| n.to_string_lossy()) else {
                continue;
            };
            let name: String = raw_name
                .chars()
                .filter(|ch| !ch.is_control())
                .take(240)
                .collect();
            if name.is_empty() {
                continue;
            }
            items.push(ClipboardFilePreview {
                mime: crate::context::infer_mime_from_path(path).to_owned(),
                name,
                size: meta.len(),
            });
        }
        if items.is_empty() {
            return Self::empty(sequence);
        }
        Self {
            sequence,
            kind: "files",
            text: None,
            image_base64: None,
            image_width: None,
            image_height: None,
            files: Some(items),
        }
    }
}

pub(crate) fn read_file_paths() -> Vec<PathBuf> {
    native::read_file_paths()
}

pub(crate) fn write_file_paths(paths: &[PathBuf]) -> Result<(), String> {
    native::write_file_paths(paths)
}

pub(crate) fn read_raw_video(max_bytes: usize) -> Option<(Vec<u8>, String)> {
    native::read_raw_video(max_bytes)
}

pub(crate) fn read_preview() -> ClipboardPreview {
    for _ in 0..3 {
        let Some(sequence) = native::sequence() else {
            return ClipboardPreview::empty(0);
        };
        let file_paths = native::read_file_paths();
        if !file_paths.is_empty() {
            if native::sequence() != Some(sequence) {
                continue;
            }
            return ClipboardPreview::from_files(sequence, &file_paths);
        }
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
        "launcher" | "context" | "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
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
    fn preview_from_files_includes_video_and_skips_directories_and_empty_files() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("demo.mp4");
        let empty = dir.path().join("empty.mov");
        let subdir = dir.path().join("folder");
        std::fs::write(&video, b"0123456789abcdef").unwrap();
        std::fs::write(&empty, b"").unwrap();
        std::fs::create_dir(&subdir).unwrap();

        let preview = ClipboardPreview::from_files(42, &[subdir.clone(), empty.clone(), video.clone()]);
        assert_eq!(preview.kind, "files");
        assert_eq!(preview.sequence, 42);
        let files = preview.files.expect("expected files list");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "demo.mp4");
        assert_eq!(files[0].mime, "video/mp4");
        assert_eq!(files[0].size, 16);

        let only_invalid = ClipboardPreview::from_files(43, &[subdir, empty]);
        assert_eq!(only_invalid.kind, "empty");
        assert!(only_invalid.files.is_none());
    }
}
