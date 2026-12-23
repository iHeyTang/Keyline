use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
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
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub(crate) browser: Option<crate::browser::dispatch::Target>,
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
    #[serde(skip)]
    pub(crate) selected_folders: Vec<ContextFolder>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FrontmostContext {
    pub(crate) app_name: String,
    pub(crate) app_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) window_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) page_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) document_path: Option<String>,
}

pub(crate) fn capture_frontmost_context(
    focus: Option<crate::platform::FocusAnchor>,
) -> Option<FrontmostContext> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        native::capture_frontmost(focus)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = focus;
        None
    }
}

/// Returned only to the requesting draft after the user opens desktop references.
/// Paths identify candidates; opening a file still requires an explicit selection.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopReferences {
    pub(crate) source: FrontmostContext,
    pub(crate) selected_text: Option<String>,
    pub(crate) selected_paths: Vec<PathBuf>,
    pub(crate) needs_accessibility: bool,
}

pub(crate) fn capture_desktop_references(
    focus: Option<crate::platform::FocusAnchor>,
) -> Option<DesktopReferences> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        native::desktop_references(focus)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = focus;
        None
    }
}

pub(crate) const MAX_MATERIAL_FILES: usize = 32;
pub(super) const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug)]
struct StagedTempGuard(PathBuf);

impl Drop for StagedTempGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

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
    pub(crate) mime: String,
    pub(crate) size: u64,
    #[serde(skip)]
    file: Arc<Mutex<File>>,
    #[serde(skip)]
    _cleanup: Option<Arc<StagedTempGuard>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextFolder {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) entry_count: usize,
}

const SKIP_OVERVIEW_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
];

impl ContextFolder {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(crate) fn open(path: &std::path::Path) -> Option<Self> {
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
        // Skip macOS package bundles that appear as apps/installers rather than folders.
        let lower_name = name.to_ascii_lowercase();
        if [".app", ".bundle", ".framework", ".pkg", ".kext"]
            .iter()
            .any(|suffix| lower_name.ends_with(suffix))
        {
            return None;
        }
        let metadata = std::fs::symlink_metadata(path).ok()?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return None;
        }
        let mut entry_count = 0usize;
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten().take(500) {
                let fname = entry.file_name();
                let s = fname.to_string_lossy();
                if s == ".DS_Store" || s.starts_with('.') {
                    continue;
                }
                entry_count += 1;
            }
        }
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let path_str = resolved.to_string_lossy().into_owned();
        if path_str.is_empty() {
            return None;
        }
        Some(Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            path: path_str,
            entry_count,
        })
    }

    pub(crate) fn build_overview(&self) -> (String, Option<String>) {
        const MAX_LINES: usize = 64;
        const MAX_LEVEL1: usize = 40;
        const MAX_LEVEL2: usize = 12;
        const MAX_DOC_BYTES: u64 = 24 * 1024;
        const MAX_DOC_CHARS: usize = 1_500;

        let root = std::path::Path::new(&self.path);
        let mut lines: Vec<String> = Vec::new();
        let mut ext_counts: std::collections::BTreeMap<String, usize> =
            std::collections::BTreeMap::new();
        let mut dir_count = 0usize;
        let mut file_count = 0usize;

        let mut top_entries: Vec<(bool, String, std::path::PathBuf)> = Vec::new();
        if let Ok(read_dir) = std::fs::read_dir(root) {
            for entry in read_dir.flatten().take(240) {
                let fname = entry.file_name().to_string_lossy().into_owned();
                if fname == ".DS_Store" || fname.starts_with('.') {
                    continue;
                }
                let p = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&p) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                let is_dir = meta.is_dir();
                if is_dir {
                    dir_count += 1;
                } else if meta.is_file() {
                    file_count += 1;
                    if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                        let key = format!(".{}", ext.to_ascii_lowercase());
                        *ext_counts.entry(key).or_insert(0) += 1;
                    }
                } else {
                    continue;
                }
                top_entries.push((is_dir, fname, p));
            }
        }
        top_entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));

        for (is_dir, fname, p) in top_entries.into_iter().take(MAX_LEVEL1) {
            if lines.len() >= MAX_LINES {
                break;
            }
            if is_dir {
                lines.push(format!("{fname}/"));
                if SKIP_OVERVIEW_DIRS.contains(&fname.as_str()) {
                    continue;
                }
                if let Ok(sub_read) = std::fs::read_dir(&p) {
                    let mut sub_items: Vec<(bool, String)> = Vec::new();
                    for sub in sub_read.flatten().take(60) {
                        let sname = sub.file_name().to_string_lossy().into_owned();
                        if sname == ".DS_Store" || sname.starts_with('.') {
                            continue;
                        }
                        let sp = sub.path();
                        let Ok(smeta) = std::fs::symlink_metadata(&sp) else {
                            continue;
                        };
                        if smeta.file_type().is_symlink() {
                            continue;
                        }
                        if smeta.is_file() {
                            if let Some(ext) = sp.extension().and_then(|e| e.to_str()) {
                                let key = format!(".{}", ext.to_ascii_lowercase());
                                *ext_counts.entry(key).or_insert(0) += 1;
                            }
                        }
                        sub_items.push((smeta.is_dir(), sname));
                    }
                    sub_items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
                    for (sub_dir, sname) in sub_items.into_iter().take(MAX_LEVEL2) {
                        if lines.len() >= MAX_LINES {
                            break;
                        }
                        lines.push(if sub_dir {
                            format!("  {sname}/")
                        } else {
                            format!("  {sname}")
                        });
                    }
                }
            } else {
                lines.push(fname);
            }
        }

        let mut ext_pairs: Vec<(String, usize)> = ext_counts.into_iter().collect();
        ext_pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let ext_summary = if ext_pairs.is_empty() {
            String::new()
        } else {
            let parts: Vec<String> = ext_pairs
                .into_iter()
                .take(8)
                .map(|(ext, n)| format!("{ext} ×{n}"))
                .collect();
            if crate::i18n::is_en() {
                format!("Common file types: {}\n", parts.join(", "))
            } else {
                format!("常见文件类型：{}\n", parts.join("、"))
            }
        };

        let header = if crate::i18n::is_en() {
            let dirs_word = if dir_count == 1 {
                "subfolder"
            } else {
                "subfolders"
            };
            let files_word = if file_count == 1 { "file" } else { "files" };
            format!("Top level: {dir_count} {dirs_word}, {file_count} {files_word}\n{ext_summary}")
        } else {
            format!("顶层共 {dir_count} 个子文件夹、{file_count} 个文件\n{ext_summary}")
        };
        let tree_excerpt = if lines.is_empty() {
            if crate::i18n::is_en() {
                format!("{header}(Empty directory or no visible items)")
            } else {
                format!("{header}（空目录或无可见项）")
            }
        } else if crate::i18n::is_en() {
            format!(
                "{header}Directory structure (top 2 levels excerpt):\n{}",
                lines.join("\n")
            )
        } else {
            format!("{header}目录结构（前 2 层节选）：\n{}", lines.join("\n"))
        };

        // Read a small head excerpt of README.md / AGENTS.md / package.json if directly present.
        let mut readme_excerpt: Option<String> = None;
        for candidate in ["AGENTS.md", "README.md", "readme.md", "package.json"] {
            let doc_path = root.join(candidate);
            let Ok(meta) = std::fs::symlink_metadata(&doc_path) else {
                continue;
            };
            if !meta.is_file() || meta.file_type().is_symlink() || meta.len() == 0 {
                continue;
            }
            if let Ok(file) = File::open(&doc_path) {
                let mut buf = Vec::new();
                if file.take(MAX_DOC_BYTES).read_to_end(&mut buf).is_ok()
                    && !buf.iter().take(2048).any(|&b| b == 0)
                {
                    if let Ok(text) = std::str::from_utf8(&buf) {
                        let snippet: String = text.trim().chars().take(MAX_DOC_CHARS).collect();
                        if !snippet.is_empty() {
                            readme_excerpt = Some(if crate::i18n::is_en() {
                                format!("[{candidate} excerpt]\n{snippet}")
                            } else {
                                format!("【{candidate} 节选】\n{snippet}")
                            });
                            break;
                        }
                    }
                }
            }
        }

        (tree_excerpt, readme_excerpt)
    }
}

pub(crate) fn infer_mime_from_path(path: &std::path::Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "tif" | "tiff" => "image/tiff",
        "svg" => "image/svg+xml",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "flv" => "video/x-flv",
        "3gp" => "video/3gpp",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "flac" => "audio/flac",
        "aif" | "aiff" => "audio/aiff",
        "zip" => "application/zip",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "html" | "htm" => "text/html",
        "xml" => "application/xml",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "rs" | "go"
        | "java" | "kt" | "swift" | "c" | "cpp" | "h" | "hpp" | "css" | "scss" | "sql"
        | "sh" | "zsh" | "yaml" | "yml" | "toml" | "diff" | "patch" => "text/plain",
        _ => "application/octet-stream",
    }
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
        let size = metadata.len();
        if !metadata.is_file() || size == 0 {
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
        let mime = infer_mime_from_path(path);
        Some(Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            mime: mime.to_owned(),
            size,
            file: Arc::new(Mutex::new(file)),
            _cleanup: None,
        })
    }

    pub(crate) fn from_staged_file(
        name: String,
        mime: String,
        file: File,
        size: u64,
        cleanup_path: PathBuf,
    ) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            mime,
            size,
            file: Arc::new(Mutex::new(file)),
            _cleanup: Some(Arc::new(StagedTempGuard(cleanup_path))),
        }
    }

    pub(crate) fn read(&self, max: usize) -> Result<Vec<u8>, String> {
        let error = crate::i18n::tr("无法读取选中的文件。", "Could not read the selected file.");
        let mut file = self.file.lock().map_err(|_| error)?;
        let size = file.metadata().map_err(|_| error)?.len();
        if size > max as u64 {
            return Err(crate::i18n::tr("文件超出读取限制。", "File exceeds the read size limit.").into());
        }
        file.seek(SeekFrom::Start(0)).map_err(|_| error)?;
        let mut bytes = Vec::with_capacity(size as usize);
        (&mut *file)
            .take(max as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| error)?;
        if bytes.len() > max {
            return Err(crate::i18n::tr("文件超出读取限制。", "File exceeds the read size limit.").into());
        }
        Ok(bytes)
    }

    pub(crate) fn read_prefix(&self, max: usize) -> Result<Vec<u8>, String> {
        let error = crate::i18n::tr("无法读取选中的文件。", "Could not read the selected file.");
        let mut file = self.file.lock().map_err(|_| error)?;
        let size = file.metadata().map_err(|_| error)?.len();
        let cap = size.min(max as u64) as usize;
        file.seek(SeekFrom::Start(0)).map_err(|_| error)?;
        let mut bytes = Vec::with_capacity(cap);
        (&mut *file)
            .take(max as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| error)?;
        Ok(bytes)
    }

    pub(crate) fn read_range(&self, offset: u64, max_len: usize) -> Result<(Vec<u8>, u64), String> {
        let error = crate::i18n::tr("无法读取选中的文件。", "Could not read the selected file.");
        let mut file = self.file.lock().map_err(|_| error)?;
        let total_len = file.metadata().map_err(|_| error)?.len();
        if offset >= total_len || max_len == 0 {
            return Ok((Vec::new(), total_len));
        }
        let to_read = (total_len - offset).min(max_len as u64) as usize;
        file.seek(SeekFrom::Start(offset)).map_err(|_| error)?;
        let mut bytes = vec![0u8; to_read];
        let mut read_total = 0usize;
        while read_total < to_read {
            match file.read(&mut bytes[read_total..]) {
                Ok(0) => break,
                Ok(n) => read_total += n,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(error.into()),
            }
        }
        bytes.truncate(read_total);
        Ok((bytes, total_len))
    }

    pub(crate) fn copy_to(&self, destination: &Path) -> Result<u64, String> {
        let error = crate::i18n::tr(
            "无法读取或暂存选中的文件。",
            "Could not read or stage the selected file.",
        );
        let mut file = self.file.lock().map_err(|_| error)?;
        file.seek(SeekFrom::Start(0)).map_err(|_| error)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut out = options.open(destination).map_err(|_| error)?;
        match std::io::copy(&mut *file, &mut out) {
            Ok(written) if written > 0 => Ok(written),
            _ => {
                drop(out);
                let _ = std::fs::remove_file(destination);
                Err(error.into())
            }
        }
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
            .unwrap_or_else(|| {
                if crate::i18n::is_en() {
                    format!("context-image.{extension}")
                } else {
                    format!("随境图片.{extension}")
                }
            });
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
        tolerance: f64,
        #[cfg_attr(target_os = "windows", allow(dead_code))]
        down: T,
    },
    Forwarded,
    Triggered,
}

impl<T> Gesture<T> {
    fn press(&mut self, point: Point, down: T, browser: bool) {
        let hold_ms = HOLD_MS.load(Ordering::Relaxed);
        *self = Self::Pending {
            deadline: Instant::now() + Duration::from_millis(u64::from(hold_ms)),
            point,
            // Give canvas panning priority, including slow, short drags.
            tolerance: if browser { 2.0 } else { MOVE_TOLERANCE },
            down,
        };
    }

    fn crossed_tolerance(&self, point: Point) -> bool {
        matches!(self, Self::Pending { point: start, tolerance, .. }
            if (point.x - start.x).hypot(point.y - start.y) > *tolerance)
    }

    fn forward_pending(&mut self) -> Option<T> {
        if !matches!(self, Self::Pending { .. }) {
            return None;
        }
        match std::mem::replace(self, Self::Forwarded) {
            Self::Pending { down, .. } => Some(down),
            _ => unreachable!(),
        }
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
                    let snapshot = crate::browser::dispatch::capture(&app, point.x, point.y)
                        .unwrap_or_else(|| {
                            let demand = demand::for_gesture(&app);
                            demand::capture_plan(&demand, || native::capture(point, &demand), || native::pointer_color(point))
                        });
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
        return Err(crate::i18n::tr(
            "请输入 1 到 60000 之间的整数毫秒数。",
            "Please enter an integer between 1 and 60000 milliseconds.",
        )
        .into());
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
pub(crate) async fn open_context_permissions(input: Option<ContextField>) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    let _ = input;
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let (accessibility, input_monitoring) = native::permissions();
            let pane = if input == Some(ContextField::PointerColor) {
                if native::request_screen_capture_access() {
                    return Ok(());
                }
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
                return Err(crate::i18n::tr(
                    "无法打开系统权限设置。",
                    "Could not open system permission settings.",
                )
                .into());
            }
            Ok(())
        })
        .await
        .map_err(|error| error.to_string())??;
    }
    Ok(())
}

#[cfg(test)]
mod browser_gesture_tests {
    use super::*;

    #[test]
    fn right_click_returns_down_once_and_short_drags_win_over_the_timer() {
        let (tx, rx) = mpsc::sync_channel(1);
        let p = Point { x: 140., y: 280. };
        let mut gesture = Gesture::Idle;
        gesture.press(p, 1, true);
        gesture.trigger(&tx);
        assert!(matches!(std::mem::take(&mut gesture), Gesture::Pending { down: 1, .. }));
        assert!(rx.try_recv().is_err());

        let drag = Point { x: 143., ..p };
        gesture.press(p, 2, false);
        assert!(!gesture.crossed_tolerance(drag));
        gesture.press(p, 3, true);
        assert!(!gesture.crossed_tolerance(Point { x: 141., ..p }));
        assert!(gesture.crossed_tolerance(drag));
        assert_eq!(gesture.forward_pending(), Some(3));
        assert_eq!(gesture.forward_pending(), None);
        gesture.trigger(&tx);
        assert!(matches!(gesture, Gesture::Forwarded));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn only_a_stationary_hold_with_an_available_worker_consumes_the_click() {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut gesture = Gesture::Pending {
            point: Point { x: 25., y: 60. }, deadline: Instant::now(), down: 42, tolerance: 2.,
        };
        let (offline, _) = mpsc::sync_channel(0);
        gesture.trigger(&offline);
        assert!(matches!(gesture, Gesture::Pending { .. }));
        gesture.trigger(&tx);
        assert_eq!(rx.try_recv().unwrap().0.x, 25.);
        gesture.trigger(&tx);
        assert!(rx.try_recv().is_err());
        assert!(matches!(gesture, Gesture::Triggered));
        assert_eq!(gesture.forward_pending(), None);
    }
}
