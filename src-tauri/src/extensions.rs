use std::{
    collections::{hash_map::DefaultHasher, BTreeMap},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[cfg(target_os = "windows")]
use std::os::windows::fs::MetadataExt;

use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Emitter, Manager, WebviewWindow,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

use crate::{ai, launcher::pinned, raycast, system_clipboard};

pub(crate) mod commands;
pub(crate) mod custom_views;
pub(crate) mod agent_plugins;
pub(crate) mod files;
pub(crate) mod screen;
pub(crate) mod hosts;
pub(crate) mod icons;
pub(crate) mod local_files;
mod packages;
pub(crate) mod records;
pub(crate) mod system_utilities;
pub(crate) mod web_commands;
pub(crate) mod command_services;
pub(crate) use packages::Capability as ToolCapability;
use packages::InstalledPackage;

const ENABLEMENT_LIMIT: u64 = 512 * 1024;
pub(crate) const EXTENSIONS_CHANGED: &str = "keyline-extensions-changed";
pub(crate) const MANAGER_WINDOW_LABEL: &str = "extensions";

pub(crate) fn allows_extension(window: &WebviewWindow, extension_id: &str) -> bool {
    custom_views::allowed_window(window.label()) || pinned::allows_extension(window, extension_id)
}

pub(crate) fn allows_launcher_extension(window: &WebviewWindow, extension_id: &str) -> bool {
    matches!(
        window.label(),
        "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) || pinned::allows_extension(window, extension_id)
}

#[derive(Default)]
pub(crate) struct ExtensionStore(pub(crate) Mutex<()>);

pub(crate) type Storage = BTreeMap<String, Value>;
pub(crate) type Enablement = BTreeMap<String, bool>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) kind: &'static str,
    pub(crate) enabled: bool,
    pub(crate) command_count: usize,
    pub(crate) data_key_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) icon_data_url: Option<String>,
}

#[derive(Serialize)]
pub struct ExtensionData {
    entries: Storage,
    revision: String,
}

#[derive(Serialize)]
pub struct Imported {
    pub(crate) title: String,
    pub(crate) count: usize,
}

pub(crate) fn friendly(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub(crate) fn data_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|root| root.join(name))
        .map_err(friendly)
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
        return Err("文件类型或大小超出支持范围。".into());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
        .map_err(friendly)?;
    if bytes.len() as u64 > limit {
        return Err("文件大小超出支持范围。".into());
    }
    serde_json::from_slice(&bytes).map_err(friendly)
}

pub(crate) fn save_json(path: &Path, value: &impl Serialize, limit: u64) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(friendly)?;
    if bytes.len() as u64 > limit {
        return Err("扩展存储超出大小限制。".into());
    }
    let folder = path.parent().ok_or("扩展存储位置不可用。")?;
    fs::create_dir_all(folder).map_err(friendly)?;
    let mut temp = tempfile::NamedTempFile::new_in(folder).map_err(friendly)?;
    temp.write_all(&bytes).map_err(friendly)?;
    temp.as_file().sync_all().map_err(friendly)?;
    temp.persist(path).map_err(friendly)?;
    Ok(())
}

pub(crate) fn storage_revision(storage: &Storage) -> Result<String, String> {
    let mut hasher = DefaultHasher::new();
    serde_json::to_vec(storage)
        .map_err(friendly)?
        .hash(&mut hasher);
    Ok(format!("{:x}", hasher.finish()))
}

pub(crate) fn read_enablement(app: &AppHandle) -> Result<Enablement, String> {
    let path = data_path(app, "extensions-enabled.json")?;
    match fs::symlink_metadata(&path) {
        Ok(_) => read_json(&path, ENABLEMENT_LIMIT),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(friendly(error)),
    }
}

pub(crate) fn enabled(enablement: &Enablement, id: &str) -> bool {
    enablement.get(id).copied().unwrap_or(true)
}

pub(crate) fn add_context_demand(app: &AppHandle, enablement: &Enablement, fields: &mut crate::context::ContextDemand) {
    if let Ok(packages) = packages::installed_manifests(app) {
        for (_, manifest) in packages {
            manifest.collect_context_inputs(enablement, fields);
        }
    }
}

pub(crate) fn require_enabled_extension(app: &AppHandle, id: &str) -> Result<String, String> {
    const UNAVAILABLE: &str = "扩展已停用或移除。";
    if !enabled(&read_enablement(app)?, id) {
        return Err(UNAVAILABLE.into());
    }
    packages::get(app, id)?
        .map(|manifest| manifest.title)
        .ok_or_else(|| UNAVAILABLE.into())
}

pub(crate) fn check_tool_capability(
    app: &AppHandle,
    id: &str,
    capability: ToolCapability,
) -> Result<(), String> {
    if enabled(&read_enablement(app)?, id)
        && packages::get(app, id)?.is_some_and(|manifest| manifest.has_capability(capability))
    {
        return Ok(());
    }
    Err("当前扩展未启用或未声明此能力。".into())
}

pub(crate) fn clipboard_capture_ids(app: &AppHandle) -> Result<Vec<String>, String> {
    let enablement = read_enablement(app)?;
    Ok(packages::installed_manifests(app)?
        .into_iter()
        .filter_map(|(_, manifest)| {
            (enabled(&enablement, &manifest.id)
                && manifest.has_capability(ToolCapability::ClipboardCapture))
            .then_some(manifest.id)
        })
        .collect())
}

fn refresh_clipboard_capture(app: &AppHandle) {
    if let Err(error) = system_clipboard::refresh_installations(app) {
        eprintln!("Could not update clipboard capture availability: {error}");
    }
}

// Serialize changes to extension installation state and data across all runtimes.
pub(crate) async fn extension_job<T, F>(app: AppHandle, job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<ExtensionStore>();
        let _guard = store.0.lock().map_err(friendly)?;
        job(&app)
    })
    .await
    .map_err(friendly)?
}

#[tauri::command]
pub async fn import_extension(window: WebviewWindow) -> Result<Option<Imported>, String> {
    ensure_manager_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let Some(folder) = app
            .dialog()
            .file()
            .set_title("选择可信的扩展文件夹")
            .set_parent(&window)
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let directory = folder.into_path().map_err(friendly)?;
        import_directory(app, &directory).map(Some)
    })
    .await
    .map_err(friendly)?
}

pub(crate) fn ensure_manager_window(window: &WebviewWindow) -> Result<(), String> {
    if !matches!(
        window.label(),
        MANAGER_WINDOW_LABEL | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err("请在扩展管理或指挥台中操作。".into());
    }
    Ok(())
}

pub(crate) fn import_directory(app: &AppHandle, directory: &Path) -> Result<Imported, String> {
    if !packages::has_manifest(directory)? {
        return raycast::import_source(app, directory);
    }
    let store = app.state::<ExtensionStore>();
    let _guard = store.0.lock().map_err(friendly)?;
    let imported = packages::import(app, directory)?;
    refresh_clipboard_capture(app);
    let _ = app.emit(EXTENSIONS_CHANGED, ());
    Ok(imported)
}

pub(crate) fn import_bundled_packages(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = extension_job(app, |app| {
            let imported = packages::bundled::install(app)?;
            if imported {
                refresh_clipboard_capture(app);
                let _ = app.emit(EXTENSIONS_CHANGED, ());
            }
            Ok(())
        })
        .await;
        if let Err(error) = result {
            eprintln!("无法检查随应用提供的扩展：{error}");
        }
    });
}

#[cfg(debug_assertions)]
pub(crate) fn import_development_packages(app: &AppHandle) {
    let args = std::env::args_os().collect::<Vec<_>>();
    let directories = args
        .windows(2)
        .filter(|pair| pair[0] == "--import-extension")
        .map(|pair| PathBuf::from(&pair[1]))
        .collect::<Vec<_>>();
    if directories.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        for directory in directories {
            match import_directory(&app, &directory) {
                Ok(imported) => println!("已导入 {}。", imported.title),
                Err(error) => eprintln!("无法导入 {}：{error}", directory.display()),
            }
        }
    });
}

#[tauri::command]
pub async fn installed_keyline_extensions(
    window: WebviewWindow,
) -> Result<Vec<InstalledPackage>, String> {
    extension_job(window.app_handle().clone(), move |app| {
        let enablement = read_enablement(app)?;
        Ok(packages::installed(app)?
            .into_iter()
            .filter(|package| enabled(&enablement, &package.manifest.id))
            .filter(|package| {
                !pinned::is_pinned_label(window.label())
                    || pinned::allows_extension(&window, &package.manifest.id)
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn extension_matcher_source(
    window: WebviewWindow,
    extension_id: String,
) -> Result<Option<String>, String> {
    if !allows_extension(&window, &extension_id) {
        return Err("当前窗口无法读取扩展匹配器。".into());
    }
    extension_job(window.app_handle().clone(), move |app| {
        if !enabled(&read_enablement(app)?, &extension_id) {
            return Ok(None);
        }
        packages::matcher_source(app, &extension_id)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCopyOutcome {
    record_saved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    record_error: Option<String>,
}

#[tauri::command]
pub async fn extension_view_copy_text(
    window: WebviewWindow,
    extension_id: String,
    text: String,
    record: Option<Value>,
    prevent_capture: Option<bool>,
) -> Result<ExtensionCopyOutcome, String> {
    const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
    if !allows_extension(&window, &extension_id) {
        return Err("当前窗口无法调用扩展剪贴板。".into());
    }
    if text.len() > MAX_TEXT_BYTES {
        return Err("文本超出剪贴板大小限制。".into());
    }
    extension_job(window.app_handle().clone(), move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::ClipboardWriteText)?;
        let prevent_capture = prevent_capture.unwrap_or(false);
        if prevent_capture {
            check_tool_capability(app, &extension_id, ToolCapability::ClipboardCapture)?;
        }
        app.clipboard()
            .write_text(text.as_str())
            .map_err(|_| "无法写入剪贴板。")?;
        if prevent_capture {
            system_clipboard::ignore_text_write(app, &extension_id, &text);
        }
        let saved =
            record.map(|metadata| records::create_record(app, &extension_id, metadata, &[]));
        Ok(ExtensionCopyOutcome {
            record_saved: matches!(&saved, Some(Ok(_))),
            record_error: saved.and_then(Result::err),
        })
    })
    .await
}

pub(crate) fn has_keyline_package(app: &AppHandle, id: &str) -> Result<bool, String> {
    Ok(packages::installed_location(app, &id.to_ascii_lowercase())?.is_some())
}

#[tauri::command]
pub async fn extension_view_copy_image(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<(), String> {
    let extension_id = request
        .headers()
        .get("keyline-extension-id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| packages::valid_id(id))
        .ok_or("图片复制请求缺少有效的扩展 ID。")?
        .to_owned();
    if !allows_extension(&window, &extension_id) {
        return Err("此窗口无法复制图片。".into());
    }
    let prevent_capture = request
        .headers()
        .get("keyline-prevent-capture")
        .is_some_and(|value| value.as_bytes() == b"true");
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("图片复制请求需要 PNG 内容。".into());
    };
    if bytes.is_empty() || bytes.len() > 64 * 1024 * 1024 {
        return Err("图片大小不能超过 64 MiB。".into());
    }
    let bytes = bytes.clone();
    extension_job(window.app_handle().clone(), move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::ClipboardWriteImage)?;
        if prevent_capture {
            check_tool_capability(app, &extension_id, ToolCapability::ClipboardCapture)?;
        }
        let pixels = system_clipboard::decode_png(&bytes).ok_or("PNG 图片无效或尺寸过大。")?;
        let image = tauri::image::Image::new(pixels.as_raw(), pixels.width(), pixels.height());
        app.clipboard()
            .write_image(&image)
            .map_err(|_| "无法复制图片。")?;
        if prevent_capture {
            system_clipboard::ignore_image_write(app, &extension_id, &pixels);
        }
        Ok(())
    })
    .await
}

fn check_ai_window(window: &WebviewWindow, extension_id: &str) -> Result<(), String> {
    if !allows_extension(window, extension_id) {
        return Err("此窗口无法使用扩展的 AI 能力。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn extension_ai_configuration_key(
    window: WebviewWindow,
    extension_id: String,
) -> Result<String, String> {
    check_ai_window(&window, &extension_id)?;
    extension_job(window.app_handle().clone(), move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::AiGenerateText)?;
        Ok(ai::text_generation_config(app)?.cache_signature())
    })
    .await
}

#[tauri::command]
pub async fn extension_generate_text(
    window: WebviewWindow,
    extension_id: String,
    system: String,
    prompt: String,
    configuration_key: Option<String>,
) -> Result<String, String> {
    check_ai_window(&window, &extension_id)?;
    let app = window.app_handle().clone();
    let config = extension_job(app.clone(), move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::AiGenerateText)?;
        let config = ai::text_generation_config(app)?;
        if configuration_key.is_some_and(|key| key != config.cache_signature()) {
            return Err("AI 配置已更新，请重试。".into());
        }
        Ok(config)
    })
    .await?;
    ai::generate_text_with_config(app, system, prompt, config).await
}

#[tauri::command]
pub async fn extension_inventory(window: WebviewWindow) -> Result<Vec<ExtensionInfo>, String> {
    ensure_manager_window(&window)?;
    extension_job(window.app_handle().clone(), |app| {
        let enablement = read_enablement(app)?;
        let mut inventory = Vec::new();
        for package in packages::installed(app)? {
            let record_count = records::managed_record_count(app, &package.manifest).ok();
            inventory.push(ExtensionInfo {
                enabled: enabled(&enablement, &package.manifest.id),
                id: package.manifest.id,
                title: package.manifest.title,
                kind: "imported",
                command_count: 1,
                data_key_count: record_count,
                icon_data_url: package.icon_data_url,
            });
        }
        inventory.extend(raycast::inventory(app, &enablement)?);
        inventory.sort_by_key(|item| {
            (
                item.kind != "imported",
                item.title.to_lowercase(),
                item.id.clone(),
            )
        });
        Ok(inventory)
    })
    .await
}

#[tauri::command]
pub async fn extension_data(window: WebviewWindow, id: String) -> Result<ExtensionData, String> {
    ensure_manager_window(&window)?;
    extension_job(window.app_handle().clone(), move |app| {
        let entries = match records::managed_entries(app, &id)? {
            Some(entries) => entries,
            None => raycast::extension_storage(app, &id)?,
        };
        let revision = storage_revision(&entries)?;
        Ok(ExtensionData { entries, revision })
    })
    .await
}

#[tauri::command]
pub async fn set_extension_enabled(
    window: WebviewWindow,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    ensure_manager_window(&window)?;
    extension_job(window.app_handle().clone(), move |app| {
        let package = packages::get(app, &id)?;
        let raycast = package.is_none();
        if raycast {
            raycast::validate_installed(app, &id)?;
        }
        if !enabled && id == hosts::ID {
            hosts::unregister(app)?;
        }
        let mut enablement = read_enablement(app)?;
        if enabled {
            enablement.remove(&id);
        } else {
            enablement.insert(id.clone(), false);
        }
        save_json(
            &data_path(app, "extensions-enabled.json")?,
            &enablement,
            ENABLEMENT_LIMIT,
        )?;
        if !enabled && raycast {
            raycast::close_extension(app, &id);
        }
        if package.is_some_and(|manifest| manifest.has_capability(ToolCapability::ClipboardCapture))
        {
            refresh_clipboard_capture(app);
        }
        let _ = app.emit(EXTENSIONS_CHANGED, ());
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn uninstall_extension(window: WebviewWindow, id: String) -> Result<(), String> {
    ensure_manager_window(&window)?;
    extension_job(window.app_handle().clone(), move |app| {
        if id == hosts::ID {
            hosts::unregister(app)?;
        }
        if packages::uninstall(app, &id)? {
            refresh_clipboard_capture(app);
        } else {
            raycast::uninstall(app, &id)?;
        }
        let _ = app.emit(EXTENSIONS_CHANGED, ());
        Ok(())
    })
    .await
}
