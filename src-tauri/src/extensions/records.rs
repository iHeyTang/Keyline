use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{
    http::HeaderMap,
    ipc::{InvokeBody, Request, Response},
    AppHandle, Emitter, Manager, WebviewWindow,
};
use uuid::Uuid;

use super::{
    check_tool_capability, extension_job, friendly, is_link, packages, read_json,
    save_json, storage_revision, Storage, ToolCapability,
};

const MAX_BLOB_BYTES: usize = 96 * 1024 * 1024;
const MAX_METADATA_BYTES: u64 = 512 * 1024;
const DESCRIPTOR_FILE_LIMIT: u64 = MAX_METADATA_BYTES + 1024;
const MAX_PENDING_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const DESCRIPTOR: &str = "record.json";
const PENDING: &str = "pending";
const COMMITTED: &str = "committed";
const RECORDS_CHANGED: &str = "extension-records-changed";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub(crate) id: String,
    pub(crate) created_at: u64,
    pub(crate) metadata: Value,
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
        Ok(_) => Err("扩展记录目录无效。".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(friendly(error)),
    }
}

fn ensure_directory(path: PathBuf) -> Result<PathBuf, String> {
    match fs::create_dir(&path) {
        Ok(()) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            existing_directory(path)?.ok_or_else(|| "扩展记录目录不存在。".into())
        }
        Err(error) => Err(friendly(error)),
    }
}

struct Records {
    root: PathBuf,
}

impl Records {
    fn new(extension: &Path) -> Self {
        Self {
            // Lives beside the install manifest. View snapshots contain only extension assets.
            root: extension.join(".records"),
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
            return Err("扩展记录 ID 无效。".into());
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
                    return Err("扩展记录附件键不能重复。".into());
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
            return Err("扩展记录附件键无效。".into());
        }
        // Hashing gives distinct Windows file names even when two keys differ only in case.
        Ok(directory.join(format!("blob-{:x}", Sha256::digest(key.as_bytes()))))
    }

    fn write(&self, id: &str, key: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX_BLOB_BYTES {
            return Err("扩展记录附件大小不能超过 96 MiB。".into());
        }
        let directory = self.location(id, PENDING)?.ok_or("扩展记录暂存不存在。")?;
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
                Err("扩展记录已发布。".into())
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
        let directory = self
            .location(staging_id, PENDING)?
            .ok_or("扩展记录暂存不存在。")?;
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
            return Err("扩展记录 ID 与目录不匹配。".into());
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
            records.push(Self::read_descriptor(&directory, id)?);
        }
        records.sort_unstable_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        Ok(records)
    }

    fn read(&self, id: &str, key: &str) -> Result<Vec<u8>, String> {
        let directory = self.location(id, COMMITTED)?.ok_or("找不到扩展记录。")?;
        let path = Self::blob_file(&directory, key)?;
        let metadata = fs::symlink_metadata(&path).map_err(friendly)?;
        if !metadata.is_file() || is_link(&metadata) || metadata.len() > MAX_BLOB_BYTES as u64 {
            return Err("扩展记录附件的类型或大小无效。".into());
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        File::open(path)
            .and_then(|file| file.take(MAX_BLOB_BYTES as u64 + 1).read_to_end(&mut bytes))
            .map_err(friendly)?;
        if bytes.len() > MAX_BLOB_BYTES {
            return Err("扩展记录附件大小不能超过 96 MiB。".into());
        }
        Ok(bytes)
    }

    fn delete(&self, id: &str) -> Result<(), String> {
        if let Some(directory) = self.location(id, COMMITTED)? {
            let trash = tempfile::Builder::new()
                .prefix("trash-")
                .tempdir_in(self.ensure_directory(PENDING)?)
                .map_err(friendly)?;
            // Stage deletion as a rename so a filesystem error cannot expose a partial record.
            fs::rename(directory, trash.path().join("record")).map_err(friendly)?;
            trash.close().map_err(friendly)?;
        }
        Ok(())
    }
}

fn validate_metadata(metadata: &Value) -> Result<(), String> {
    if serde_json::to_vec(metadata).map_err(friendly)?.len() as u64 > MAX_METADATA_BYTES {
        return Err("扩展记录元数据大小不能超过 512 KiB。".into());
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

fn ensure_panel(window: &WebviewWindow, extension_id: &str) -> Result<(), String> {
    if !super::allows_extension(window, extension_id) {
        return Err("当前窗口无法访问扩展记录。".into());
    }
    Ok(())
}

fn request_header(
    headers: &HeaderMap,
    name: &str,
    validate: impl FnOnce(&str) -> bool,
) -> Result<String, String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .filter(|value| validate(value))
        .map(str::to_owned)
        .ok_or_else(|| "扩展记录附件请求无效。".into())
}

fn authorized_records(app: &AppHandle, extension_id: &str) -> Result<Records, String> {
    check_tool_capability(app, extension_id, ToolCapability::Records)?;
    let directory =
        packages::installed_location(app, extension_id)?.ok_or("找不到已安装的扩展。")?;
    Ok(Records::new(&directory))
}

fn package_records(
    app: &AppHandle,
    package: &packages::PackageManifest,
) -> Result<Option<Records>, String> {
    if !package.has_capability(ToolCapability::Records) {
        return Ok(None);
    }
    Ok(packages::installed_location(app, &package.id)?.map(|directory| Records::new(&directory)))
}

pub(super) fn managed_record_count(
    app: &AppHandle,
    package: &packages::PackageManifest,
) -> Result<usize, String> {
    let Some(records) = package_records(app, package)? else {
        return Ok(0);
    };
    let Some(directory) = records.directory(COMMITTED)? else {
        return Ok(0);
    };
    Ok(fs::read_dir(directory)
        .map_err(friendly)?
        .filter_map(Result::ok)
        .filter(|entry| {
            entry.file_name().to_str().is_some_and(valid_record_id)
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
        })
        .count())
}

pub(super) fn managed_entries(
    app: &AppHandle,
    extension_id: &str,
) -> Result<Option<Storage>, String> {
    let Some(package) = packages::get(app, extension_id)? else {
        return Ok(None);
    };
    let Some(records) = package_records(app, &package)? else {
        return Ok(Some(Storage::new()));
    };
    let entries = records
        .list()?
        .into_iter()
        .map(|record| (record.id, record.metadata))
        .collect();
    Ok(Some(entries))
}

// Management can remove data for disabled extensions. The window and store lock
// are checked by the command that dispatches both native and Raycast deletion.
pub(crate) fn delete_managed_entries(
    app: &AppHandle,
    extension_id: &str,
    keys: Option<&[String]>,
    revision: &str,
) -> Result<bool, String> {
    let Some(package) = packages::get(app, extension_id)? else {
        return Ok(false);
    };
    let Some(records) = package_records(app, &package)? else {
        return Ok(true);
    };
    let entries: Storage = records
        .list()?
        .into_iter()
        .map(|record| (record.id, record.metadata))
        .collect();
    if storage_revision(&entries)? != revision {
        return Err("扩展数据已更新，请重新查看后再删除。".into());
    }
    let selected = keys.map(|keys| keys.iter().collect::<BTreeSet<_>>());
    let mut changed = false;
    let result = (|| -> Result<(), String> {
        for key in entries
            .keys()
            .filter(|key| selected.as_ref().is_none_or(|keys| keys.contains(*key)))
        {
            records.delete(key)?;
            changed = true;
        }
        Ok(())
    })();
    if changed {
        notify_changed(app, extension_id);
    }
    result.map(|()| true)
}

fn notify_changed(app: &AppHandle, extension_id: &str) {
    let _ = app.emit(RECORDS_CHANGED, extension_id);
}

// These methods share the extension store lock with view requests and package changes.
// Background callers already hold that lock when publishing a batch.
pub(crate) fn create_record(
    app: &AppHandle,
    extension_id: &str,
    metadata: Value,
    attachments: &[(&str, &[u8])],
) -> Result<String, String> {
    let id = authorized_records(app, extension_id)?.create(metadata, attachments)?;
    notify_changed(app, extension_id);
    Ok(id)
}

pub(crate) fn import_record(
    app: &AppHandle,
    extension_id: &str,
    record: Record,
    attachments: &[(&str, &[u8])],
) -> Result<(), String> {
    if authorized_records(app, extension_id)?.import(&record, attachments)? {
        notify_changed(app, extension_id);
    }
    Ok(())
}

pub(crate) fn list_records(app: &AppHandle, extension_id: &str) -> Result<Vec<Record>, String> {
    authorized_records(app, extension_id)?.list()
}

pub(crate) fn delete_record(
    app: &AppHandle,
    extension_id: &str,
    record_id: &str,
) -> Result<(), String> {
    authorized_records(app, extension_id)?.delete(record_id)?;
    notify_changed(app, extension_id);
    Ok(())
}

async fn record_job<T, F>(app: AppHandle, extension_id: String, action: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Records) -> Result<T, String> + Send + 'static,
{
    extension_job(app, move |app| {
        action(authorized_records(app, &extension_id)?)
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_begin(
    window: WebviewWindow,
    extension_id: String,
) -> Result<String, String> {
    ensure_panel(&window, &extension_id)?;
    record_job(window.app_handle().clone(), extension_id, |records| {
        records.begin()
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_write(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("扩展记录需要二进制附件内容。".into());
    };
    if bytes.len() > MAX_BLOB_BYTES {
        return Err("扩展记录附件大小不能超过 96 MiB。".into());
    }
    let headers = request.headers();
    let extension_id = request_header(headers, "keyline-extension-id", packages::valid_id)?;
    ensure_panel(&window, &extension_id)?;
    let id = request_header(headers, "keyline-record-id", valid_record_id)?;
    let key = request_header(headers, "keyline-record-key", valid_blob_key)?;
    let bytes = bytes.clone();
    record_job(window.app_handle().clone(), extension_id, move |records| {
        records.write(&id, &key, &bytes)
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_commit(
    window: WebviewWindow,
    extension_id: String,
    record_id: String,
    metadata: Value,
) -> Result<(), String> {
    ensure_panel(&window, &extension_id)?;
    extension_job(window.app_handle().clone(), move |app| {
        authorized_records(app, &extension_id)?.commit(&record_id, metadata)?;
        notify_changed(app, &extension_id);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_abort(
    window: WebviewWindow,
    extension_id: String,
    record_id: String,
) -> Result<(), String> {
    ensure_panel(&window, &extension_id)?;
    record_job(window.app_handle().clone(), extension_id, move |records| {
        records.abort(&record_id)
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_list(
    window: WebviewWindow,
    extension_id: String,
) -> Result<Vec<Record>, String> {
    ensure_panel(&window, &extension_id)?;
    extension_job(window.app_handle().clone(), move |app| {
        list_records(app, &extension_id)
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_read(
    window: WebviewWindow,
    extension_id: String,
    record_id: String,
    key: String,
) -> Result<Response, String> {
    ensure_panel(&window, &extension_id)?;
    record_job(window.app_handle().clone(), extension_id, move |records| {
        records.read(&record_id, &key).map(Response::new)
    })
    .await
}

#[tauri::command]
pub async fn extension_view_record_delete(
    window: WebviewWindow,
    extension_id: String,
    record_id: String,
) -> Result<(), String> {
    ensure_panel(&window, &extension_id)?;
    extension_job(window.app_handle().clone(), move |app| {
        delete_record(app, &extension_id, &record_id)
    })
    .await
}

fn ensure_host_window(window: &WebviewWindow) -> Result<(), String> {
    if matches!(
        window.label(),
        "launcher"
            | "context"
            | crate::launcher::SCREENSHOT_WINDOW_LABEL
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
    ) {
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
    pub created_at: u64,
}

#[tauri::command]
pub async fn quick_save_note(
    window: WebviewWindow,
    title: Option<String>,
    text: String,
    tags: Option<Vec<String>>,
    image: Option<QuickNoteImageInput>,
) -> Result<QuickSavedNoteResult, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;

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

    extension_job(window.app_handle().clone(), move |app| {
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
            "attachments": attachments_meta,
            "revision": 1,
            "createdAt": now_ms,
        });
        if let Some(t) = clean_title {
            meta["title"] = json!(t);
        }
        let record_id = create_record(app, "keyline.snippets", meta, &blobs).map_err(|err| {
            if err.contains("扩展") || err.contains("未安装") || err.contains("停用") {
                "请先安装并启用「笔记」扩展后再存入笔记。".to_owned()
            } else {
                err
            }
        })?;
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
    use std::collections::HashMap;

    ensure_host_window(&window)?;
    let q = query.unwrap_or_default().trim().to_lowercase();
    let cap = limit.unwrap_or(24).clamp(1, 60);
    extension_job(window.app_handle().clone(), move |app| {
        let records = match list_records(app, "keyline.snippets") {
            Ok(list) => list,
            Err(_) => return Ok(Vec::new()),
        };
        let mut latest: HashMap<String, (u64, QuickNoteSummary)> = HashMap::new();
        for rec in records {
            let Some(obj) = rec.metadata.as_object() else {
                continue;
            };
            if obj.get("kind").and_then(Value::as_str) != Some("note") {
                continue;
            }
            let Some(uid) = obj
                .get("uid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(text) = obj.get("text").and_then(Value::as_str) else {
                continue;
            };
            let revision = obj.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let created_at = obj
                .get("createdAt")
                .and_then(Value::as_u64)
                .unwrap_or(rec.created_at);
            let title = obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    text.lines()
                        .find(|l| !l.trim().is_empty())
                        .map(|l| l.trim().chars().take(48).collect())
                        .unwrap_or_else(|| "图片笔记".to_owned())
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
            let candidate = QuickNoteSummary {
                id: rec.id,
                uid: uid.to_owned(),
                title,
                text: text.to_owned(),
                tags,
                updated_at: rec.created_at,
                created_at,
            };
            match latest.get(uid) {
                Some((prev_rev, prev_note))
                    if revision < *prev_rev
                        || (revision == *prev_rev && candidate.updated_at <= prev_note.updated_at) =>
                {
                    continue;
                }
                _ => {
                    latest.insert(uid.to_owned(), (revision, candidate));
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

#[tauri::command]
pub async fn quick_list_clipboard(
    window: WebviewWindow,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<QuickClipboardItem>, String> {
    ensure_host_window(&window)?;
    let q = query.unwrap_or_default().trim().to_lowercase();
    let cap = limit.unwrap_or(18).clamp(1, 50);
    extension_job(window.app_handle().clone(), move |app| {
        let records = match list_records(app, "keyline.clipboard-history") {
            Ok(list) => list,
            Err(_) => return Ok(Vec::new()),
        };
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
                if !q.is_empty() && !text.to_lowercase().contains(&q) {
                    continue;
                }
                items.push(QuickClipboardItem {
                    id: rec.id,
                    kind: "text".into(),
                    text: Some(text.chars().take(6_000).collect()),
                    width: None,
                    height: None,
                    created_at: rec.created_at,
                });
            } else if kind == "clipboard.image" {
                let width = obj.get("width").and_then(Value::as_u64);
                let height = obj.get("height").and_then(Value::as_u64);
                if !q.is_empty() && !"图片 image screenshot 截图".contains(&q) {
                    continue;
                }
                items.push(QuickClipboardItem {
                    id: rec.id,
                    kind: "image".into(),
                    text: None,
                    width,
                    height,
                    created_at: rec.created_at,
                });
            }
        }
        items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        items.truncate(cap);
        Ok(items)
    })
    .await
}

#[tauri::command]
pub async fn quick_read_clipboard_image(
    window: WebviewWindow,
    record_id: String,
) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    ensure_host_window(&window)?;
    record_job(
        window.app_handle().clone(),
        "keyline.clipboard-history".to_owned(),
        move |records| {
            let bytes = records.read(&record_id, "png")?;
            Ok(STANDARD.encode(&bytes))
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        assert_eq!(entries[0].id, record.id);
        assert_eq!(entries[0].created_at, 1_700_000_000_000);
        assert_eq!(entries[0].metadata["kind"], "clipboard.image");
        assert_eq!(records.read(&record.id, "png").unwrap(), png);
        record.id = "../other".into();
        assert!(records.import(&record, &[]).is_err());
    }

    #[test]
    fn assetless_records_keep_each_activation_and_clean_up_failed_staging() {
        let directory = tempfile::tempdir().unwrap();
        let records = Records::new(directory.path());
        let metadata = json!({"expression": "4 / 2", "result": "2"});
        records.create(metadata.clone(), &[]).unwrap();
        records.create(metadata.clone(), &[]).unwrap();
        assert!(records
            .create(json!("x".repeat(MAX_METADATA_BYTES as usize + 1)), &[])
            .is_err());
        let saved = records.list().unwrap();
        assert_eq!(saved.len(), 2);
        assert_ne!(saved[0].id, saved[1].id);
        assert!(saved.iter().all(|entry| entry.metadata == metadata));
        let pending = records.directory(PENDING).unwrap().unwrap();
        assert!(fs::read_dir(pending).unwrap().next().is_none());
    }

    #[test]
    fn keeps_pending_records_private_and_publishes_raw_bytes_atomically() {
        let directory = tempfile::tempdir().unwrap();
        let another = tempfile::tempdir().unwrap();
        let records = Records::new(directory.path());
        let isolated = Records::new(another.path());
        let id = records.begin().unwrap();
        assert!(valid_record_id(&id));
        let raw: Vec<u8> = (0..=255).collect();
        records.write(&id, "original", &raw).unwrap();
        records.write(&id, "Original", b"Raw").unwrap();
        assert!(records.list().unwrap().is_empty());
        assert!(records.read(&id, "original").is_err());
        assert!(isolated.write(&id, "original", &raw).is_err());
        records.delete(&id).unwrap();
        let metadata = json!({"name": "原图", "steps": ["裁剪"]});
        records.commit(&id, metadata.clone()).unwrap();
        records.commit(&id, metadata.clone()).unwrap();
        assert!(records.commit(&id, json!({"other": true})).is_err());
        assert!(records.write(&id, "original", &[]).is_err());
        records.abort(&id).unwrap();
        let loaded = Records::new(directory.path());
        let list = loaded.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, id);
        assert!(list[0].created_at > 0);
        assert_eq!(list[0].metadata, metadata);
        assert_eq!(loaded.read(&id, "original").unwrap(), raw);
        assert_eq!(loaded.read(&id, "Original").unwrap(), b"Raw");
        assert!(isolated.read(&id, "original").is_err());
        loaded.delete(&id).unwrap();
        loaded.delete(&id).unwrap();
        assert!(loaded.list().unwrap().is_empty());
        assert!(loaded.read(&id, "original").is_err());
    }

    #[test]
    fn validates_metadata_keys_and_expires_only_abandoned_staging() {
        let directory = tempfile::tempdir().unwrap();
        let records = Records::new(directory.path());
        let committed = records.begin().unwrap();
        records.commit(&committed, Value::Null).unwrap();
        let pending = records.begin().unwrap();
        for key in ["", "..", "ab/c", "a\\..", "你好", &"a".repeat(65)] {
            assert!(records.write(&pending, key, b"data").is_err());
        }
        assert!(records.write("../../../file", "ok", b"data").is_err());
        assert!(records
            .commit(&pending, json!("x".repeat(MAX_METADATA_BYTES as usize + 1)))
            .is_err());
        remove_expired_stages(
            &records.directory(PENDING).unwrap().unwrap(),
            SystemTime::now() + MAX_PENDING_AGE + Duration::from_secs(1),
        );
        assert!(records.location(&pending, PENDING).unwrap().is_none());
        assert_eq!(records.list().unwrap()[0].id, committed);
        let active = records.begin().unwrap();
        records.write(&active, "ok", b"data").unwrap();
        records.abort(&active).unwrap();
        assert!(records.location(&active, PENDING).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_in_storage_and_when_reading_blob_files() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let records = Records::new(directory.path());
        symlink(outside.path(), &records.root).unwrap();
        assert!(records.begin().is_err());
        assert!(records.list().is_err());
        fs::remove_file(&records.root).unwrap();
        let id = records.begin().unwrap();
        records.commit(&id, Value::Null).unwrap();
        let published = records.location(&id, COMMITTED).unwrap().unwrap();
        let target = outside.path().join("secret.bin");
        fs::write(&target, b"secret").unwrap();
        symlink(&target, Records::blob_file(&published, "outside").unwrap()).unwrap();
        assert!(records.read(&id, "outside").is_err());
        records.delete(&id).unwrap();
        assert_eq!(fs::read(target).unwrap(), b"secret");
    }
}
