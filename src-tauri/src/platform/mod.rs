#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::*;

use std::{
    cmp::Reverse,
    collections::{HashSet, VecDeque},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

pub(crate) fn webview_window<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    manager: &'a M,
    label: impl Into<String>,
    url: tauri::WebviewUrl,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    let builder = tauri::WebviewWindowBuilder::new(manager, label, url);
    #[cfg(target_os = "windows")]
    if let Some(args) = software_webview_arguments() {
        return builder.additional_browser_args(args);
    }
    builder
}

pub const CONTEXT_SHADOW_INSET: f64 = if cfg!(target_os = "macos") { 32.0 } else { 0.0 };
pub const LAUNCHER_SHADOW_INSET: f64 = if cfg!(target_os = "macos") { 60.0 } else { 0.0 };

pub struct AppEntry {
    pub name: String,
    pub alias: String,
    pub location: String,
    pub icon: Option<String>,
    pub target: PathBuf,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileHit {
    pub path: String,
    pub name: String,
    pub parent_label: String,
    pub is_dir: bool,
    pub ext: String,
    pub modified_ms: u64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOpenApp {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub is_default: bool,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOpenAppsResponse {
    pub apps: Vec<FileOpenApp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_manager_icon: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct ScreenRect {
    #[cfg(target_os = "macos")]
    pub display_id: u32,
    pub quartz_x: f64,
    pub quartz_y: f64,
    #[cfg(target_os = "macos")]
    pub cocoa_x: f64,
    #[cfg(target_os = "macos")]
    pub cocoa_y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemColors {
    pub accent: String,
    pub selection: String,
    pub selection_text: String,
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandScreenMetrics {
    pub has_notch: bool,
    pub notch_width: f64,
    pub notch_height: f64,
    pub menu_bar_height: f64,
    pub screen_width: f64,
    pub screen_height: f64,
    pub scale: f64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeNotificationDeliveryStatus {
    #[cfg(windows)]
    Submitted,
    #[cfg(target_os = "macos")]
    Delivered,
    DeliveredToPet,
    DeliveredToIsland,
    DeliveredToBoth,
    #[cfg(target_os = "macos")]
    BannersDisabled,
    #[cfg(target_os = "macos")]
    DeliveredQuietly,
    Denied,
    #[cfg(target_os = "macos")]
    Unsupported,
    Failed,
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationDeliveryReport {
    pub status: NativeNotificationDeliveryStatus,
    pub alert_style: &'static str,
    pub display_mirrored: bool,
    pub detail: Option<String>,
}

pub(crate) fn entries_under(root: &std::path::Path, extension: &str, depth: u8) -> Vec<PathBuf> {
    let Ok(entries) = root.read_dir() else {
        return Vec::new();
    };

    let mut found = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        {
            found.push(path);
        } else if depth > 0 && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            found.extend(entries_under(&path, extension, depth - 1));
        }
    }
    found
}

const NOISY_DIR_SEGMENTS: &[&str] = &[
    ".git",
    "node_modules",
    "Library",
    ".Trash",
    ".worktrees",
    "target",
    "__pycache__",
    "DerivedData",
    "AppData",
];

fn is_bundle_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    lower.ends_with(".app")
        || lower.ends_with(".framework")
        || lower.ends_with(".bundle")
        || lower.ends_with(".kext")
        || lower.ends_with(".xpc")
}

pub(crate) fn is_noisy_local_path(path: &Path, home: Option<&Path>) -> bool {
    let check_path = home
        .and_then(|h| path.strip_prefix(h).ok())
        .unwrap_or(path);
    let segments: Vec<String> = check_path
        .components()
        .filter_map(|comp| match comp {
            Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if segments.is_empty() {
        return true;
    }
    let last_idx = segments.len() - 1;
    for (idx, seg) in segments.iter().enumerate() {
        if seg.starts_with('.') {
            return true;
        }
        if NOISY_DIR_SEGMENTS
            .iter()
            .any(|noisy| seg.eq_ignore_ascii_case(noisy))
        {
            return true;
        }
        // Skip files inside macOS .app/.framework bundles as well as .app bundles themselves
        // (installed apps are already indexed via app_catalog).
        if idx < last_idx && is_bundle_segment(seg) {
            return true;
        }
        if idx == last_idx && seg.to_ascii_lowercase().ends_with(".app") {
            return true;
        }
    }
    false
}

pub(crate) fn format_parent_label(path: &Path, home: Option<&Path>) -> String {
    let Some(parent) = path.parent() else {
        return String::new();
    };
    if let Some(h) = home {
        if parent == h {
            return "~".to_owned();
        }
        if let Ok(rel) = parent.strip_prefix(h) {
            let text = rel.to_string_lossy().replace('\\', "/");
            if text.is_empty() {
                return "~".to_owned();
            }
            return format!("~/{text}");
        }
    }
    parent.to_string_lossy().into_owned()
}

pub(crate) fn scan_shallow_dirs(
    roots: &[PathBuf],
    query_lower: &str,
    max_depth: usize,
    max_entries: usize,
    out: &mut Vec<PathBuf>,
) {
    if query_lower.is_empty() {
        return;
    }
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    for root in roots {
        if root.is_dir() {
            queue.push_back((root.clone(), 0));
        }
    }
    let mut visited = 0usize;
    while let Some((dir, depth)) = queue.pop_front() {
        if visited >= max_entries {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > max_entries {
                break;
            }
            let file_name_os = entry.file_name();
            let file_name = file_name_os.to_string_lossy();
            if file_name.starts_with('.') {
                continue;
            }
            if NOISY_DIR_SEGMENTS
                .iter()
                .any(|noisy| file_name.eq_ignore_ascii_case(noisy))
            {
                continue;
            }
            if is_bundle_segment(&file_name) {
                continue;
            }
            let path = entry.path();
            if file_name.to_lowercase().contains(query_lower) {
                out.push(path.clone());
            }
            if depth + 1 < max_depth && entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                queue.push_back((path, depth + 1));
            }
        }
    }
}

pub(crate) fn rank_and_dedupe_file_hits(
    paths: Vec<PathBuf>,
    home: Option<&Path>,
    query: &str,
    limit: usize,
) -> Vec<LocalFileHit> {
    let q_lower = query.trim().to_lowercase();
    if q_lower.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut scored: Vec<((u8, usize, usize, Reverse<u64>, String), LocalFileHit)> = Vec::new();

    for path in paths {
        if is_noisy_local_path(&path, home) {
            continue;
        }
        let dedupe_key = path.to_string_lossy().into_owned();
        if !seen.insert(dedupe_key.clone()) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let Some(name_os) = path.file_name() else {
            continue;
        };
        let name = name_os.to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let is_dir = meta.is_dir();
        let ext = if is_dir {
            String::new()
        } else {
            path.extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let parent_label = format_parent_label(&path, home);

        let name_lower = name.to_lowercase();
        let stem_lower = path
            .file_stem()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let tier = if name_lower == q_lower || (!stem_lower.is_empty() && stem_lower == q_lower) {
            0u8
        } else if name_lower.starts_with(&q_lower) {
            1u8
        } else if name_lower.contains(&q_lower) {
            2u8
        } else {
            3u8
        };
        let rel_depth = home
            .and_then(|h| path.strip_prefix(h).ok())
            .unwrap_or(&path)
            .components()
            .count();
        let path_len = dedupe_key.chars().count();

        let hit = LocalFileHit {
            path: dedupe_key,
            name,
            parent_label,
            is_dir,
            ext,
            modified_ms,
        };
        scored.push(((tier, rel_depth, path_len, Reverse(modified_ms), name_lower), hit));
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0));
    scored.into_iter().take(limit).map(|(_, hit)| hit).collect()
}

/// Convert a 32-bit top-down BGRA pixel buffer (Win32 GDI DIB format) into RGBA in place.
#[allow(dead_code)]
pub(crate) fn bgra_to_rgba_in_place(pixels: &mut [u8]) {
    for px in pixels.chunks_exact_mut(4) {
        px.swap(0, 2);
        px[3] = 255;
    }
}

/// Encode an RGBA8 buffer to a standard PNG byte vector.
#[allow(dead_code)]
pub(crate) fn encode_rgba_to_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| crate::i18n::tr("图像尺寸溢出。", "Image dimensions overflowed.").to_owned())?;
    if width == 0 || height == 0 || rgba.len() < expected {
        return Err(
            crate::i18n::tr("RGBA 图像缓冲区尺寸不足。", "RGBA image buffer is too small.").into(),
        );
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to initialize PNG header: {e}")
            } else {
                format!("初始化 PNG 编码头失败：{e}")
            }
        })?;
        writer.write_image_data(&rgba[..expected]).map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to write PNG image data: {e}")
            } else {
                format!("写入 PNG 像素数据失败：{e}")
            }
        })?;
    }
    Ok(out)
}

/// Crop an RGBA8 image safely within bounds and encode the cropped region to PNG.
#[allow(dead_code)]
pub(crate) fn crop_rgba_to_png(
    src_rgba: &[u8],
    src_width: u32,
    src_height: u32,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(Vec<u8>, u32, u32, Vec<u8>), String> {
    if src_width == 0 || src_height == 0 {
        return Err(
            crate::i18n::tr("原始截屏尺寸为空。", "Source screenshot dimensions are empty.").into(),
        );
    }
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0
    {
        return Err(crate::i18n::tr(
            "截屏选区过小或超出屏幕范围。",
            "Screenshot selection is too small or outside screen bounds.",
        )
        .into());
    }
    let left = x.max(0.0).min(src_width as f64).floor() as u32;
    let top = y.max(0.0).min(src_height as f64).floor() as u32;
    let right = (x + w).max(0.0).min(src_width as f64).ceil() as u32;
    let bottom = (y + h).max(0.0).min(src_height as f64).ceil() as u32;
    let cw = right.saturating_sub(left);
    let ch = bottom.saturating_sub(top);
    if cw == 0 || ch == 0 {
        return Err(crate::i18n::tr(
            "截屏选区过小或超出屏幕范围。",
            "Screenshot selection is too small or outside screen bounds.",
        )
        .into());
    }
    let src_stride = (src_width as usize) * 4;
    let dst_stride = (cw as usize) * 4;
    if src_rgba.len() < src_stride * (src_height as usize) {
        return Err(
            crate::i18n::tr("原始截屏缓冲区长度不足。", "Source screenshot buffer is too small.")
                .into(),
        );
    }
    let mut cropped = vec![0u8; dst_stride * (ch as usize)];
    for row in 0..(ch as usize) {
        let sy = (top as usize) + row;
        let sx = (left as usize) * 4;
        let src_slice = &src_rgba[sy * src_stride + sx..sy * src_stride + sx + dst_stride];
        cropped[row * dst_stride..(row + 1) * dst_stride].copy_from_slice(src_slice);
    }
    let png_bytes = encode_rgba_to_png(&cropped, cw, ch)?;
    Ok((cropped, cw, ch, png_bytes))
}

/// Encode UTF-8 text into a NUL-terminated fixed-size UTF-16 buffer (for Win32 structs like NOTIFYICONDATAW).
#[allow(dead_code)]
pub(crate) fn encode_utf16_fixed<const N: usize>(text: &str, dest: &mut [u16; N]) {
    dest.fill(0);
    if N == 0 {
        return;
    }
    let limit = N - 1;
    let mut pos = 0usize;
    for ch in text.chars() {
        let mut units = [0u16; 2];
        let encoded = ch.encode_utf16(&mut units);
        if pos + encoded.len() > limit {
            break;
        }
        dest[pos..pos + encoded.len()].copy_from_slice(encoded);
        pos += encoded.len();
    }
    dest[pos] = 0;
}

/// Sanitize a browser profile identifier for safe filesystem directory naming on Windows & macOS.
#[allow(dead_code)]
pub(crate) fn sanitize_browser_profile_id(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    clean.trim_matches('_').to_owned()
}

/// Deterministic Tauri window label for an embedded Windows WebView2 browser tab.
#[allow(dead_code)]
pub(crate) fn browser_tab_window_label(tab_id: &str) -> String {
    let clean: String = tab_id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    format!("kl-btab-{}", if clean.is_empty() { "default" } else { &clean })
}

#[cfg(test)]
mod local_search_tests {
    use super::*;

    #[test]
    fn bgra_conversion_and_rgba_png_crop_work_cleanly() {
        // 4x4 BGRA buffer where pixel (2, 1) is Blue=10, Green=20, Red=30 -> RGBA (30, 20, 10, 255)
        let mut bgra = vec![0u8; 4 * 4 * 4];
        let idx = (1 * 4 + 2) * 4;
        bgra[idx] = 10;
        bgra[idx + 1] = 20;
        bgra[idx + 2] = 30;
        bgra[idx + 3] = 0;

        bgra_to_rgba_in_place(&mut bgra);
        assert_eq!(&bgra[idx..idx + 4], &[30, 20, 10, 255]);

        let (cropped, cw, ch, png_bytes) =
            crop_rgba_to_png(&bgra, 4, 4, 2.0, 1.0, 2.0, 2.0).expect("valid crop");
        assert_eq!((cw, ch), (2, 2));
        assert_eq!(&cropped[0..4], &[30, 20, 10, 255]);
        // Standard 8-byte PNG signature
        assert_eq!(&png_bytes[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

        // Out-of-bounds crop clamps cleanly; zero-size crop errors
        assert!(crop_rgba_to_png(&bgra, 4, 4, 10.0, 10.0, 0.0, 0.0).is_err());
    }

    #[test]
    fn utf16_fixed_truncates_without_splitting_surrogate_pairs() {
        let mut buf = [0u16; 5];
        // "A🚀B": 'A' (1 unit), '🚀' (2 units), 'B' (1 unit) -> fits 4 units + NUL
        encode_utf16_fixed("A🚀B", &mut buf);
        assert_eq!(buf[4], 0);
        let decoded = String::from_utf16(&buf[..4]).unwrap();
        assert_eq!(decoded, "A🚀B");

        // Tighter buffer of 3 units (2 payload + NUL) must NOT split '🚀'
        let mut tight = [0u16; 3];
        encode_utf16_fixed("A🚀B", &mut tight);
        assert_eq!(tight[0], b'A' as u16);
        assert_eq!(tight[1], 0);
    }

    #[test]
    fn browser_profile_and_tab_labels_are_sanitized() {
        assert_eq!(sanitize_browser_profile_id("Work Account / #1"), "work_account____1");
        assert_eq!(sanitize_browser_profile_id("  ../evil  "), "evil");
        assert_eq!(browser_tab_window_label("tab_abc-123"), "kl-btab-tab_abc-123");
    }

    #[test]
    fn filters_noisy_paths_and_hidden_segments() {
        let home = PathBuf::from("/Users/alice");
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/repo/.git/HEAD"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/app/node_modules/react/index.js"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/Library/Caches/foo.txt"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/.Trash/old.pdf"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/proj/.worktrees/a/file.rs"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/proj/target/debug/bin"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/Documents/.secret"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/Applications/Foo.app"),
            Some(&home)
        ));
        assert!(!is_noisy_local_path(
            Path::new("/Users/alice/Documents/Q4-report.pdf"),
            Some(&home)
        ));
        assert!(!is_noisy_local_path(
            Path::new("/Users/alice/Desktop/target-plan.md"),
            Some(&home)
        ));
    }

    #[test]
    fn scans_shallow_dirs_and_ranks_exact_before_prefix_before_substring() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let docs = home.join("Documents");
        let sub = docs.join("Sub");
        let deep = sub.join("Deep");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(docs.join("report.pdf"), b"exact").unwrap();
        std::fs::write(docs.join("report-2026.pdf"), b"prefix").unwrap();
        std::fs::write(sub.join("my-report.md"), b"sub").unwrap();
        std::fs::write(deep.join("report-too-deep.txt"), b"deep").unwrap();

        let mut found = Vec::new();
        scan_shallow_dirs(&[docs.clone()], "report", 2, 500, &mut found);
        let ranked = rank_and_dedupe_file_hits(found, Some(home), "report", 6);
        let names: Vec<&str> = ranked.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["report.pdf", "report-2026.pdf", "my-report.md"]);
        assert_eq!(ranked[0].parent_label, "~/Documents");
        assert_eq!(ranked[0].ext, "pdf");
        assert!(!ranked[0].is_dir);
    }
}
