#[cfg(target_os = "windows")]
use std::os::windows::fs::MetadataExt;
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::Path,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{de::DeserializeOwned, Serialize};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::launcher::pinned::is_pinned_label;

pub(crate) fn friendly(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(target_os = "windows")]
    if metadata.file_attributes() & 0x400 != 0 {
        return true;
    }
    metadata.file_type().is_symlink()
}

pub(crate) fn read_json<T: DeserializeOwned>(path: &Path, limit: u64) -> Result<T, String> {
    let metadata = fs::symlink_metadata(path).map_err(friendly)?;
    if is_link(&metadata) || !metadata.is_file() || metadata.len() > limit {
        return Err(crate::i18n::tr(
            "文件类型或大小超出支持范围。",
            "File type or size is outside the supported range.",
        )
        .into());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
        .map_err(friendly)?;
    if bytes.len() as u64 > limit {
        return Err(crate::i18n::tr(
            "文件大小超出支持范围。",
            "File size exceeds the supported limit.",
        )
        .into());
    }
    serde_json::from_slice(&bytes).map_err(friendly)
}

pub(crate) fn save_json(path: &Path, value: &impl Serialize, limit: u64) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(friendly)?;
    if bytes.len() as u64 > limit {
        return Err(crate::i18n::tr(
            "存储内容超出上限。",
            "Storage payload exceeds the maximum limit.",
        )
        .into());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(friendly)?;
    }
    let parent = path
        .parent()
        .ok_or_else(|| crate::i18n::tr("无效的存储路径。", "Invalid storage path."))?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(friendly)?;
    temporary.write_all(&bytes).map_err(friendly)?;
    temporary.as_file().sync_all().map_err(friendly)?;
    temporary.persist(path).map_err(friendly)?;
    Ok(())
}

fn ensure_host_window(window: &WebviewWindow) -> Result<(), String> {
    if matches!(
        window.label(),
        "launcher"
            | "context"
            | crate::launcher::SCREENSHOT_WINDOW_LABEL
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
    ) || is_pinned_label(window.label())
    {
        Ok(())
    } else {
        Err(crate::i18n::tr(
            "当前窗口无权访问此接口。",
            "This window does not have permission to access this API.",
        )
        .into())
    }
}

#[tauri::command]
pub async fn copy_image_base64(window: WebviewWindow, base64: String) -> Result<(), String> {
    ensure_host_window(&window)?;
    let clean = base64
        .trim()
        .split_once(",")
        .map(|(_, data)| data)
        .unwrap_or(base64.trim());
    let png = STANDARD
        .decode(clean)
        .map_err(|_| crate::i18n::tr("图片数据无效。", "Invalid image data.").to_owned())?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = image::load_from_memory(&png)
            .map_err(|_| crate::i18n::tr("无法解析图片。", "Unable to decode image.").to_owned())?
            .into_rgba8();
        let (width, height) = decoded.dimensions();
        let tauri_img = tauri::image::Image::new_owned(decoded.as_raw().to_vec(), width, height);
        app.clipboard().write_image(&tauri_img).map_err(friendly)?;
        Ok(())
    })
    .await
    .map_err(friendly)?
}
