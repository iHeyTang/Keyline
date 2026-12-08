use std::{
    collections::BTreeSet,
    io::Write,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::{
    http::HeaderMap,
    ipc::{InvokeBody, Request},
    AppHandle, Manager, State, WebviewWindow,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::launcher::pinned::is_pinned_label;

use super::{check_tool_capability, extension_job, friendly, ToolCapability};

const MAX_EXPORT_BYTES: usize = 96 * 1024 * 1024;
const MAX_NAME_HEADER_LENGTH: usize = 1024;
const MAX_NAME_BYTES: usize = 240;
const WRITE_ERROR: &str = "无法写入所选文件。";

#[derive(Default)]
pub(crate) struct FileSaveState(Arc<Mutex<BTreeSet<String>>>);

fn is_transient_panel(label: &str) -> bool {
    matches!(label, "launcher" | "context")
}

pub(crate) fn window_slot(label: &str) -> Option<String> {
    (super::custom_views::allowed_window(label)
        || is_pinned_label(label)
        || label == crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
        .then(|| label.to_owned())
}

impl FileSaveState {
    pub(crate) fn begin(&self, label: impl AsRef<str>) -> Result<SaveDialog, String> {
        let label = label.as_ref();
        let mut active = self.0.lock().map_err(friendly)?;
        // The two transient panels use app-modal dialogs on macOS. A normal
        // pinned or workspace window owns its sheet independently of the transient panels.
        let panel = is_transient_panel(label);
        if (panel && (active.contains("launcher") || active.contains("context")))
            || !active.insert(label.to_owned())
        {
            return Err("请先关闭已打开的系统对话框。".into());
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
        .map(|file| file.into_path().map_err(|_| "附件必须是本地文件。".into()))
        .collect()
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

pub(crate) fn show_confirmation(
    window: &WebviewWindow,
    title: impl Into<String>,
    message: impl Into<String>,
    button: &str,
) -> Result<mpsc::Receiver<Result<bool, String>>, String> {
    let app = window.app_handle();
    let slot = window_slot(window.label()).ok_or("主窗口不可用。")?;
    let dialog = app.state::<FileSaveState>().begin(slot)?;
    let (sender, answer) = mpsc::sync_channel(1);
    let done = move |response| {
        // Keep the slot reserved until the native dialog closes, even if its caller stops waiting.
        drop(dialog);
        let _ = sender.send(response);
    };
    #[cfg(target_os = "macos")]
    if is_transient_panel(window.label()) {
        crate::platform::panel_confirm(window, title.into(), message.into(), button.into(), done)?;
        return Ok(answer);
    }
    app.dialog()
        .message(message.into())
        .title(title.into())
        .parent(window)
        .buttons(MessageDialogButtons::OkCancelCustom(button.into(), "取消".into()))
        .show(move |allowed| done(Ok(allowed)));
    Ok(answer)
}

pub(crate) fn confirm(
    window: &WebviewWindow,
    title: &str,
    message: impl Into<String>,
    button: &str,
) -> Result<bool, String> {
    show_confirmation(window, title, message, button)?
        .recv()
        .map_err(friendly)?
}

fn suggested_name(headers: &HeaderMap) -> Result<String, String> {
    let name = headers
        .get("keyline-suggested-name")
        .filter(|value| value.len() <= MAX_NAME_HEADER_LENGTH)
        .ok_or("建议文件名无效。")?;
    let bytes = STANDARD.decode(name).map_err(|_| "建议文件名编码无效。")?;
    let decoded = std::str::from_utf8(&bytes).map_err(|_| "建议文件名编码无效。")?;
    Ok(sanitize_name(decoded))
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
        return "导出文件".into();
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
    let parent = path.parent().ok_or(WRITE_ERROR)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|_| WRITE_ERROR)?;
    temporary.write_all(bytes).map_err(|_| WRITE_ERROR)?;
    temporary.as_file().sync_all().map_err(|_| WRITE_ERROR)?;
    temporary.persist(path).map_err(|_| WRITE_ERROR)?;
    Ok(())
}

#[tauri::command]
pub async fn extension_view_save_file(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    request: Request<'_>,
) -> Result<bool, String> {
    let slot = window_slot(window.label()).ok_or("当前窗口无法保存文件。")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("导出请求需要二进制文件内容。".into());
    };
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err("导出文件大小不能超过 96 MiB。".into());
    }
    let extension_id = request
        .headers()
        .get("keyline-extension-id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| super::packages::valid_id(id))
        .ok_or("导出请求缺少有效的扩展 ID。")?
        .to_owned();
    if !super::allows_extension(&window, &extension_id) {
        return Err("当前窗口无法保存文件。".into());
    }
    let name = suggested_name(request.headers())?;
    let app = window.app_handle().clone();
    let checked_id = extension_id.clone();
    extension_job(app.clone(), move |app| {
        check_tool_capability(app, &checked_id, ToolCapability::FilesSave)
    })
    .await?;
    let _dialog = state.begin(slot)?;
    let selected = tauri::async_runtime::spawn_blocking(move || save_file(&window, "保存文件", name))
        .await
        .map_err(friendly)??;
    let Some(path) = selected else {
        return Ok(false);
    };
    let bytes = bytes.clone();
    extension_job(app, move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::FilesSave)?;
        write_export(&path, &bytes)?;
        Ok(true)
    })
    .await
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

        let mut headers = HeaderMap::new();
        headers.insert(
            "keyline-suggested-name",
            STANDARD.encode("原图.png").parse().unwrap(),
        );
        assert_eq!(suggested_name(&headers).unwrap(), "原图.png");
        headers.insert(
            "keyline-suggested-name",
            "not-a-base64-name".parse().unwrap(),
        );
        assert!(suggested_name(&headers).is_err());
    }

    #[test]
    fn saves_bytes_verbatim_and_releases_the_dialog_slot() {
        let state = FileSaveState::default();
        let active = state.begin(window_slot("launcher").unwrap()).unwrap();
        assert!(state.begin(window_slot("context").unwrap()).is_err());
        let pinned = "pinned-extension-6359e39a-06bc-4ebc-9c58-7abaade7d901";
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
        assert!(!is_transient_panel("extensions"));
        assert!(!is_transient_panel("pinned-extension-6359e39a-06bc-4ebc-9c58-7abaade7d901"));
    }
}
