use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use uuid::Uuid;

use crate::launcher::pinned::is_pinned_label;

pub(crate) const CLIPBOARD_NAMESPACE: &str = "keyline.clipboard-history";
pub(crate) const NOTES_NAMESPACE: &str = "keyline.snippets";

const MAX_BLOB_BYTES: usize = 96 * 1024 * 1024;
const MAX_METADATA_BYTES: u64 = 512 * 1024;
const DESCRIPTOR_FILE_LIMIT: u64 = MAX_METADATA_BYTES + 1024;
const MAX_PENDING_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const DESCRIPTOR: &str = "record.json";
const PENDING: &str = "pending";
const COMMITTED: &str = "committed";
pub(crate) const CLIPBOARD_CHANGED_EVENT: &str = "clipboard-history-changed";

#[derive(Default)]
pub(crate) struct RecordStore(pub(crate) Mutex<()>);

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub(crate) id: String,
    pub(crate) created_at: u64,
    pub(crate) metadata: Value,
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
        return Err("存储内容超出上限。".into());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(friendly)?;
    }
    let parent = path.parent().ok_or("无效的存储路径。")?;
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
        Ok(_) => Err("本地记录目录无效。".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(friendly(error)),
    }
}

fn ensure_directory(path: PathBuf) -> Result<PathBuf, String> {
    match fs::create_dir(&path) {
        Ok(()) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            existing_directory(path)?.ok_or_else(|| "本地记录目录不存在。".into())
        }
        Err(error) => Err(friendly(error)),
    }
}

fn namespace_directory(app: &AppHandle, namespace: &str) -> Result<PathBuf, String> {
    if !matches!(namespace, CLIPBOARD_NAMESPACE | NOTES_NAMESPACE) {
        return Err("不支持的本地记录命名空间。".into());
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
            return Err("记录 ID 无效。".into());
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

    fn create(&self, metadata: Value, attachments: &[(&str, &[u8])]) -> Result<String, String> {
        self.stage_and_publish(attachments, |id| {
            self.commit(id, metadata)?;
            Ok(id.to_owned())
        })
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
                    return Err("记录附件键不能重复。".into());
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
            return Err("记录附件键无效。".into());
        }
        Ok(directory.join(format!("blob-{:x}", Sha256::digest(key.as_bytes()))))
    }

    fn write(&self, id: &str, key: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX_BLOB_BYTES {
            return Err("记录附件大小不能超过 96 MiB。".into());
        }
        let directory = self.location(id, PENDING)?.ok_or("记录暂存不存在。")?;
        let path = Self::blob_file(&directory, key)?;
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(friendly)?;
        file.write_all(bytes).map_err(friendly)?;
        file.as_file().sync_all().map_err(friendly)?;
        file.persist(path).map_err(friendly)?;
        Ok(())
    }

    fn commit(&self, id: &str, metadata: Value) -> Result<(), String> {
        validate_metadata(&metadata)?;
        if let Some(published) = self.location(id, COMMITTED)? {
            let record = Self::read_descriptor(&published, id)?;
            return if record.metadata == metadata {
                Ok(())
            } else {
                Err("记录已发布。".into())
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
        self.publish(id, &record)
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
        let directory = self.location(staging_id, PENDING)?.ok_or("记录暂存不存在。")?;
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
            return Err("记录 ID 与目录不匹配。".into());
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
        records.sort_unstable_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        Ok(records)
    }

    fn get(&self, id: &str) -> Result<Record, String> {
        let directory = self.location(id, COMMITTED)?.ok_or("找不到记录。")?;
        Self::read_descriptor(&directory, id)
    }

    fn read(&self, id: &str, key: &str) -> Result<Vec<u8>, String> {
        let directory = self.location(id, COMMITTED)?.ok_or("找不到记录。")?;
        let path = Self::blob_file(&directory, key)?;
        let metadata = fs::symlink_metadata(&path).map_err(friendly)?;
        if !metadata.is_file() || is_link(&metadata) || metadata.len() > MAX_BLOB_BYTES as u64 {
            return Err("记录附件的类型或大小无效。".into());
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        File::open(path)
            .and_then(|file| file.take(MAX_BLOB_BYTES as u64 + 1).read_to_end(&mut bytes))
            .map_err(friendly)?;
        if bytes.len() > MAX_BLOB_BYTES {
            return Err("记录附件大小不能超过 96 MiB。".into());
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
        return Err("记录元数据大小不能超过 512 KiB。".into());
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
    let id = records_for(app, namespace)?.create(metadata, attachments)?;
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
        notify_changed(app, namespace);
    }
    Ok(())
}

pub(crate) fn list_records(app: &AppHandle, namespace: &str) -> Result<Vec<Record>, String> {
    records_for(app, namespace)?.list()
}

pub(crate) fn delete_record(
    app: &AppHandle,
    namespace: &str,
    record_id: &str,
) -> Result<(), String> {
    records_for(app, namespace)?.delete(record_id)?;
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
        Err("当前窗口无权访问此接口。".into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteImageInput {
    pub name: String,
    pub mime: String,
    pub base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickSavedNoteResult {
    pub record_id: String,
    pub uid: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteSummary {
    pub id: String,
    pub uid: String,
    pub title: String,
    pub text: String,
    pub tags: Vec<String>,
    pub updated_at: u64,
    pub created_at: u64,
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardHistorySnapshot {
    pub recording: bool,
    pub total_count: usize,
    pub items: Vec<QuickClipboardItem>,
}

#[tauri::command]
pub async fn quick_save_note(
    window: WebviewWindow,
    title: Option<String>,
    text: String,
    tags: Option<Vec<String>>,
    image: Option<QuickNoteImageInput>,
) -> Result<QuickSavedNoteResult, String> {
    ensure_host_window(&window)?;
    let clean_text = text.trim().to_owned();
    if clean_text.is_empty() && image.is_none() {
        return Err("笔记内容不能为空。".into());
    }
    let clean_title = title
        .map(|s| s.trim().chars().take(120).collect::<String>())
        .filter(|s| !s.is_empty());
    let clean_tags: Vec<String> = tags
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.trim().trim_start_matches('#').to_owned())
        .filter(|t| !t.is_empty() && t.len() <= 48)
        .take(8)
        .collect();
    let decoded_image: Option<(String, String, Vec<u8>)> = if let Some(img) = image {
        let bytes = STANDARD
            .decode(img.base64.trim())
            .map_err(|_| "图片数据无效。".to_owned())?;
        if bytes.is_empty() || bytes.len() > 16 * 1024 * 1024 {
            return Err("图片超过 16 MB 上限。".into());
        }
        let mime = if img.mime.starts_with("image/") {
            img.mime
        } else {
            "image/png".to_owned()
        };
        let name = if img.name.trim().is_empty() {
            "screenshot.png".to_owned()
        } else {
            img.name.trim().chars().take(120).collect()
        };
        Some((name, mime, bytes))
    } else {
        None
    };

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let uid = Uuid::new_v4().to_string();

    store_job(window.app_handle().clone(), move |app| {
        let mut attachments_meta = Vec::new();
        let mut blobs: Vec<(&str, &[u8])> = Vec::new();
        if let Some((ref name, ref mime, ref bytes)) = decoded_image {
            attachments_meta.push(json!({
                "key": "img1",
                "name": name,
                "type": mime,
            }));
            blobs.push(("img1", bytes.as_slice()));
        }
        let mut meta = json!({
            "kind": "note",
            "uid": uid,
            "text": clean_text,
            "tags": clean_tags,
            "revision": 1,
            "createdAt": now_ms,
            "updatedAt": now_ms,
        });
        if let Some(title) = clean_title {
            meta["title"] = json!(title);
        }
        if !attachments_meta.is_empty() {
            meta["attachments"] = json!(attachments_meta);
        }
        let record_id = create_record(app, NOTES_NAMESPACE, meta, &blobs)?;
        Ok(QuickSavedNoteResult { record_id, uid })
    })
    .await
}

#[tauri::command]
pub async fn quick_list_notes(
    window: WebviewWindow,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<QuickNoteSummary>, String> {
    ensure_host_window(&window)?;
    let q = query.unwrap_or_default().trim().to_lowercase();
    let cap = limit.unwrap_or(18).clamp(1, 50);
    store_job(window.app_handle().clone(), move |app| {
        let records = match list_records(app, NOTES_NAMESPACE) {
            Ok(list) => list,
            Err(_) => return Ok(Vec::new()),
        };
        let mut latest: BTreeMap<String, (u64, QuickNoteSummary)> = BTreeMap::new();
        for rec in records {
            let Some(obj) = rec.metadata.as_object() else {
                continue;
            };
            if obj.get("kind").and_then(Value::as_str) != Some("note") {
                continue;
            }
            let uid = obj
                .get("uid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&rec.id)
                .to_owned();
            let revision = obj.get("revision").and_then(Value::as_u64).unwrap_or(1);
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let title = obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    text.lines()
                        .find(|line| !line.trim().is_empty())
                        .unwrap_or("无标题笔记")
                        .trim()
                        .chars()
                        .take(48)
                        .collect()
                });
            let tags: Vec<String> = obj
                .get("tags")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let updated_at = obj
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(rec.created_at);
            let created_at = obj
                .get("createdAt")
                .and_then(Value::as_u64)
                .unwrap_or(rec.created_at);
            let candidate = QuickNoteSummary {
                id: rec.id,
                uid: uid.clone(),
                title,
                text,
                tags,
                updated_at,
                created_at,
            };
            match latest.get(&uid) {
                Some((prev_rev, prev_note))
                    if revision < *prev_rev
                        || (revision == *prev_rev && candidate.updated_at <= prev_note.updated_at) =>
                {
                    continue;
                }
                _ => {
                    latest.insert(uid, (revision, candidate));
                }
            }
        }
        let mut notes: Vec<QuickNoteSummary> = latest
            .into_values()
            .map(|(_, note)| note)
            .filter(|note| {
                if q.is_empty() {
                    return true;
                }
                note.title.to_lowercase().contains(&q)
                    || note.text.to_lowercase().contains(&q)
                    || note.tags.iter().any(|t| t.to_lowercase().contains(&q))
            })
            .collect();
        notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        notes.truncate(cap);
        Ok(notes)
    })
    .await
}

fn collect_clipboard_items(
    app: &AppHandle,
    q: &str,
    kind_filter: Option<&str>,
    cap: usize,
) -> (usize, Vec<QuickClipboardItem>) {
    let records = match list_records(app, CLIPBOARD_NAMESPACE) {
        Ok(list) => list,
        Err(_) => return (0, Vec::new()),
    };
    let mut total_count = 0usize;
    let mut items = Vec::new();
    for rec in records {
        let Some(obj) = rec.metadata.as_object() else {
            continue;
        };
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or_default();
        if kind == "clipboard.text" {
            let Some(text) = obj.get("text").and_then(Value::as_str) else {
                continue;
            };
            total_count += 1;
            if kind_filter.is_some_and(|k| k != "all" && k != "text") {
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
            });
        } else if kind == "clipboard.image" {
            let width = obj.get("width").and_then(Value::as_u64);
            let height = obj.get("height").and_then(Value::as_u64);
            let bytes = obj.get("bytes").and_then(Value::as_u64);
            total_count += 1;
            if kind_filter.is_some_and(|k| k != "all" && k != "image") {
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
            });
        }
    }
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    items.truncate(cap);
    (total_count, items)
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
        let (_, mut items) = collect_clipboard_items(app, &q, None, cap);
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
        let (total_count, items) = collect_clipboard_items(app, &q, kind_filter.as_deref(), cap);
        Ok(ClipboardHistorySnapshot {
            recording,
            total_count,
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
                .ok_or("该记录没有可复制的文本。")?;
            app.clipboard()
                .write_text(text.to_owned())
                .map_err(friendly)?;
            crate::system_clipboard::ignore_text_write(app, CLIPBOARD_NAMESPACE, text);
            return Ok("text".into());
        }
        if kind == "clipboard.image" {
            let png = store.read(&record_id, "png")?;
            let decoded = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
                .map_err(|_| "无法解码剪贴板图片。".to_owned())?
                .into_rgba8();
            let (width, height) = decoded.dimensions();
            let tauri_img = tauri::image::Image::new_owned(decoded.as_raw().to_vec(), width, height);
            app.clipboard().write_image(&tauri_img).map_err(friendly)?;
            crate::system_clipboard::ignore_image_write(app, CLIPBOARD_NAMESPACE, &decoded);
            return Ok("image".into());
        }
        Err("不支持复制此类型的剪贴板记录。".into())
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
        .map_err(|_| "图片数据无效。".to_owned())?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = image::load_from_memory(&png)
            .map_err(|_| "无法解析图片。".to_owned())?
            .into_rgba8();
        let (width, height) = decoded.dimensions();
        let tauri_img = tauri::image::Image::new_owned(decoded.as_raw().to_vec(), width, height);
        app.clipboard().write_image(&tauri_img).map_err(friendly)?;
        Ok(())
    })
    .await
    .map_err(friendly)?
}

#[tauri::command]
pub async fn clipboard_history_delete(
    window: WebviewWindow,
    record_id: String,
) -> Result<(), String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        delete_record(app, CLIPBOARD_NAMESPACE, &record_id)
    })
    .await
}

#[tauri::command]
pub async fn clipboard_history_clear(window: WebviewWindow) -> Result<usize, String> {
    ensure_host_window(&window)?;
    store_job(window.app_handle().clone(), move |app| {
        let store = records_for(app, CLIPBOARD_NAMESPACE)?;
        let all = store.list()?;
        let count = all.len();
        for rec in all {
            store.delete(&rec.id)?;
        }
        if count > 0 {
            notify_changed(app, CLIPBOARD_NAMESPACE);
        }
        Ok(count)
    })
    .await
}

#[cfg(test)]
mod tests {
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
