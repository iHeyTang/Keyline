use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

use crate::context::ContextSnapshot;
use crate::extensions::{
    data_path, enabled, ensure_manager_window, extension_job, friendly, has_keyline_package, icons,
    is_link, read_enablement, read_json, save_json, storage_revision, Enablement, ExtensionInfo,
    ExtensionStore, Imported, Storage, EXTENSIONS_CHANGED,
};

mod worker;
use worker::{ClosedWorkers, Session, Workers};

const SOURCE_TYPES: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs", "json"];
const MANIFEST_LIMIT: u64 = 512 * 1024;
const STORAGE_LIMIT: u64 = 4 * 1024 * 1024;
const SOURCE_LIMIT: u64 = 16 * 1024 * 1024;
const MAX_SOURCE_FILES: usize = 2048;
const MAX_ICON_REFERENCES: usize = 64;
const ICON_BUDGET: usize = 4 * 1024 * 1024;
// Carry a full worker response, the expanded command metadata, and its icon data URL.
pub(crate) const CONTEXT_HANDOFF_LIMIT: usize =
    worker::RESPONSE_LIMIT as usize + (MANIFEST_LIMIT * 2) as usize + ICON_BUDGET;
#[derive(Default)]
pub(crate) struct RaycastWorkers(Workers);

#[derive(Deserialize)]
struct Manifest {
    name: String,
    title: String,
    icon: Option<Value>,
    #[serde(default)]
    keywords: Vec<String>,
    #[serde(default = "default_platforms")]
    platforms: Vec<String>,
    #[serde(default)]
    commands: Vec<CommandManifest>,
    #[serde(default)]
    preferences: Vec<Preference>,
}

fn default_platforms() -> Vec<String> {
    vec!["macOS".into()]
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandManifest {
    name: String,
    title: String,
    mode: String,
    icon: Option<Value>,
    #[serde(default)]
    keywords: Vec<String>,
    #[serde(default)]
    arguments: Vec<Argument>,
    #[serde(default)]
    preferences: Vec<Preference>,
    #[serde(default)]
    disabled_by_default: bool,
    keyline_context: Option<ContextRegistration>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ContextRegistration {
    app_ids: Vec<String>,
    regions: Vec<String>,
    roles: Vec<String>,
    target_kinds: Vec<String>,
    window_title_contains: Vec<String>,
    requires_selection: bool,
    selection_contains: Vec<String>,
    selection_argument: Option<String>,
    include_selection: bool,
    include_context: bool,
}

impl ContextRegistration {
    fn selected_text<'a>(context: &'a ContextSnapshot) -> Option<&'a str> {
        context
            .selected_text
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
    }

    fn matches(&self, context: &ContextSnapshot, arguments: &[Argument]) -> bool {
        let selected_text = Self::selected_text(context);
        let matches_filter = |filter: &[String], value: &str| {
            filter.is_empty() || filter.iter().any(|item| item.eq_ignore_ascii_case(value))
        };
        let contains_filter = |filter: &[String], value: Option<&str>| {
            filter.is_empty()
                || value.is_some_and(|text| {
                    let lowercase = text.to_lowercase();
                    filter
                        .iter()
                        .any(|part| !part.is_empty() && lowercase.contains(&part.to_lowercase()))
                })
        };
        matches_filter(&self.app_ids, &context.app_id)
            && matches_filter(&self.regions, &context.region)
            && matches_filter(&self.roles, &context.role)
            && matches_filter(
                &self.target_kinds,
                context.target.as_ref().map_or("", |target| &target.kind),
            )
            && contains_filter(
                &self.window_title_contains,
                context
                    .window
                    .as_ref()
                    .and_then(|window| window.title.as_deref()),
            )
            && (!self.requires_selection || selected_text.is_some())
            && contains_filter(&self.selection_contains, selected_text)
            && self.selection_argument.as_ref().is_none_or(|name| {
                selected_text.is_some_and(|text| text.len() <= 8192)
                    && arguments.iter().any(|argument| argument.name == *name)
            })
            && arguments.iter().all(|argument| {
                !argument.required || self.selection_argument.as_ref() == Some(&argument.name)
            })
    }

    fn inputs(&self) -> crate::context::ContextDemand {
        use crate::context::ContextField::*;
        // The Raycast runtime exposes app and hit location for all registered context commands.
        let mut inputs = [Application, Location].into_iter().collect::<crate::context::ContextDemand>();
        if self.include_context { inputs.extend([Window, WindowElements, Target, Page]); }
        if !self.window_title_contains.is_empty() { inputs.insert(Window); }
        if self.include_selection || self.requires_selection || self.selection_argument.is_some() || !self.selection_contains.is_empty() {
            inputs.insert(SelectedText);
        }
        inputs
    }

    fn launch_context(&self, mut context: ContextSnapshot) -> ContextSnapshot {
        context.pointer_color = None;
        context.missing_permissions.clear();
        if !self.include_selection && self.selection_argument.is_none() {
            context.selected_text = None;
        }
        if !self.include_context {
            context.window = None;
            context.target = None;
            context.page = None;
        }
        context
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Argument {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    placeholder: String,
    #[serde(default)]
    required: bool,
}

#[derive(Deserialize)]
struct Preference {
    name: String,
    #[serde(default)]
    default: Option<Value>,
    #[serde(default)]
    required: bool,
}

#[derive(Serialize)]
pub struct ExtensionCommand {
    id: String,
    name: String,
    alias: String,
    location: String,
    mode: String,
    arguments: Vec<Argument>,
    #[serde(rename = "iconDataUrl", skip_serializing_if = "Option::is_none")]
    icon_data_url: Option<String>,
}

#[derive(Serialize)]
struct WorkerRequest<'a> {
    source: &'a Path,
    entry: &'a Path,
    mode: &'a str,
    arguments: BTreeMap<String, String>,
    preferences: Storage,
    storage: Storage,
    #[serde(rename = "launchContext", skip_serializing_if = "Option::is_none")]
    launch_context: Option<ContextSnapshot>,
}

#[derive(Serialize)]
struct WorkerAction<'a> {
    action: &'a ViewAction,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ViewAction {
    item: String,
    title: String,
    revision: String,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Serialize)]
pub struct CommandResult {
    message: Option<String>,
    view: Option<Value>,
    confirmation: Option<Value>,
    revision: String,
}

#[derive(Deserialize)]
struct WorkerResult {
    error: Option<String>,
    clipboard: Option<String>,
    message: Option<String>,
    storage: Option<Storage>,
    view: Option<Value>,
    confirmation: Option<Value>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
}

fn manifest_at(root: &Path) -> Result<Manifest, String> {
    let manifest: Manifest = read_json(&root.join("package.json"), MANIFEST_LIMIT)
        .map_err(|error| format!("无法读取扩展的 package.json：{error}"))?;
    if !valid_name(&manifest.name) || manifest.title.trim().is_empty() {
        return Err("扩展需要有效的 name 和 title。".into());
    }
    Ok(manifest)
}

fn platform_supported(manifest: &Manifest) -> bool {
    let current = if cfg!(target_os = "macos") {
        "macOS"
    } else {
        "Windows"
    };
    manifest
        .platforms
        .iter()
        .any(|platform| platform == current)
}

fn compatible_entry(
    manifest: &Manifest,
    command: &CommandManifest,
    source: &Path,
) -> Option<PathBuf> {
    if !matches!(command.mode.as_str(), "no-view" | "view")
        || command.disabled_by_default
        || !valid_name(&command.name)
        || command.title.trim().is_empty()
        || command
            .arguments
            .iter()
            .any(|arg| arg.kind != "text" || !valid_name(&arg.name))
        || preferences_for(manifest, command).is_err()
    {
        return None;
    }
    SOURCE_TYPES
        .iter()
        .filter(|ext| **ext != "json")
        .find_map(|ext| {
            let path = PathBuf::from(format!("{}.{ext}", command.name));
            fs::symlink_metadata(source.join(&path))
                .ok()
                .filter(|metadata| metadata.is_file() && !is_link(metadata))
                .map(|_| path)
        })
}

fn preferences_for(manifest: &Manifest, command: &CommandManifest) -> Result<Storage, String> {
    let mut entries = BTreeMap::new();
    for preference in manifest.preferences.iter().chain(&command.preferences) {
        entries.insert(&preference.name, preference);
    }
    entries
        .into_iter()
        .filter_map(|(name, preference)| match &preference.default {
            Some(value) => Some(Ok((name.clone(), value.clone()))),
            None if preference.required => Some(Err(format!("缺少扩展设置 {name}。"))),
            None => None,
        })
        .collect()
}

fn list_commands(
    root: &Path,
    manifest: &Manifest,
    context: Option<&ContextSnapshot>,
    icon_budget: &mut usize,
) -> Vec<ExtensionCommand> {
    if !platform_supported(manifest) {
        return Vec::new();
    }
    let source = root.join("src");
    let mut icon_cache = BTreeMap::new();
    manifest
        .commands
        .iter()
        .filter_map(|command| {
            compatible_entry(manifest, command, &source)?;
            if let Some(context) = context {
                if !command
                    .keyline_context
                    .as_ref()?
                    .matches(context, &command.arguments)
                {
                    return None;
                }
            }
            Some(ExtensionCommand {
                id: format!("{}:{}", manifest.name, command.name),
                name: command.title.clone(),
                alias: [manifest.title.as_str(), manifest.name.as_str()]
                    .into_iter()
                    .chain(
                        manifest
                            .keywords
                            .iter()
                            .chain(&command.keywords)
                            .map(String::as_str),
                    )
                    .collect::<Vec<_>>()
                    .join(" "),
                location: manifest.title.clone(),
                mode: command.mode.clone(),
                arguments: command.arguments.clone(),
                icon_data_url: [command.icon.as_ref(), manifest.icon.as_ref()]
                    .into_iter()
                    .filter_map(png_icon_reference)
                    .find_map(|name| read_command_icon(root, name, &mut icon_cache, icon_budget)),
            })
        })
        .collect()
}

fn png_icon_reference(value: Option<&Value>) -> Option<&str> {
    let name = value?.as_str()?;
    icons::is_png_path(name).then_some(name)
}

fn read_icon_data_url(root: &Path, name: &str) -> Option<String> {
    let png = icons::read_png(root, &format!("assets/{name}")).ok()?;
    Some(icons::data_url(&png))
}

fn read_command_icon<'a>(
    root: &Path,
    name: &'a str,
    cache: &mut BTreeMap<&'a str, Option<String>>,
    remaining: &mut usize,
) -> Option<String> {
    if *remaining == 0 || (cache.len() >= MAX_ICON_REFERENCES && !cache.contains_key(name)) {
        return None;
    }
    let url = cache
        .entry(name)
        .or_insert_with(|| read_icon_data_url(root, name))
        .as_ref()?;
    *remaining = remaining.checked_sub(url.len())?;
    Some(url.clone())
}

fn copy_referenced_icons(from: &Path, to: &Path, manifest: &Manifest) -> Result<(), String> {
    let mut remaining = ICON_BUDGET;
    let mut seen = BTreeSet::new();
    let source = to.join("src");
    let command_icons = manifest
        .commands
        .iter()
        .filter(|command| compatible_entry(manifest, command, &source).is_some())
        .map(|command| command.icon.as_ref());
    let names = std::iter::once(manifest.icon.as_ref())
        .chain(command_icons)
        .filter_map(png_icon_reference)
        .filter(|name| seen.insert(*name))
        .take(MAX_ICON_REFERENCES);
    for name in names {
        let relative = format!("assets/{name}");
        let Ok(png) = icons::read_png(from, &relative) else {
            continue;
        };
        let Some(bytes_left) = remaining.checked_sub(png.len()) else {
            continue;
        };
        let path = to.join(&relative);
        fs::create_dir_all(path.parent().ok_or("扩展图标路径无效。")?).map_err(friendly)?;
        fs::write(path, png).map_err(friendly)?;
        remaining = bytes_left;
    }
    Ok(())
}

fn directory_entries(path: &Path) -> Result<Option<fs::ReadDir>, String> {
    match fs::read_dir(path) {
        Ok(entries) => Ok(Some(entries)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(friendly(error)),
    }
}

fn installed_manifest(root: &Path, extension: &str) -> Result<Manifest, String> {
    let metadata = fs::symlink_metadata(root).map_err(friendly)?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err("扩展目录无效。".into());
    }
    let manifest = manifest_at(root)?;
    if manifest.name != extension {
        return Err("扩展目录与清单不匹配。".into());
    }
    Ok(manifest)
}

fn installed_extensions(app: &AppHandle) -> Result<Vec<(PathBuf, Manifest)>, String> {
    let root = data_path(app, "raycast-extensions")?;
    Ok(directory_entries(&root)?
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if !valid_name(&name) {
                return None;
            }
            let path = entry.path();
            let manifest = installed_manifest(&path, &name).ok()?;
            Some((path, manifest))
        })
        .collect())
}

fn storage_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_name(id) {
        return Err("扩展 ID 无效。".into());
    }
    Ok(data_path(app, "raycast-storage")?.join(format!("{id}.json")))
}

fn copy_sources(
    from: &Path,
    to: &Path,
    bytes: &mut u64,
    files: &mut usize,
    depth: usize,
) -> Result<(), String> {
    if depth > 24 {
        return Err("扩展源码目录嵌套过深。".into());
    }
    let folder = fs::symlink_metadata(from).map_err(friendly)?;
    if is_link(&folder) || !folder.is_dir() {
        return Err("请选择包含实际 src 目录的源码文件夹。".into());
    }
    fs::create_dir(to).map_err(friendly)?;
    for entry in fs::read_dir(from).map_err(friendly)? {
        let entry = entry.map_err(friendly)?;
        let path = entry.path();
        let to = to.join(entry.file_name());
        let metadata = fs::symlink_metadata(&path).map_err(friendly)?;
        if is_link(&metadata) {
            return Err("扩展源码目录包含符号链接。".into());
        }
        if metadata.is_dir() && entry.file_name() != "node_modules" {
            copy_sources(&path, &to, bytes, files, depth + 1)?;
        } else if metadata.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| SOURCE_TYPES.contains(&ext))
        {
            *files += 1;
            *bytes = bytes.saturating_add(metadata.len());
            if *files > MAX_SOURCE_FILES || *bytes > SOURCE_LIMIT {
                return Err("扩展源码超出大小或文件数限制。".into());
            }
            fs::copy(&path, &to).map_err(friendly)?;
        }
    }
    Ok(())
}

pub(crate) fn import_source(app: &AppHandle, picked: &Path) -> Result<Imported, String> {
    let store = app.state::<ExtensionStore>();
    let _guard = store.0.lock().map_err(friendly)?;
    let manifest = manifest_at(picked)?;
    if has_keyline_package(app, &manifest.name)? {
        return Err(format!("扩展 ID {} 已被使用。", manifest.name));
    }
    if !platform_supported(&manifest) {
        return Err("此扩展的清单未声明支持当前平台。".into());
    }
    let root = data_path(app, "raycast-extensions")?;
    fs::create_dir_all(&root).map_err(friendly)?;
    let destination = root.join(&manifest.name);
    if destination.exists() {
        return Err(format!("已导入 {}。", manifest.title));
    }
    let staging = tempfile::tempdir_in(&root).map_err(friendly)?;
    let package = staging.path().join("package");
    fs::create_dir(&package).map_err(friendly)?;
    fs::copy(picked.join("package.json"), package.join("package.json")).map_err(friendly)?;
    copy_sources(&picked.join("src"), &package.join("src"), &mut 0, &mut 0, 0)?;
    let manifest = manifest_at(&package)?;
    if root.join(&manifest.name) != destination {
        return Err("扩展清单在导入过程中发生变化，请重试。".into());
    }
    let count = list_commands(&package, &manifest, None, &mut 0).len();
    if count == 0 {
        return Err("这个扩展没有 Keyline 当前支持的命令。".into());
    }
    copy_referenced_icons(picked, &package, &manifest)?;
    fs::rename(package, destination).map_err(friendly)?;
    let _ = app.emit(EXTENSIONS_CHANGED, ());
    Ok(Imported {
        title: manifest.title,
        count,
    })
}

#[tauri::command]
pub async fn import_raycast_extension(window: WebviewWindow) -> Result<Option<Imported>, String> {
    ensure_manager_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let picked = app
            .dialog()
            .file()
            .set_title("选择可信的 Raycast 扩展源码文件夹")
            .set_parent(&window)
            .blocking_pick_folder();
        picked
            .map(|path| import_source(app, &path.into_path().map_err(friendly)?))
            .transpose()
    })
    .await
    .map_err(friendly)?
}

#[tauri::command]
pub async fn raycast_commands(app: AppHandle) -> Result<Vec<ExtensionCommand>, String> {
    extension_job(app, |app| available_commands(app, None)).await
}

#[tauri::command]
pub async fn context_actions(window: WebviewWindow) -> Result<Vec<ExtensionCommand>, String> {
    let context = crate::launcher::active_context(&window).ok_or("随境面板当前未打开。")?;
    let app = window.app_handle().clone();
    extension_job(app, move |app| available_commands(app, Some(&context))).await
}

pub(crate) fn add_context_demand(app: &AppHandle, enablement: &Enablement, fields: &mut crate::context::ContextDemand) {
    let Ok(extensions) = installed_extensions(app) else { return };
    for (root, manifest) in extensions {
        if !enabled(enablement, &manifest.name) || !platform_supported(&manifest) { continue; }
        for command in &manifest.commands {
            if let Some(registration) = &command.keyline_context {
                if compatible_entry(&manifest, command, &root.join("src")).is_some() {
                    fields.extend(registration.inputs());
                }
            }
        }
    }
}

fn available_commands(
    app: &AppHandle,
    context: Option<&ContextSnapshot>,
) -> Result<Vec<ExtensionCommand>, String> {
    let enablement = read_enablement(app)?;
    let mut icon_budget = ICON_BUDGET;
    Ok(installed_extensions(app)?
        .iter()
        .filter(|(_, manifest)| enabled(&enablement, &manifest.name))
        .flat_map(|(path, manifest)| list_commands(path, manifest, context, &mut icon_budget))
        .collect())
}

pub(crate) fn inventory(
    app: &AppHandle,
    enablement: &Enablement,
) -> Result<Vec<ExtensionInfo>, String> {
    let mut inventory = BTreeMap::new();
    let mut icon_budget = ICON_BUDGET;
    for (path, manifest) in installed_extensions(app)? {
        let id = manifest.name.clone();
        let data_key_count = read_storage(&storage_path(app, &id)?)
            .ok()
            .map(|data| data.len());
        inventory.insert(
            id.clone(),
            ExtensionInfo {
                enabled: enabled(enablement, &id),
                command_count: list_commands(&path, &manifest, None, &mut 0).len(),
                icon_data_url: png_icon_reference(manifest.icon.as_ref()).and_then(|name| {
                    read_command_icon(&path, name, &mut BTreeMap::new(), &mut icon_budget)
                }),
                title: manifest.title,
                id,
                kind: "imported",
                data_key_count,
            },
        );
    }
    let storage = data_path(app, "raycast-storage")?;
    for entry in directory_entries(&storage)?
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        if path.extension().and_then(|ext| ext.to_str()) != Some("json")
            || !valid_name(id)
            || inventory.contains_key(id)
        {
            continue;
        }
        let data_key_count = read_storage(&path).ok().map(|data| data.len());
        inventory.insert(
            id.into(),
            ExtensionInfo {
                id: id.into(),
                title: id.into(),
                kind: "data",
                enabled: false,
                command_count: 0,
                data_key_count,
                icon_data_url: None,
            },
        );
    }
    Ok(inventory.into_values().collect())
}

pub(crate) fn extension_storage(app: &AppHandle, id: &str) -> Result<Storage, String> {
    read_storage(&storage_path(app, id)?)
}

pub(crate) fn validate_installed(app: &AppHandle, id: &str) -> Result<(), String> {
    if !valid_name(id) {
        return Err("扩展 ID 无效。".into());
    }
    installed_manifest(&data_path(app, "raycast-extensions")?.join(id), id)?;
    Ok(())
}

pub(crate) fn has_extension_id(app: &AppHandle, id: &str) -> Result<bool, String> {
    if !valid_name(id) {
        return Ok(false);
    }
    let sources = directory_entries(&data_path(app, "raycast-extensions")?)?;
    let installed = sources
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(id))
        });
    let storage = directory_entries(&data_path(app, "raycast-storage")?)?;
    Ok(installed
        || storage
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .any(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(&format!("{id}.json")))
            }))
}

pub(crate) fn uninstall(app: &AppHandle, id: &str) -> Result<(), String> {
    if !valid_name(id) {
        return Err("该扩展无法卸载。".into());
    }
    let root = data_path(app, "raycast-extensions")?;
    let package = root.join(id);
    installed_manifest(&package, id)?;
    let staging = tempfile::tempdir_in(&root).map_err(friendly)?;
    fs::rename(package, staging.path().join("package")).map_err(friendly)?;
    close_extension(app, id);
    Ok(())
}

#[tauri::command]
pub async fn delete_extension_data(
    window: WebviewWindow,
    id: String,
    keys: Option<Vec<String>>,
    revision: String,
) -> Result<(), String> {
    ensure_manager_window(&window)?;
    extension_job(window.app_handle().clone(), move |app| {
        if crate::extensions::records::delete_managed_entries(app, &id, keys.as_deref(), &revision)?
        {
            let _ = app.emit(EXTENSIONS_CHANGED, ());
            return Ok(());
        }
        let path = storage_path(app, &id)?;
        let mut entries = read_storage(&path)?;
        if storage_revision(&entries)? != revision {
            return Err("扩展数据已更新，请重新查看后再删除。".into());
        }
        if let Some(keys) = keys {
            for key in keys {
                entries.remove(&key);
            }
        } else {
            entries.clear();
        }
        if entries.is_empty() {
            match fs::remove_file(&path) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(friendly(error)),
            }
        } else {
            save_json(&path, &entries, STORAGE_LIMIT)?;
        }
        close_extension(app, &id);
        let _ = app.emit(EXTENSIONS_CHANGED, ());
        Ok(())
    })
    .await
}

fn read_storage(path: &Path) -> Result<Storage, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => {
            read_json(path, STORAGE_LIMIT).map_err(|error| format!("无法读取扩展数据：{error}"))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(friendly(error)),
    }
}

pub(crate) fn close_extension(app: &AppHandle, id: &str) {
    let workers = &app.state::<RaycastWorkers>().0;
    workers.reap(workers.cancel_extension(id));
}

fn reap_after_panel_change(app: &AppHandle, closed: ClosedWorkers) {
    if !closed.is_empty() {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<RaycastWorkers>().0.reap(closed);
        });
    }
}

pub(crate) fn open_window_views(app: &AppHandle, label: &str) {
    let closed = app.state::<RaycastWorkers>().0.set_panel(label, true);
    reap_after_panel_change(app, closed);
}

pub(crate) fn close_window_views(app: &AppHandle, label: &str) {
    let closed = app.state::<RaycastWorkers>().0.set_panel(label, false);
    reap_after_panel_change(app, closed);
}

pub(crate) fn destroy_window_views(app: &AppHandle, label: &str) {
    let closed = app.state::<RaycastWorkers>().0.destroy_panel(label);
    reap_after_panel_change(app, closed);
}

pub(crate) fn validate_launcher_view(app: &AppHandle, id: &str, token: &str) -> Result<(), String> {
    let (extension, command) = id.split_once(':').ok_or("扩展命令无效。")?;
    app.state::<RaycastWorkers>()
        .0
        .validate_launcher_view(extension, command, token)
}

pub(crate) fn move_launcher_view(
    app: &AppHandle,
    id: &str,
    token: &str,
    destination: &str,
) -> Result<(), String> {
    let (extension, command) = id.split_once(':').ok_or("扩展命令无效。")?;
    app.state::<RaycastWorkers>()
        .0
        .move_view(extension, command, token, "launcher", destination)
}

pub(crate) fn restore_launcher_view(
    app: &AppHandle,
    id: &str,
    token: &str,
    source: &str,
) -> Result<(), String> {
    let (extension, command) = id.split_once(':').ok_or("扩展命令无效。")?;
    app.state::<RaycastWorkers>()
        .0
        .move_view(extension, command, token, source, "launcher")
}

pub(crate) fn transfer_context_view(app: &AppHandle, id: &str, token: &str) -> Result<(), String> {
    let (extension, command) = id.split_once(':').ok_or("扩展命令无效。")?;
    let workers = &app.state::<RaycastWorkers>().0;
    let closed = workers.transfer_context_view(extension, command, token)?;
    reap_after_panel_change(app, closed);
    Ok(())
}

pub(crate) fn shutdown(app: &AppHandle) {
    let workers = &app.state::<RaycastWorkers>().0;
    workers.reap(workers.shutdown());
}

#[tauri::command]
pub async fn close_raycast_view(window: WebviewWindow, session: String) -> Result<(), String> {
    let app = window.app_handle().clone();
    let closed = app
        .state::<RaycastWorkers>()
        .0
        .cancel_session(window.label(), &session);
    tauri::async_runtime::spawn_blocking(move || app.state::<RaycastWorkers>().0.reap(closed))
        .await
        .map_err(friendly)
}

#[tauri::command]
pub async fn run_raycast_command(
    window: WebviewWindow,
    id: String,
    arguments: BTreeMap<String, String>,
    action: Option<ViewAction>,
    session: Option<String>,
) -> Result<CommandResult, String> {
    let context = if window.label() == "launcher" {
        session
            .as_deref()
            .and_then(|token| crate::launcher::transferred_context(&window, token))
    } else if action.is_some()
        && session.is_some()
        && crate::launcher::pinned::allows_raycast(&window, &id)
    {
        crate::launcher::pinned::raycast_context(&window)
    } else {
        return Err("扩展命令无法在此窗口运行。".into());
    };
    dispatch(window, id, arguments, action, session, context).await
}

#[tauri::command]
pub async fn run_context_action(
    window: WebviewWindow,
    id: String,
    action: Option<ViewAction>,
    session: Option<String>,
) -> Result<CommandResult, String> {
    let context = crate::launcher::active_context(&window).ok_or("随境面板当前未打开。")?;
    dispatch(window, id, BTreeMap::new(), action, session, Some(context)).await
}

async fn dispatch(
    window: WebviewWindow,
    id: String,
    arguments: BTreeMap<String, String>,
    action: Option<ViewAction>,
    session: Option<String>,
    context: Option<ContextSnapshot>,
) -> Result<CommandResult, String> {
    let app = window.app_handle().clone();
    let session = session
        .map(|token| {
            app.state::<RaycastWorkers>()
                .0
                .session(window.label(), token)
        })
        .transpose()?;
    tauri::async_runtime::spawn_blocking(move || {
        execute_command(&app, &id, arguments, action, session, context)
    })
    .await
    .map_err(friendly)?
}

fn execute_command(
    app: &AppHandle,
    id: &str,
    mut arguments: BTreeMap<String, String>,
    action: Option<ViewAction>,
    session: Option<Session>,
    context: Option<ContextSnapshot>,
) -> Result<CommandResult, String> {
    let (extension, command_name) = id.split_once(':').ok_or("扩展命令无效。")?;
    if !valid_name(extension) || !valid_name(command_name) {
        return Err("扩展命令无效。".into());
    }
    let store = app.state::<ExtensionStore>();
    let guard = store.0.lock().map_err(friendly)?;
    let workers = &app.state::<RaycastWorkers>().0;
    if !enabled(&read_enablement(app)?, extension) {
        return Err("此扩展已停用。".into());
    }
    let installed = data_path(app, "raycast-extensions")?.join(extension);
    let manifest = installed_manifest(&installed, extension)?;
    if !platform_supported(&manifest) {
        return Err("此扩展在当前平台不可用。".into());
    }
    let command = manifest
        .commands
        .iter()
        .find(|entry| entry.name == command_name)
        .ok_or("找不到扩展命令。")?;
    let is_view = command.mode == "view";
    if is_view != session.is_some() || (!is_view && action.is_some()) {
        return Err("扩展视图会话无效。".into());
    }
    let source = installed.join("src");
    let entry =
        compatible_entry(&manifest, command, &source).ok_or("Keyline 暂不支持此扩展命令。")?;
    let launch_context = if let Some(context) = context {
        let registration = command
            .keyline_context
            .as_ref()
            .filter(|registration| registration.matches(&context, &command.arguments))
            .ok_or("此命令在当前位置不可用。")?;
        if let Some((name, selected_text)) = registration
            .selection_argument
            .as_ref()
            .zip(ContextRegistration::selected_text(&context))
        {
            arguments.insert(name.clone(), selected_text.into());
        }
        Some(registration.launch_context(context))
    } else {
        None
    };
    let mut provided = BTreeMap::new();
    for arg in &command.arguments {
        if let Some(value) = arguments
            .get(&arg.name)
            .filter(|value| !value.trim().is_empty())
        {
            if value.len() > 8192 {
                return Err("命令参数过长。".into());
            }
            provided.insert(arg.name.clone(), value.clone());
        } else if arg.required {
            return Err(format!(
                "请填写 {}。",
                if arg.placeholder.is_empty() {
                    &arg.name
                } else {
                    &arg.placeholder
                }
            ));
        }
    }
    let storage_file = storage_path(app, extension)?;
    let storage = read_storage(&storage_file)?;
    let mut revision = storage_revision(&storage)?;
    if let Some(action) = &action {
        if action.revision != revision {
            return Err("扩展数据已更新，请返回并重新打开此命令。".into());
        }
    }
    let input = WorkerRequest {
        source: &source,
        entry: &entry,
        mode: &command.mode,
        arguments: provided,
        preferences: preferences_for(&manifest, command)?,
        storage,
        launch_context,
    };
    let worker = workers.reserve(extension, command_name, session.clone(), action.is_some())?;
    let _request = worker.claim()?;
    workers.validate_claim(extension, &worker, session.as_ref())?;
    drop(guard);

    let outcome = (|| {
        let result = if let Some(action) = &action {
            worker.execute(&WorkerAction { action })?
        } else {
            worker.start(app, &source)?;
            worker.execute(&input)?
        };
        if let Some(error) = result.error {
            return Err(error);
        }
        if is_view && result.view.is_none() {
            return Err("扩展没有返回有效视图。".into());
        }

        let _guard = store.0.lock().map_err(friendly)?;
        worker.active()?;
        if read_storage(&storage_file)? != input.storage {
            return Err("扩展数据已更新，请返回并重新打开此命令。".into());
        }
        if let Some(storage) = result.storage {
            revision = storage_revision(&storage)?;
            save_json(&storage_file, &storage, STORAGE_LIMIT)
                .map_err(|error| format!("无法保存扩展数据：{error}"))?;
            let _ = app.emit(EXTENSIONS_CHANGED, ());
        }
        if let Some(text) = result.clipboard {
            app.clipboard()
                .write_text(text)
                .map_err(|error| format!("无法写入剪贴板：{error}"))?;
        }
        Ok(CommandResult {
            message: result.message,
            view: result.view,
            confirmation: result.confirmation,
            revision,
        })
    })();
    if !is_view || outcome.is_err() {
        workers.release(&worker);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_only_referenced_png_icons_and_falls_back_to_the_extension_icon() {
        let source = tempfile::tempdir().unwrap();
        let installed = tempfile::tempdir().unwrap();
        let sources = installed.path().join("src");
        fs::create_dir(&sources).unwrap();
        let assets = source.path().join("assets");
        fs::create_dir_all(assets.join("commands")).unwrap();
        let extension_png = include_bytes!("../../examples/uuid-generator/assets/command-icon.png");
        let command_png = include_bytes!("../icons/32x32.png");
        fs::write(assets.join("extension.png"), extension_png).unwrap();
        fs::write(assets.join("commands/open.png"), command_png).unwrap();
        fs::write(assets.join("commands/broken.png"), b"not a PNG").unwrap();
        fs::write(assets.join("unreferenced.png"), command_png).unwrap();
        for name in ["open", "broken", "legacy", "outside"] {
            fs::write(sources.join(format!("{name}.ts")), "").unwrap();
        }
        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "name": "fixture",
            "title": "Icon Fixture",
            "platforms": ["macOS", "Windows"],
            "icon": "extension.png",
            "commands": [
                { "name": "open", "title": "Open", "mode": "no-view", "icon": "commands/open.png" },
                { "name": "broken", "title": "Broken", "mode": "no-view", "icon": "commands/broken.png" },
                { "name": "legacy", "title": "Legacy", "mode": "no-view", "icon": { "light": "unreferenced.png" } },
                { "name": "outside", "title": "Outside", "mode": "no-view", "icon": "../unreferenced.png" }
            ]
        }))
        .unwrap();
        copy_referenced_icons(source.path(), installed.path(), &manifest).unwrap();
        let copied = installed.path().join("assets");
        assert!(copied.join("extension.png").is_file());
        assert!(copied.join("commands/open.png").is_file());
        assert!(!copied.join("commands/broken.png").exists());
        assert!(!copied.join("unreferenced.png").exists());

        let mut budget = ICON_BUDGET;
        let available = list_commands(installed.path(), &manifest, None, &mut budget);
        let extension = read_icon_data_url(installed.path(), "extension.png").unwrap();
        let command = read_icon_data_url(installed.path(), "commands/open.png").unwrap();
        assert_ne!(extension, command);
        assert_eq!(
            available[0].icon_data_url.as_deref(),
            Some(command.as_str())
        );
        for fallback in &available[1..] {
            assert_eq!(fallback.icon_data_url.as_deref(), Some(extension.as_str()));
        }
        assert_eq!(
            serde_json::to_value(&available[0]).unwrap()["iconDataUrl"],
            command
        );

        let unavailable = list_commands(installed.path(), &manifest, None, &mut 0);
        assert_eq!(unavailable.len(), available.len());
        assert!(unavailable.iter().all(|item| item.icon_data_url.is_none()));
    }

    #[test]
    fn context_rules_match_region_app_role_and_selection() {
        let registration: ContextRegistration = serde_json::from_value(serde_json::json!({
            "appIds": ["com.apple.Safari", "msedge.exe"],
            "roles": ["AXTextArea"],
            "regions": ["text", "document"],
            "requiresSelection": true,
            "selectionContains": ["selected", "example"]
        }))
        .unwrap();
        let mut context = ContextSnapshot {
            app_name: "Safari".into(),
            app_id: "com.apple.safari".into(),
            region: "text".into(),
            role: "AXTextArea".into(),
            selected_text: Some("Selected text".into()),
            ..Default::default()
        };
        assert!(registration.matches(&context, &[]));
        assert!(registration
            .launch_context(context.clone())
            .selected_text
            .is_none());
        context.region = "app".into();
        assert!(!registration.matches(&context, &[]));
        context.region = "document".into();
        context.selected_text = Some("Unrelated text".into());
        assert!(!registration.matches(&context, &[]));
        context.selected_text = Some("  ".into());
        assert!(!registration.matches(&context, &[]));
    }

    #[test]
    fn context_commands_require_a_value_for_each_required_argument() {
        let registration = ContextRegistration {
            selection_argument: Some("text".into()),
            ..Default::default()
        };
        let context = ContextSnapshot {
            app_name: "Safari".into(),
            app_id: "com.apple.Safari".into(),
            region: "document".into(),
            role: "AXWebArea".into(),
            selected_text: Some("Selected text".into()),
            ..Default::default()
        };
        let input = Argument {
            name: "text".into(),
            kind: "text".into(),
            placeholder: String::new(),
            required: true,
        };
        assert!(!registration.matches(&context, &[]));
        assert!(registration.matches(&context, &[input.clone()]));
        let arguments = [
            input,
            Argument {
                name: "additional".into(),
                kind: "text".into(),
                placeholder: String::new(),
                required: true,
            },
        ];
        assert!(!registration.matches(&context, &arguments));
        assert_eq!(
            registration
                .launch_context(context)
                .selected_text
                .as_deref(),
            Some("Selected text")
        );
    }

    #[test]
    fn rich_context_matches_target_and_window_with_separate_sharing_flags() {
        use crate::context::{ContextElement, ContextPage, ContextWindow};

        let registration: ContextRegistration = serde_json::from_value(serde_json::json!({
            "targetKinds": ["image"],
            "windowTitleContains": ["Gallery"],
            "includeContext": true
        }))
        .unwrap();
        let mut context = ContextSnapshot {
            selected_text: Some("selection".into()),
            target: Some(ContextElement {
                kind: "image".into(),
                ..Default::default()
            }),
            window: Some(ContextWindow {
                title: Some("Example gallery".into()),
                ..Default::default()
            }),
            page: Some(ContextPage::default()),
            ..Default::default()
        };
        assert!(registration.matches(&context, &[]));
        let shared = registration.launch_context(context.clone());
        assert!(shared.window.is_some() && shared.target.is_some() && shared.page.is_some());
        assert!(shared.selected_text.is_none());
        let legacy = ContextRegistration::default().launch_context(context.clone());
        assert!(legacy.window.is_none() && legacy.target.is_none() && legacy.page.is_none());
        context.target = None;
        assert!(!registration.matches(&context, &[]));
    }
}
