use std::{
    collections::{BTreeSet, HashMap},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use uuid::Uuid;

use crate::launcher::pinned::is_pinned_label;

pub(crate) const CLIPBOARD_NAMESPACE: &str = "keyline.clipboard-history";

const MAX_BLOB_BYTES: usize = 96 * 1024 * 1024;
const MAX_METADATA_BYTES: u64 = 512 * 1024;
const DESCRIPTOR_FILE_LIMIT: u64 = MAX_METADATA_BYTES + 1024;
const MAX_PENDING_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const DESCRIPTOR: &str = "record.json";
const PENDING: &str = "pending";
const COMMITTED: &str = "committed";
pub(crate) const CLIPBOARD_CHANGED_EVENT: &str = "clipboard-history-changed";

#[derive(Default)]
struct RecordCacheState {
    records_by_ns: HashMap<String, Vec<Record>>,
    pinned_fps: Option<BTreeSet<String>>,
}

#[derive(Default)]
pub(crate) struct RecordStore(pub(crate) Mutex<()>, Mutex<RecordCacheState>);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub(crate) id: String,
    pub(crate) created_at: u64,
    pub(crate) metadata: Value,
}

fn sort_records_desc(records: &mut [Record]) {
    records.sort_unstable_by(|left, right| {
        right
            .created_at
            .cmp(&left.created_at)
            .then_with(|| right.id.cmp(&left.id))
    });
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

pub(crate) async fn store_job<T, F>(app: AppHandle, action: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let access = app.state::<RecordStore>();
        let _guard = access.0.lock().map_err(friendly)?;
        action(&app)
    })
    .await
    .map_err(friendly)?
}

fn valid_record_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == id)
}

fn valid_blob_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn existing_directory(path: PathBuf) -> Result<Option<PathBuf>, String> {
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => Ok(Some(path)),
        Ok(_) => Err(crate::i18n::tr("本地记录目录无效。", "Invalid local records directory.").into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(friendly(error)),
    }
}

fn ensure_directory(path: PathBuf) -> Result<PathBuf, String> {
    match fs::create_dir(&path) {
        Ok(()) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            existing_directory(path)?.ok_or_else(|| {
                crate::i18n::tr("本地记录目录不存在。", "Local records directory does not exist.")
                    .into()
            })
        }
        Err(error) => Err(friendly(error)),
    }
}

fn namespace_directory(app: &AppHandle, namespace: &str) -> Result<PathBuf, String> {
    if namespace != CLIPBOARD_NAMESPACE {
        return Err(crate::i18n::tr(
            "不支持的本地记录命名空间。",
            "Unsupported local records namespace.",
        )
        .into());
    }
    let root = data_path(app, "keyline-extensions")?;
    if let Some(parent) = root.parent() {
        fs::create_dir_all(parent).map_err(friendly)?;
    }
    ensure_directory(root.clone())?;
    ensure_directory(root.join(format!("extension-{namespace}")))
}

struct Records {
    root: PathBuf,
}

impl Records {
    fn new(namespace_dir: &Path) -> Self {
        Self {
            root: namespace_dir.join(".records"),
        }
    }

    fn directory(&self, name: &str) -> Result<Option<PathBuf>, String> {
        match existing_directory(self.root.clone())? {
            Some(root) => existing_directory(root.join(name)),
            None => Ok(None),
        }
    }

    fn location(&self, id: &str, name: &str) -> Result<Option<PathBuf>, String> {
        if !valid_record_id(id) {
            return Err(crate::i18n::tr("记录 ID 无效。", "Invalid record ID.").into());
        }
        match self.directory(name)? {
            Some(directory) => existing_directory(directory.join(id)),
            None => Ok(None),
        }
    }

    fn ensure_directory(&self, name: &str) -> Result<PathBuf, String> {
        let root = ensure_directory(self.root.clone())?;
        ensure_directory(root.join(name))
    }

    fn begin(&self) -> Result<String, String> {
        let directory = self.ensure_directory(PENDING)?;
        remove_expired_stages(&directory, SystemTime::now());
        let id = Uuid::new_v4().to_string();
        fs::create_dir(directory.join(&id)).map_err(friendly)?;
        Ok(id)
    }

    fn create(&self, metadata: Value, attachments: &[(&str, &[u8])]) -> Result<Record, String> {
        self.stage_and_publish(attachments, |id| self.commit(id, metadata))
    }

    fn stage_and_publish<T>(
        &self,
        attachments: &[(&str, &[u8])],
        publish: impl FnOnce(&str) -> Result<T, String>,
    ) -> Result<T, String> {
        let id = self.begin()?;
        let result = (|| {
            let mut keys = BTreeSet::new();
            for (key, bytes) in attachments {
                if !keys.insert(key) {
                    return Err(crate::i18n::tr(
                        "记录附件键不能重复。",
                        "Duplicate record attachment keys are not allowed.",
                    )
                    .into());
                }
                self.write(&id, key, bytes)?;
            }
            publish(&id)
        })();
        if result.is_err() {
            let _ = self.abort(&id);
        }
        result
    }

    fn blob_file(directory: &Path, key: &str) -> Result<PathBuf, String> {
        if !valid_blob_key(key) {
            return Err(crate::i18n::tr("记录附件键无效。", "Invalid record attachment key.").into());
        }
        Ok(directory.join(format!("blob-{:x}", Sha256::digest(key.as_bytes()))))
    }

    fn write(&self, id: &str, key: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX_BLOB_BYTES {
            return Err(crate::i18n::tr(
                "记录附件大小不能超过 96 MiB。",
                "Record attachment size cannot exceed 96 MiB.",
            )
            .into());
        }
        let directory = self.location(id, PENDING)?.ok_or_else(|| {
            crate::i18n::tr("记录暂存不存在。", "Staged record does not exist.")
        })?;
        let path = Self::blob_file(&directory, key)?;
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(friendly)?;
        file.write_all(bytes).map_err(friendly)?;
        file.as_file().sync_all().map_err(friendly)?;
        file.persist(path).map_err(friendly)?;
        Ok(())
    }

    fn commit(&self, id: &str, metadata: Value) -> Result<Record, String> {
        validate_metadata(&metadata)?;
        if let Some(published) = self.location(id, COMMITTED)? {
            let record = Self::read_descriptor(&published, id)?;
            return if record.metadata == metadata {
                Ok(record)
            } else {
                Err(crate::i18n::tr("记录已发布。", "Record has already been published.").into())
            };
        }
        let record = Record {
            id: id.to_owned(),
            created_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            metadata,
        };
        self.publish(id, &record)?;
        Ok(record)
    }

    fn import(&self, record: &Record, attachments: &[(&str, &[u8])]) -> Result<bool, String> {
        if let Some(published) = self.location(&record.id, COMMITTED)? {
            Self::read_descriptor(&published, &record.id)?;
            return Ok(false);
        }
        validate_metadata(&record.metadata)?;
        let result = self.stage_and_publish(attachments, |stage| self.publish(stage, record));
        if result.is_err() {
            if let Some(published) = self.location(&record.id, COMMITTED)? {
                Self::read_descriptor(&published, &record.id)?;
                return Ok(false);
            }
        }
        result.map(|()| true)
    }

    fn publish(&self, staging_id: &str, record: &Record) -> Result<(), String> {
        let directory = self.location(staging_id, PENDING)?.ok_or_else(|| {
            crate::i18n::tr("记录暂存不存在。", "Staged record does not exist.")
        })?;
        let committed = self.ensure_directory(COMMITTED)?;
        save_json(&directory.join(DESCRIPTOR), record, DESCRIPTOR_FILE_LIMIT)?;
        fs::rename(&directory, committed.join(&record.id)).map_err(friendly)
    }

    fn abort(&self, id: &str) -> Result<(), String> {
        if let Some(directory) = self.location(id, PENDING)? {
            fs::remove_dir_all(directory).map_err(friendly)?;
        }
        Ok(())
    }

    fn read_descriptor(directory: &Path, id: &str) -> Result<Record, String> {
        let record: Record = read_json(&directory.join(DESCRIPTOR), DESCRIPTOR_FILE_LIMIT)?;
        if record.id != id {
            return Err(crate::i18n::tr(
                "记录 ID 与目录不匹配。",
                "Record ID does not match its directory.",
            )
            .into());
        }
        Ok(record)
    }

    fn list(&self) -> Result<Vec<Record>, String> {
        let Some(directory) = self.directory(COMMITTED)? else {
            return Ok(Vec::new());
        };
        let mut records = Vec::new();
        for entry in fs::read_dir(directory).map_err(friendly)? {
            let entry = entry.map_err(friendly)?;
            let name = entry.file_name();
            let Some(id) = name.to_str().filter(|id| valid_record_id(id)) else {
                continue;
            };
            let Some(directory) = existing_directory(entry.path())? else {
                continue;
            };
            if let Ok(record) = Self::read_descriptor(&directory, id) {
                records.push(record);
            }
        }
        sort_records_desc(&mut records);
        Ok(records)
    }

    fn get(&self, id: &str) -> Result<Record, String> {
        let directory = self
            .location(id, COMMITTED)?
            .ok_or_else(|| crate::i18n::tr("找不到记录。", "Record not found."))?;
        Self::read_descriptor(&directory, id)
    }

    fn read(&self, id: &str, key: &str) -> Result<Vec<u8>, String> {
        let directory = self
            .location(id, COMMITTED)?
            .ok_or_else(|| crate::i18n::tr("找不到记录。", "Record not found."))?;
        let path = Self::blob_file(&directory, key)?;
        let metadata = fs::symlink_metadata(&path).map_err(friendly)?;
        if !metadata.is_file() || is_link(&metadata) || metadata.len() > MAX_BLOB_BYTES as u64 {
            return Err(crate::i18n::tr(
                "记录附件的类型或大小无效。",
                "Invalid record attachment type or size.",
            )
            .into());
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        File::open(path)
            .and_then(|file| file.take(MAX_BLOB_BYTES as u64 + 1).read_to_end(&mut bytes))
            .map_err(friendly)?;
        if bytes.len() > MAX_BLOB_BYTES {
            return Err(crate::i18n::tr(
                "记录附件大小不能超过 96 MiB。",
                "Record attachment size cannot exceed 96 MiB.",
            )
            .into());
        }
        Ok(bytes)
    }

    fn delete(&self, id: &str) -> Result<(), String> {
        if let Some(directory) = self.location(id, COMMITTED)? {
            let trash = tempfile::Builder::new()
                .prefix("trash-")
                .tempdir_in(self.ensure_directory(PENDING)?)
                .map_err(friendly)?;
            fs::rename(directory, trash.path().join("record")).map_err(friendly)?;
            trash.close().map_err(friendly)?;
        }
        Ok(())
    }
}

fn validate_metadata(metadata: &Value) -> Result<(), String> {
    if serde_json::to_vec(metadata).map_err(friendly)?.len() as u64 > MAX_METADATA_BYTES {
        return Err(crate::i18n::tr(
            "记录元数据大小不能超过 512 KiB。",
            "Record metadata size cannot exceed 512 KiB.",
        )
        .into());
    }
    Ok(())
}

fn remove_expired_stages(directory: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name
            .to_str()
            .is_some_and(|id| valid_record_id(id) || id.starts_with("trash-"))
        {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.is_dir()
            && !is_link(&metadata)
            && metadata
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= MAX_PENDING_AGE)
        {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn records_for(app: &AppHandle, namespace: &str) -> Result<Records, String> {
    let directory = namespace_directory(app, namespace)?;
    Ok(Records::new(&directory))
}

fn notify_changed(app: &AppHandle, namespace: &str) {
    if namespace == CLIPBOARD_NAMESPACE {
        let _ = app.emit(CLIPBOARD_CHANGED_EVENT, ());
    }
}

pub(crate) fn create_record(
    app: &AppHandle,
    namespace: &str,
    metadata: Value,
    attachments: &[(&str, &[u8])],
) -> Result<String, String> {
    let record = records_for(app, namespace)?.create(metadata, attachments)?;
    let id = record.id.clone();
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(mut cache) = state.1.lock() {
            if let Some(list) = cache.records_by_ns.get_mut(namespace) {
                if !list.iter().any(|existing| existing.id == record.id) {
                    list.push(record);
                    sort_records_desc(list);
                }
            }
        }
    }
    notify_changed(app, namespace);
    Ok(id)
}

pub(crate) fn import_record(
    app: &AppHandle,
    namespace: &str,
    record: Record,
    attachments: &[(&str, &[u8])],
) -> Result<(), String> {
    if records_for(app, namespace)?.import(&record, attachments)? {
        if let Some(state) = app.try_state::<RecordStore>() {
            if let Ok(mut cache) = state.1.lock() {
                if let Some(list) = cache.records_by_ns.get_mut(namespace) {
                    if !list.iter().any(|existing| existing.id == record.id) {
                        list.push(record);
                        sort_records_desc(list);
                    }
                }
            }
        }
        notify_changed(app, namespace);
    }
    Ok(())
}

pub(crate) fn list_records(app: &AppHandle, namespace: &str) -> Result<Vec<Record>, String> {
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(cache) = state.1.lock() {
            if let Some(cached) = cache.records_by_ns.get(namespace) {
                return Ok(cached.clone());
            }
        }
    }
    let loaded = records_for(app, namespace)?.list()?;
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(mut cache) = state.1.lock() {
            cache
                .records_by_ns
                .insert(namespace.to_owned(), loaded.clone());
        }
    }
    Ok(loaded)
}

pub(crate) fn delete_record(
    app: &AppHandle,
    namespace: &str,
    record_id: &str,
) -> Result<(), String> {
    records_for(app, namespace)?.delete(record_id)?;
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(mut cache) = state.1.lock() {
            if let Some(list) = cache.records_by_ns.get_mut(namespace) {
                list.retain(|entry| entry.id != record_id);
            }
        }
    }
    notify_changed(app, namespace);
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickClipboardItem {
    pub id: String,
    pub kind: String,
    pub text: Option<String>,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub bytes: Option<u64>,
    pub created_at: u64,
    pub pinned: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardHistorySnapshot {
    pub recording: bool,
    pub total_count: usize,
    pub pinned_count: usize,
    pub items: Vec<QuickClipboardItem>,
}

const CLIPBOARD_PINS_FILE: &str = "clipboard-pins.json";

pub(crate) fn load_pinned_fingerprints(app: &AppHandle) -> Result<BTreeSet<String>, String> {
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(cache) = state.1.lock() {
            if let Some(cached) = cache.pinned_fps.as_ref() {
                return Ok(cached.clone());
            }
        }
    }
    let path = data_path(app, CLIPBOARD_PINS_FILE)?;
    let loaded = match fs::symlink_metadata(&path) {
        Ok(_) => read_json(&path, MAX_METADATA_BYTES)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => BTreeSet::new(),
        Err(error) => return Err(friendly(error)),
    };
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(mut cache) = state.1.lock() {
            cache.pinned_fps = Some(loaded.clone());
        }
    }
    Ok(loaded)
}

fn save_pinned_fingerprints(app: &AppHandle, pins: &BTreeSet<String>) -> Result<(), String> {
    let path = data_path(app, CLIPBOARD_PINS_FILE)?;
    save_json(&path, pins, MAX_METADATA_BYTES)?;
    if let Some(state) = app.try_state::<RecordStore>() {
        if let Ok(mut cache) = state.1.lock() {
            cache.pinned_fps = Some(pins.clone());
        }
    }
    Ok(())
}

fn collect_clipboard_items(
    app: &AppHandle,
    q: &str,
    kind_filter: Option<&str>,
    cap: usize,
) -> (usize, usize, Vec<QuickClipboardItem>) {
    let records = match list_records(app, CLIPBOARD_NAMESPACE) {
        Ok(list) => list,
        Err(_) => return (0, 0, Vec::new()),
    };
    let pinned_fps = load_pinned_fingerprints(app).unwrap_or_default();
    let mut total_count = 0usize;
    let mut pinned_count = 0usize;
    let mut items = Vec::new();
    for rec in records {
        let Some(obj) = rec.metadata.as_object() else {
            continue;
        };
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or_default();
        let fp = obj.get("fingerprint").and_then(Value::as_str);
        let is_pinned = fp.is_some_and(|f| pinned_fps.contains(f));
        if kind == "clipboard.text" {
            let Some(text) = obj.get("text").and_then(Value::as_str) else {
                continue;
            };
            total_count += 1;
            if is_pinned {
                pinned_count += 1;
            }
            if kind_filter.is_some_and(|k| match k {
                "all" => false,
                "pinned" => !is_pinned,
                "text" => false,
                _ => true,
            }) {
                continue;
            }
            if !q.is_empty() && !text.to_lowercase().contains(q) {
                continue;
            }
            items.push(QuickClipboardItem {
                id: rec.id,
                kind: "text".into(),
                text: Some(text.chars().take(32_000).collect()),
                width: None,
                height: None,
                bytes: Some(text.len() as u64),
                created_at: rec.created_at,
                pinned: is_pinned,
            });
        } else if kind == "clipboard.image" {
            let width = obj.get("width").and_then(Value::as_u64);
            let height = obj.get("height").and_then(Value::as_u64);
            let bytes = obj.get("bytes").and_then(Value::as_u64);
            total_count += 1;
            if is_pinned {
                pinned_count += 1;
            }
            if kind_filter.is_some_and(|k| match k {
                "all" => false,
                "pinned" => !is_pinned,
                "image" => false,
                _ => true,
            }) {
                continue;
            }
            if !q.is_empty() && !"图片 image screenshot 截图 png".contains(q) {
                continue;
            }
            items.push(QuickClipboardItem {
                id: rec.id,
                kind: "image".into(),
                text: None,
                width,
                height,
                bytes,
                created_at: rec.created_at,
                pinned: is_pinned,
            });
        }
    }
    items.sort_by(|a, b| b.pinned.cmp(&a.pinned).then_with(|| b.created_at.cmp(&a.created_at)));
    items.truncate(cap);
    (total_count, pinned_count, items)
}

fn normalize_clipboard_query(raw: &str) -> String {
    let trimmed = raw.trim().to_lowercase();
    for prefix in ["clipboard", "clip", "剪贴板", "粘贴板", "粘贴", "copy"] {
        if trimmed == prefix {
            return String::new();
        }
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if rest.starts_with(char::is_whitespace) || rest.starts_with(':') || rest.starts_with('/') {
                return rest.trim_start_matches(|c: char| c.is_whitespace() || c == ':' || c == '/').to_string();
            }
        }
    }
    trimmed
}

#[tauri::command]
pub async fn quick_list_clipboard(
    window: WebviewWindow,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<QuickClipboardItem>, String> {
    ensure_host_window(&window)?;
    let q = normalize_clipboard_query(&query.unwrap_or_default());
    let cap = limit.unwrap_or(18).clamp(1, 100);
    store_job(window.app_handle().clone(), move |app| {
        let (_, _, mut items) = collect_clipboard_items(app, &q, None, cap);
        // Always surface current live system clipboard text at the top if not already present
        // (covers text copied before Keyline launched or while history capture is paused).
        let live = crate::system_clipboard::read_preview();
        if live.kind == "text" {
            if let Some(live_text) = live.text.filter(|t| !t.trim().is_empty()) {
                let matches_query = q.is_empty() || live_text.to_lowercase().contains(&q);
                let already_top = items
                    .first()
                    .and_then(|item| item.text.as_deref())
                    .is_some_and(|existing| existing == live_text);
                if matches_query && !already_top {
                    let now_ms = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    let bytes = live_text.len() as u64;
                    items.insert(
                        0,
                        QuickClipboardItem {
                            id: "__live_clipboard__".into(),
                            kind: "text".into(),
                            text: Some(live_text),
                            width: None,
                            height: None,
                            bytes: Some(bytes),
                            created_at: now_ms,
                            pinned: false,
                        },
                    );
                    items.truncate(cap);
                }
            }
        }
        Ok(items)
    })
    .await
}

#[tauri::command]
pub async fn clipboard_history_list(
    window: WebviewWindow,
    query: Option<String>,
    kind: Option<String>,
    limit: Option<usize>,
) -> Result<ClipboardHistorySnapshot, String> {
    ensure_host_window(&window)?;
    let q = query.unwrap_or_default().trim().to_lowercase();
    let kind_filter = kind.map(|s| s.trim().to_lowercase());
    let cap = limit.unwrap_or(100).clamp(1, 200);
    store_job(window.app_handle().clone(), move |app| {
        let recording = crate::system_clipboard::is_capture_enabled(app)?;
        let (total_count, pinned_count, items) =
            collect_clipboard_items(app, &q, kind_filter.as_deref(), cap);
        Ok(ClipboardHistorySnapshot {
            recording,
            total_count,
            pinned_count,
            items,
        })
    })
    .await
}

#[tauri::command]
pub async fn quick_read_clipboard_image(
    window: WebviewWindow,
    record_id: String,
) -> Result<String, String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        let bytes = records_for(app, CLIPBOARD_NAMESPACE)?.read(&record_id, "png")?;
        Ok(STANDARD.encode(&bytes))
    })
    .await
}

#[tauri::command]
pub async fn clipboard_history_copy(
    window: WebviewWindow,
    record_id: String,
) -> Result<String, String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        let store = records_for(app, CLIPBOARD_NAMESPACE)?;
        let record = store.get(&record_id)?;
        let kind = record
            .metadata
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if kind == "clipboard.text" {
            let text = record
                .metadata
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    crate::i18n::tr(
                        "该记录没有可复制的文本。",
                        "This record has no copyable text.",
                    )
                })?;
            app.clipboard()
                .write_text(text.to_owned())
                .map_err(friendly)?;
            crate::system_clipboard::ignore_text_write(app, CLIPBOARD_NAMESPACE, text);
            return Ok("text".into());
        }
        if kind == "clipboard.image" {
            let png = store.read(&record_id, "png")?;
            let decoded = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
                .map_err(|_| {
                    crate::i18n::tr(
                        "无法解码剪贴板图片。",
                        "Unable to decode clipboard image.",
                    )
                    .to_owned()
                })?
                .into_rgba8();
            let (width, height) = decoded.dimensions();
            let tauri_img = tauri::image::Image::new_owned(decoded.as_raw().to_vec(), width, height);
            app.clipboard().write_image(&tauri_img).map_err(friendly)?;
            crate::system_clipboard::ignore_image_write(app, CLIPBOARD_NAMESPACE, &decoded);
            return Ok("image".into());
        }
        Err(crate::i18n::tr(
            "不支持复制此类型的剪贴板记录。",
            "Copying this clipboard record type is not supported.",
        )
        .into())
    })
    .await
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPasteResult {
    pub kind: String,
    pub pasted: bool,
}

#[tauri::command]
pub async fn clipboard_history_toggle_pin(
    window: WebviewWindow,
    record_id: String,
) -> Result<bool, String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        let store = records_for(app, CLIPBOARD_NAMESPACE)?;
        let record = store.get(&record_id)?;
        let fp = record
            .metadata
            .get("fingerprint")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                crate::i18n::tr("该记录不支持置顶。", "Pinning is not supported for this record.")
            })?
            .to_owned();
        let mut pins = load_pinned_fingerprints(app)?;
        let now_pinned = if pins.contains(&fp) {
            pins.remove(&fp);
            false
        } else {
            pins.insert(fp);
            true
        };
        save_pinned_fingerprints(app, &pins)?;
        notify_changed(app, CLIPBOARD_NAMESPACE);
        Ok(now_pinned)
    })
    .await
}

#[tauri::command]
pub async fn clipboard_history_paste(
    window: WebviewWindow,
    record_id: String,
) -> Result<ClipboardPasteResult, String> {
    ensure_host_window(&window)?;
    let kind = clipboard_history_copy(window.clone(), record_id).await?;
    let app = window.app_handle().clone();
    let is_pinned_win = is_pinned_label(window.label());
    let pasted = crate::launcher::paste_into_previous_focus(&app, is_pinned_win.then_some(window)).await;
    Ok(ClipboardPasteResult { kind, pasted })
}

#[tauri::command]
pub async fn clipboard_history_delete(
    window: WebviewWindow,
    record_id: String,
) -> Result<(), String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        let store = records_for(app, CLIPBOARD_NAMESPACE)?;
        if let Ok(record) = store.get(&record_id) {
            if let Some(fp) = record.metadata.get("fingerprint").and_then(Value::as_str) {
                if let Ok(mut pins) = load_pinned_fingerprints(app) {
                    if pins.remove(fp) {
                        let _ = save_pinned_fingerprints(app, &pins);
                    }
                }
            }
        }
        delete_record(app, CLIPBOARD_NAMESPACE, &record_id)
    })
    .await
}

#[tauri::command]
pub async fn clipboard_history_clear(window: WebviewWindow) -> Result<usize, String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        let store = records_for(app, CLIPBOARD_NAMESPACE)?;
        let pins = load_pinned_fingerprints(app).unwrap_or_default();
        let all = list_records(app, CLIPBOARD_NAMESPACE)?;
        let mut deleted_ids = BTreeSet::new();
        for rec in all {
            let is_pinned = rec
                .metadata
                .get("fingerprint")
                .and_then(Value::as_str)
                .is_some_and(|fp| pins.contains(fp));
            if is_pinned {
                continue;
            }
            store.delete(&rec.id)?;
            deleted_ids.insert(rec.id);
        }
        let count = deleted_ids.len();
        if count > 0 {
            if let Some(state) = app.try_state::<RecordStore>() {
                if let Ok(mut cache) = state.1.lock() {
                    if let Some(list) = cache.records_by_ns.get_mut(CLIPBOARD_NAMESPACE) {
                        list.retain(|entry| !deleted_ids.contains(&entry.id));
                    }
                }
            }
            notify_changed(app, CLIPBOARD_NAMESPACE);
        }
        Ok(count)
    })
    .await
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn imports_original_time_and_attachment_and_preserves_existing_record_on_retry() {
        let directory = tempfile::tempdir().unwrap();
        let records = Records::new(directory.path());
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[0, 0, 0, 255])
            .unwrap();
        let mut record = Record {
            id: "bb239fb2-96f5-4212-99d5-a631e46a19dd".into(),
            created_at: 1_700_000_000_000,
            metadata: json!({"kind": "clipboard.image", "width": 1, "height": 1}),
        };
        assert!(records
            .import(&record, &[("png", &png), ("png", &png)])
            .is_err());
        assert!(records.list().unwrap().is_empty());
        assert!(records
            .directory(PENDING)
            .unwrap()
            .unwrap()
            .read_dir()
            .unwrap()
            .next()
            .is_none());
        assert!(records.import(&record, &[("png", &png)]).unwrap());
        record.created_at += 1;
        record.metadata = json!({"kind": "changed"});
        assert!(!records.import(&record, &[("png", b"replacement")]).unwrap());

        let entries = records.list().unwrap();
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn normalizes_clip_trigger_prefixes() {
        assert_eq!(normalize_clipboard_query("clip"), "");
        assert_eq!(normalize_clipboard_query("CLIPBOARD"), "");
        assert_eq!(normalize_clipboard_query("剪贴板"), "");
        assert_eq!(normalize_clipboard_query("clip error 429"), "error 429");
        assert_eq!(normalize_clipboard_query("clip:hello"), "hello");
        assert_eq!(normalize_clipboard_query("剪贴板 会议纪要"), "会议纪要");
        assert_eq!(normalize_clipboard_query("regular query"), "regular query");
    }
}
