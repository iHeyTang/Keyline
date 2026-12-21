use std::{
    collections::BTreeSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::launcher::pinned::is_pinned_label;

const MAX_EXPORT_BYTES: usize = 96 * 1024 * 1024;
const MAX_PICK_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_NAME_BYTES: usize = 240;
fn write_error() -> &'static str {
    crate::i18n::tr("无法写入所选文件。", "Could not write to the selected file.")
}

fn friendly(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[derive(Default)]
pub(crate) struct FileSaveState(Arc<Mutex<BTreeSet<String>>>);

fn is_transient_panel(label: &str) -> bool {
    matches!(label, "launcher" | "context")
}

pub(crate) fn window_slot(label: &str) -> Option<String> {
    (matches!(
        label,
        "launcher"
            | "context"
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::SCREENSHOT_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
            | "settings"
    ) || is_pinned_label(label))
    .then(|| label.to_owned())
}

impl FileSaveState {
    pub(crate) fn begin(&self, label: impl AsRef<str>) -> Result<SaveDialog, String> {
        let label = label.as_ref();
        let mut active = self.0.lock().map_err(friendly)?;
        let panel = is_transient_panel(label);
        if (panel && (active.contains("launcher") || active.contains("context")))
            || !active.insert(label.to_owned())
        {
            return Err(crate::i18n::tr(
                "请先关闭已打开的系统对话框。",
                "Please close the open system dialog first.",
            )
            .into());
        }
        Ok(SaveDialog(self.0.clone(), label.to_owned()))
    }
}

pub(crate) struct SaveDialog(Arc<Mutex<BTreeSet<String>>>, String);

impl Drop for SaveDialog {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.lock() {
            active.remove(&self.1);
        }
    }
}

pub(crate) fn has_open_dialog(app: &AppHandle, label: &str) -> bool {
    app.state::<FileSaveState>()
        .0
        .lock()
        .is_ok_and(|active| active.contains(label))
}

pub(crate) fn pick_files(window: &WebviewWindow, title: &'static str) -> Result<Vec<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    if is_transient_panel(window.label()) {
        return crate::platform::run_panel_modal(window, move || {
            rfd::FileDialog::new()
                .set_title(title)
                .set_can_create_directories(true)
                .pick_files()
                .unwrap_or_default()
        });
    }
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|file| {
            file.into_path()
                .map_err(|_| crate::i18n::tr("附件必须是本地文件。", "Attachments must be local files.").into())
        })
        .collect()
}

pub(crate) fn pick_report(window: &WebviewWindow) -> Result<Option<PathBuf>, String> {
    let title = crate::i18n::tr(
        "授权持续读取选中的报表",
        "Allow ongoing read access to this report",
    );
    let extensions = &["xlsx", "csv", "tsv", "txt"];
    #[cfg(target_os = "macos")]
    if is_transient_panel(window.label()) {
        return crate::platform::run_panel_modal(window, move || {
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter("XLSX / CSV / TSV / TXT", extensions)
                .pick_file()
        });
    }
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .add_filter("XLSX / CSV / TSV / TXT", extensions)
        .blocking_pick_file()
        .map(|file| file.into_path().map_err(friendly))
        .transpose()
}

pub(crate) fn pick_folder(
    window: &WebviewWindow,
    title: &str,
) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    if is_transient_panel(window.label()) {
        let title = title.to_owned();
        return crate::platform::run_panel_modal(window, move || {
            rfd::FileDialog::new().set_title(title).pick_folder()
        });
    }
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .blocking_pick_folder()
        .map(|file| file.into_path().map_err(friendly))
        .transpose()
}

pub(crate) fn save_file(
    window: &WebviewWindow,
    title: &'static str,
    name: String,
) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    if is_transient_panel(window.label()) {
        return crate::platform::run_panel_modal(window, move || {
            rfd::FileDialog::new()
                .set_title(title)
                .set_file_name(name)
                .set_can_create_directories(true)
                .save_file()
        });
    }
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .set_file_name(name)
        .blocking_save_file()
        .map(|file| file.into_path().map_err(friendly))
        .transpose()
}

pub(crate) fn sanitize_name(input: &str) -> String {
    let sanitized: String = input
        .chars()
        .map(|ch| match ch {
            '/'
            | '\\'
            | ':'
            | '<'
            | '>'
            | '"'
            | '|'
            | '?'
            | '*'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .collect();
    let name = sanitized.trim_matches(['.', ' ']);
    if name.is_empty() {
        return crate::i18n::tr("导出文件", "export").into();
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end();
    let stem = stem.to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(suffix.as_bytes(), [b'0'..=b'9']) || matches!(suffix, "¹" | "²" | "³")
        });
    let prefix = if reserved { "_" } else { "" };
    let budget = MAX_NAME_BYTES - prefix.len();
    if name.len() <= budget {
        return format!("{prefix}{name}");
    }
    let (stem, suffix) = name
        .rsplit_once('.')
        .filter(|(_, extension)| extension.len() <= 32)
        .map_or((name, ""), |(stem, _)| (stem, &name[stem.len()..]));
    let mut end = budget - suffix.len();
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{prefix}{}{suffix}",
        stem[..end].trim_end_matches(['.', ' '])
    )
}

pub(crate) fn write_export(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let err = write_error();
    let parent = path.parent().ok_or(err)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|_| err)?;
    temporary.write_all(bytes).map_err(|_| err)?;
    temporary.as_file().sync_all().map_err(|_| err)?;
    temporary.persist(path).map_err(|_| err)?;
    Ok(())
}

pub(crate) fn copy_export(source: &Path, destination: &Path) -> Result<(), String> {
    let err = write_error();
    let parent = destination.parent().ok_or(err)?;
    let mut src_file = fs::File::open(source)
        .map_err(|_| crate::i18n::tr("无法读取源文件。", "Could not read the source file.").to_owned())?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|_| err)?;
    std::io::copy(&mut src_file, &mut temporary).map_err(|_| err)?;
    temporary.as_file().sync_all().map_err(|_| err)?;
    temporary.persist(destination).map_err(|_| err)?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedImagePayload {
    pub name: String,
    pub mime: String,
    pub base64: String,
    pub size: usize,
}

fn infer_image_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("tif" | "tiff") => "image/tiff",
        Some("svg") => "image/svg+xml",
        _ => "image/png",
    }
}

#[tauri::command]
pub async fn tool_save_file(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    suggested_name: String,
    text: Option<String>,
    base64: Option<String>,
) -> Result<bool, String> {
    let slot = window_slot(window.label()).ok_or(crate::i18n::tr(
        "当前窗口无法保存文件。",
        "This window cannot save files.",
    ))?;
    let bytes = match (text, base64) {
        (Some(t), None) => t.into_bytes(),
        (None, Some(b64)) => STANDARD.decode(b64.trim()).map_err(|_| {
            crate::i18n::tr(
                "导出文件的二进制内容无效。",
                "Invalid binary content for file export.",
            )
            .to_owned()
        })?,
        _ => {
            return Err(crate::i18n::tr(
                "请提供要导出的文本或二进制内容。",
                "Please provide text or binary content to export.",
            )
            .into())
        }
    };
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err(crate::i18n::tr(
            "导出文件大小不能超过 96 MiB。",
            "Exported file size cannot exceed 96 MiB.",
        )
        .into());
    }
    let name = sanitize_name(&suggested_name);
    let _dialog = state.begin(slot)?;
    let selected = tauri::async_runtime::spawn_blocking(move || {
        save_file(&window, crate::i18n::tr("保存文件", "Save File"), name)
    })
    .await
    .map_err(friendly)??;
    let Some(path) = selected else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || write_export(&path, &bytes))
        .await
        .map_err(friendly)??;
    Ok(true)
}

#[tauri::command]
pub async fn tool_pick_image(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
) -> Result<Option<PickedImagePayload>, String> {
    let slot = window_slot(window.label()).ok_or(crate::i18n::tr(
        "当前窗口无法选择图片。",
        "This window cannot pick images.",
    ))?;
    let _dialog = state.begin(slot)?;
    let selected = tauri::async_runtime::spawn_blocking(move || -> Result<Option<PathBuf>, String> {
        #[cfg(target_os = "macos")]
        if is_transient_panel(window.label()) {
            return crate::platform::run_panel_modal(&window, || {
                rfd::FileDialog::new()
                    .set_title(crate::i18n::tr("选择图片", "Select Image"))
                    .add_filter(
                        crate::i18n::tr("图片文件", "Image Files"),
                        &["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff"],
                    )
                    .pick_file()
            });
        }
        window
            .app_handle()
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(crate::i18n::tr("选择图片", "Select Image"))
            .add_filter(
                crate::i18n::tr("图片文件", "Image Files"),
                &["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff"],
            )
            .blocking_pick_file()
            .map(|file| file.into_path().map_err(friendly))
            .transpose()
    })
    .await
    .map_err(friendly)??;

    let Some(path) = selected else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<PickedImagePayload>, String> {
        let meta = fs::metadata(&path).map_err(|_| {
            crate::i18n::tr("无法读取所选图片。", "Could not read the selected image.").to_owned()
        })?;
        if meta.len() as usize > MAX_PICK_IMAGE_BYTES {
            return Err(crate::i18n::tr(
                "图片大小不能超过 16 MiB。",
                "Image size cannot exceed 16 MiB.",
            )
            .into());
        }
        let bytes = fs::read(&path).map_err(|_| {
            crate::i18n::tr("无法读取所选图片。", "Could not read the selected image.").to_owned()
        })?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(sanitize_name)
            .unwrap_or_else(|| "image.png".into());
        let mime = infer_image_mime(&path).to_owned();
        let size = bytes.len();
        Ok(Some(PickedImagePayload {
            name,
            mime,
            base64: STANDARD.encode(bytes),
            size,
        }))
    })
    .await
    .map_err(friendly)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_accept_unicode_and_remove_path_components_and_windows_reserved_stems() {
        assert_eq!(sanitize_name("../旅行\\图片.webp"), "_旅行_图片.webp");
        assert_eq!(sanitize_name("  LPT¹.png... "), "_LPT¹.png");
        assert_eq!(sanitize_name("CON .tiff"), "_CON .tiff");
        assert_eq!(sanitize_name(" ... "), "导出文件");
        let long = sanitize_name(&format!("{}.jpg", "照片".repeat(100)));
        assert!(long.len() <= MAX_NAME_BYTES && long.ends_with(".jpg"));
    }

    #[test]
    fn saves_bytes_verbatim_and_releases_the_dialog_slot() {
        let state = FileSaveState::default();
        let active = state.begin(window_slot("launcher").unwrap()).unwrap();
        assert!(state.begin(window_slot("context").unwrap()).is_err());
        let pinned = "pinned-tool-6359e39a-06bc-4ebc-9c58-7abaade7d901";
        let pinned_dialog = state.begin(window_slot(pinned).unwrap()).unwrap();
        assert!(state.begin(pinned).is_err());
        drop(active);
        assert!(state.begin(window_slot("context").unwrap()).is_ok());
        drop(pinned_dialog);
        assert!(state.begin(pinned).is_ok());

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("export.bin");
        let bytes: Vec<_> = (0..=255).collect();
        write_export(&path, &bytes).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        write_export(&path, &[]).unwrap();
        assert!(std::fs::read(&path).unwrap().is_empty());
    }

    #[test]
    fn transient_panel_modal_is_limited_to_launcher_and_context() {
        assert!(is_transient_panel("launcher"));
        assert!(is_transient_panel("context"));
        assert!(!is_transient_panel(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL));
        assert!(!is_transient_panel("settings"));
        assert!(!is_transient_panel("pinned-tool-6359e39a-06bc-4ebc-9c58-7abaade7d901"));
    }

    #[test]
    fn macos_info_plist_enables_system_localization_for_native_dialogs() {
        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let info_plist = std::fs::read_to_string(manifest_dir.join("Info.plist"))
            .expect("Info.plist should exist");
        let lines: Vec<_> = info_plist.lines().map(str::trim).collect();
        assert!(
            lines
                .windows(2)
                .any(|pair| pair == ["<key>CFBundleAllowMixedLocalizations</key>", "<true/>"]),
            "Info.plist should allow mixed localizations so macOS system panels follow OS language"
        );
        assert!(lines.windows(2).any(|pair| pair
            == [
                "<key>CFBundleDevelopmentRegion</key>",
                "<string>en</string>",
            ]));
        assert!(lines.contains(&"<key>CFBundleLocalizations</key>"));
        for locale in ["zh-Hans", "zh-Hant", "en"] {
            assert!(
                lines.contains(&format!("<string>{locale}</string>").as_str()),
                "Info.plist CFBundleLocalizations should include {locale}"
            );
        }
    }
}
