use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};
use tauri::AppHandle;
use uuid::Uuid;

#[allow(dead_code)]
fn credential_error() -> &'static str {
    crate::i18n::tr(
        "无法访问系统凭据库，请确认已解锁并允许 Keyline 访问。",
        "Unable to access the system credential store. Make sure it is unlocked and Keyline is allowed to access it.",
    )
}
const MAX_SECRET_VALUE_BYTES: usize = 32 * 1024;
const MAX_TOOL_SECRET_KEYS: usize = 64;
const MAX_EPHEMERAL_SECRET_FIELDS: usize = 16;
const EPHEMERAL_SECRET_DIR_NAME: &str = "keyline-ephemeral-secrets";
pub(crate) const DEFAULT_EPHEMERAL_SECRET_TTL_SECS: u64 = 600;
pub(crate) const MIN_EPHEMERAL_SECRET_TTL_SECS: u64 = 60;
pub(crate) const MAX_EPHEMERAL_SECRET_TTL_SECS: u64 = 1800;

#[cfg(target_os = "macos")]
mod store {
    use super::credential_error;
    use security_framework::passwords;

    const ITEM_NOT_FOUND: i32 = -25300;

    pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
        match passwords::get_generic_password(service, account) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| credential_error().into()),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(_) => Err(credential_error().into()),
        }
    }

    pub fn set(service: &str, account: &str, key: Option<&str>) -> Result<(), String> {
        let result = match key {
            Some(key) => passwords::set_generic_password(service, account, key.as_bytes()),
            None => passwords::delete_generic_password(service, account),
        };
        match result {
            Ok(()) => Ok(()),
            Err(error) if key.is_none() && error.code() == ITEM_NOT_FOUND => Ok(()),
            Err(_) => Err(credential_error().into()),
        }
    }
}

const CHUNKED_CRED_MAX_BYTES: usize = 2000;
const CHUNKED_CRED_MAX_CHUNKS: usize = 24;
const CHUNKED_CRED_MANIFEST_PREFIX: &str = "__KEYLINE_CRED_CHUNKS_V1__:";

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChunkedCredManifest {
    v: u8,
    #[serde(default)]
    r#gen: String,
    chunks: usize,
    len: usize,
    sha256: String,
}

#[allow(dead_code)]
trait RawCredBackend {
    fn read_raw(&self, target: &str) -> Result<Option<Vec<u8>>, String>;
    fn write_raw(&self, target: &str, bytes: &[u8]) -> Result<(), String>;
    fn delete_raw(&self, target: &str) -> Result<(), String>;
}

#[allow(dead_code)]
fn chunk_target_name(base_target: &str, generation: &str, idx: usize) -> String {
    if generation.is_empty() {
        format!("{base_target}#c:{idx}")
    } else {
        format!("{base_target}#g:{generation}:c:{idx}")
    }
}

#[allow(dead_code)]
fn parse_chunked_manifest(raw: &str) -> Option<ChunkedCredManifest> {
    let json = raw.strip_prefix(CHUNKED_CRED_MANIFEST_PREFIX)?;
    let manifest = serde_json::from_str::<ChunkedCredManifest>(json).ok()?;
    if manifest.v != 1
        || manifest.chunks == 0
        || manifest.chunks > CHUNKED_CRED_MAX_CHUNKS
        || manifest.len > MAX_SECRET_VALUE_BYTES
        || manifest.sha256.len() != 64
    {
        return None;
    }
    Some(manifest)
}

#[allow(dead_code)]
fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[allow(dead_code)]
fn chunked_cred_get<B: RawCredBackend>(
    backend: &B,
    base_target: &str,
) -> Result<Option<String>, String> {
    let Some(base_bytes) = backend.read_raw(base_target)? else {
        return Ok(None);
    };
    let raw = String::from_utf8(base_bytes).map_err(|_| credential_error().to_owned())?;
    if !raw.starts_with(CHUNKED_CRED_MANIFEST_PREFIX) {
        return Ok(Some(raw));
    }
    let manifest = parse_chunked_manifest(&raw).ok_or_else(|| credential_error().to_owned())?;
    let mut assembled = Vec::with_capacity(manifest.len);
    for idx in 0..manifest.chunks {
        let part_target = chunk_target_name(base_target, &manifest.r#gen, idx);
        let part = backend
            .read_raw(&part_target)?
            .ok_or_else(|| credential_error().to_owned())?;
        assembled.extend_from_slice(&part);
        if assembled.len() > MAX_SECRET_VALUE_BYTES {
            return Err(credential_error().into());
        }
    }
    if assembled.len() != manifest.len || sha256_hex(&assembled) != manifest.sha256 {
        return Err(credential_error().into());
    }
    String::from_utf8(assembled)
        .map(Some)
        .map_err(|_| credential_error().into())
}

#[allow(dead_code)]
fn chunked_cred_set<B: RawCredBackend>(
    backend: &B,
    base_target: &str,
    value: Option<&str>,
) -> Result<(), String> {
    let previous_manifest = backend
        .read_raw(base_target)
        .ok()
        .flatten()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .and_then(|raw| parse_chunked_manifest(&raw));

    let cleanup_manifest = |manifest: &ChunkedCredManifest| {
        for idx in 0..manifest.chunks {
            let part_target = chunk_target_name(base_target, &manifest.r#gen, idx);
            let _ = backend.delete_raw(&part_target);
        }
    };

    let Some(text) = value else {
        backend.delete_raw(base_target)?;
        if let Some(prev) = previous_manifest.as_ref() {
            cleanup_manifest(prev);
        }
        return Ok(());
    };

    let bytes = text.as_bytes();
    if bytes.len() > MAX_SECRET_VALUE_BYTES {
        return Err(crate::i18n::tr(
            "机密内容过长（上限 32 KiB）。",
            "Secret value is too long (maximum 32 KiB).",
        )
        .into());
    }

    // Small values without manifest prefix collision stay single-entry for full backwards compatibility.
    if bytes.len() <= CHUNKED_CRED_MAX_BYTES && !text.starts_with(CHUNKED_CRED_MANIFEST_PREFIX) {
        backend.write_raw(base_target, bytes)?;
        if let Some(prev) = previous_manifest.as_ref() {
            cleanup_manifest(prev);
        }
        return Ok(());
    }

    let generation = Uuid::new_v4().simple().to_string()[..8].to_owned();
    let chunks: Vec<&[u8]> = if bytes.is_empty() {
        vec![&[]]
    } else {
        bytes.chunks(CHUNKED_CRED_MAX_BYTES).collect()
    };
    if chunks.len() > CHUNKED_CRED_MAX_CHUNKS {
        return Err(credential_error().into());
    }

    let mut written = 0usize;
    for (idx, chunk) in chunks.iter().enumerate() {
        let part_target = chunk_target_name(base_target, &generation, idx);
        if let Err(err) = backend.write_raw(&part_target, chunk) {
            for rollback_idx in 0..written {
                let rollback_target = chunk_target_name(base_target, &generation, rollback_idx);
                let _ = backend.delete_raw(&rollback_target);
            }
            return Err(err);
        }
        written += 1;
    }

    let manifest = ChunkedCredManifest {
        v: 1,
        r#gen: generation.clone(),
        chunks: chunks.len(),
        len: bytes.len(),
        sha256: sha256_hex(bytes),
    };
    let manifest_payload = format!(
        "{CHUNKED_CRED_MANIFEST_PREFIX}{}",
        serde_json::to_string(&manifest).map_err(|_| credential_error().to_owned())?
    );
    if let Err(err) = backend.write_raw(base_target, manifest_payload.as_bytes()) {
        for rollback_idx in 0..chunks.len() {
            let rollback_target = chunk_target_name(base_target, &generation, rollback_idx);
            let _ = backend.delete_raw(&rollback_target);
        }
        return Err(err);
    }

    if let Some(prev) = previous_manifest.as_ref() {
        cleanup_manifest(prev);
    }
    Ok(())
}

#[cfg(target_os = "windows")]
mod store {
    use super::{chunked_cred_get, chunked_cred_set, credential_error, RawCredBackend};
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND},
        Security::Credentials::{
            CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
            CRED_TYPE_GENERIC,
        },
    };

    struct WinCredBackend;

    fn encode_target(target: &str) -> Vec<u16> {
        target.encode_utf16().chain([0]).collect()
    }

    impl RawCredBackend for WinCredBackend {
        fn read_raw(&self, target: &str) -> Result<Option<Vec<u8>>, String> {
            let wide = encode_target(target);
            let mut credential = ptr::null_mut();
            unsafe {
                if CredReadW(wide.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) == 0 {
                    return if GetLastError() == ERROR_NOT_FOUND {
                        Ok(None)
                    } else {
                        Err(credential_error().into())
                    };
                }
                let entry = &*credential;
                let bytes = if entry.CredentialBlobSize == 0 {
                    Vec::new()
                } else {
                    slice::from_raw_parts(entry.CredentialBlob, entry.CredentialBlobSize as usize)
                        .to_vec()
                };
                CredFree(credential.cast());
                Ok(Some(bytes))
            }
        }

        fn write_raw(&self, target: &str, bytes: &[u8]) -> Result<(), String> {
            let mut wide = encode_target(target);
            let mut payload = bytes.to_vec();
            let saved = unsafe {
                let credential = CREDENTIALW {
                    Type: CRED_TYPE_GENERIC,
                    TargetName: wide.as_mut_ptr(),
                    CredentialBlobSize: payload.len() as u32,
                    CredentialBlob: if payload.is_empty() {
                        ptr::null_mut()
                    } else {
                        payload.as_mut_ptr()
                    },
                    Persist: CRED_PERSIST_LOCAL_MACHINE,
                    ..Default::default()
                };
                CredWriteW(&credential, 0) != 0
            };
            if saved {
                Ok(())
            } else {
                Err(credential_error().into())
            }
        }

        fn delete_raw(&self, target: &str) -> Result<(), String> {
            let wide = encode_target(target);
            let deleted = unsafe {
                CredDeleteW(wide.as_ptr(), CRED_TYPE_GENERIC, 0) != 0
                    || GetLastError() == ERROR_NOT_FOUND
            };
            if deleted {
                Ok(())
            } else {
                Err(credential_error().into())
            }
        }
    }

    pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
        let base_target = format!("{service}/{account}");
        chunked_cred_get(&WinCredBackend, &base_target)
    }

    pub fn set(service: &str, account: &str, key: Option<&str>) -> Result<(), String> {
        let base_target = format!("{service}/{account}");
        chunked_cred_set(&WinCredBackend, &base_target, key)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod store {
    pub fn get(_service: &str, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    pub fn set(_service: &str, _account: &str, _key: Option<&str>) -> Result<(), String> {
        Err(crate::i18n::tr(
            "当前系统暂不支持凭据库存储。",
            "System credential storage is not supported on this platform yet.",
        )
        .into())
    }
}

fn connector_credential_service(app: &AppHandle) -> String {
    format!("{}.connector", app.config().identifier)
}

fn tool_secret_service(app: &AppHandle) -> String {
    format!("{}.tool-secret", app.config().identifier)
}

fn validate_connector_key(key: &str) -> Result<&str, String> {
    let key = key.trim();
    if !(key.starts_with("connector:") || key.starts_with("mcp:") || key.starts_with("sync:"))
        || key.len() > 128
        || key.contains("..")
        || !key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '_' | '-' | '.'))
    {
        return Err(crate::i18n::tr(
            "连接器凭据标识无效。",
            "Invalid connector credential key.",
        )
        .into());
    }
    Ok(key)
}

fn validate_tool_slug(slug: &str) -> Result<&str, String> {
    let slug = slug.trim();
    let Some(first) = slug.chars().next() else {
        return Err(crate::i18n::tr(
            "小工具标识不能为空。",
            "Micro-Tool identifier cannot be empty.",
        )
        .into());
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return Err(crate::i18n::tr(
            "小工具标识格式无效。",
            "Invalid Micro-Tool identifier format.",
        )
        .into());
    }
    if slug.len() > 64
        || slug.contains("..")
        || !slug
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(crate::i18n::tr(
            "小工具标识格式无效。",
            "Invalid Micro-Tool identifier format.",
        )
        .into());
    }
    Ok(slug)
}

fn validate_tool_secret_key(key: &str) -> Result<&str, String> {
    let key = key.trim();
    let Some(first) = key.chars().next() else {
        return Err(crate::i18n::tr(
            "密钥键名不能为空。",
            "Secret key name cannot be empty.",
        )
        .into());
    };
    if !first.is_ascii_alphanumeric()
        || key.len() > 64
        || key == "__index__"
        || key.contains("..")
        || !key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(crate::i18n::tr(
            "密钥键名仅支持字母、数字、点、下划线和连字符（1~64 字符）。",
            "Secret key names may only contain letters, numbers, dots, underscores, and hyphens (1–64 characters).",
        )
        .into());
    }
    Ok(key)
}

fn validate_project_scope(project_scope: Option<&str>) -> Result<Option<&str>, String> {
    let Some(raw) = project_scope else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 64
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ':'))
    {
        return Err(crate::i18n::tr(
            "项目隔离标识无效。",
            "Invalid project scope identifier.",
        )
        .into());
    }
    Ok(Some(trimmed))
}

fn tool_secret_account(slug: &str, project_scope: Option<&str>, key: &str) -> String {
    match project_scope {
        Some(scope) => format!("tool:{slug}:p:{scope}:{key}"),
        None => format!("tool:{slug}:{key}"),
    }
}

fn tool_secret_index_account(slug: &str, project_scope: Option<&str>) -> String {
    match project_scope {
        Some(scope) => format!("tool:{slug}:p:{scope}:__index__"),
        None => format!("tool:{slug}:__index__"),
    }
}

fn parse_key_index(raw: Option<String>) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    let Some(text) = raw else {
        return keys;
    };
    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) {
        for item in items {
            if let Some(s) = item.as_str() {
                if validate_tool_secret_key(s).is_ok() {
                    keys.insert(s.to_owned());
                }
            }
        }
    }
    keys
}

const RESERVED_KEYCHAIN_SERVICES: &[&str] = &[
    "login",
    "system",
    "icloud",
    "airport",
    "chrome safe storage",
    "chromium safe storage",
    "brave safe storage",
    "microsoft edge safe storage",
    "arc safe storage",
    "opera safe storage",
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "keyline",
];

fn validate_generic_keychain_target<'a>(
    app_identifier: &str,
    service: &'a str,
    account: &'a str,
) -> Result<(&'a str, &'a str), String> {
    let service = service.trim();
    let account = account.trim();
    if service.is_empty() || service.len() > 128 || service.chars().any(char::is_control) {
        return Err(if cfg!(target_os = "macos") {
            crate::i18n::tr(
                "钥匙串项目名称无效（需为 1~128 个非控制字符）。",
                "Invalid Keychain service name (must be 1–128 non-control characters).",
            )
        } else {
            crate::i18n::tr(
                "系统凭据服务名称无效（需为 1~128 个非控制字符）。",
                "Invalid credential service name (must be 1–128 non-control characters).",
            )
        }
        .into());
    }
    if account.is_empty() || account.len() > 128 || account.chars().any(char::is_control) {
        return Err(if cfg!(target_os = "macos") {
            crate::i18n::tr(
                "钥匙串账户名称无效（需为 1~128 个非控制字符）。",
                "Invalid Keychain account name (must be 1–128 non-control characters).",
            )
        } else {
            crate::i18n::tr(
                "系统凭据账户名称无效（需为 1~128 个非控制字符）。",
                "Invalid credential account name (must be 1–128 non-control characters).",
            )
        }
        .into());
    }
    let lower_service = service.to_ascii_lowercase();
    let lower_app_id = app_identifier.trim().to_ascii_lowercase();
    if lower_service.starts_with("com.apple.")
        || lower_service.starts_with("apple.")
        || (!lower_app_id.is_empty()
            && (lower_service == lower_app_id
                || lower_service.starts_with(&format!("{lower_app_id}."))))
        || RESERVED_KEYCHAIN_SERVICES
            .iter()
            .any(|reserved| lower_service == *reserved)
    {
        return Err(if cfg!(target_os = "macos") {
            crate::i18n::tr(
                "安全策略禁止通过通用盲填写入系统保留或浏览器敏感钥匙串项。",
                "Security policy prohibits blind-writing to system-reserved or sensitive browser Keychain items.",
            )
        } else {
            crate::i18n::tr(
                "安全策略禁止通过通用盲填写入系统保留或浏览器敏感凭据项。",
                "Security policy prohibits blind-writing to system-reserved or sensitive browser credential items.",
            )
        }
        .into());
    }
    Ok((service, account))
}

fn validate_secret_value(value: &str) -> Result<&str, String> {
    if value.is_empty() {
        return Err(crate::i18n::tr("机密内容不能为空。", "Secret value cannot be empty.").into());
    }
    if value.len() > MAX_SECRET_VALUE_BYTES {
        return Err(crate::i18n::tr(
            "机密内容过长（上限 32 KiB）。",
            "Secret value is too long (maximum 32 KiB).",
        )
        .into());
    }
    Ok(value)
}

fn merge_mcp_secrets_json(
    existing_raw: Option<&str>,
    env_entries: &[(String, String)],
    header_entries: &[(String, String)],
) -> Result<(String, Vec<String>, Vec<String>), String> {
    let mut env_map = Map::new();
    let mut headers_map = Map::new();
    if let Some(raw) = existing_raw {
        if let Ok(Value::Object(root)) = serde_json::from_str::<Value>(raw) {
            if let Some(Value::Object(existing_env)) = root.get("env") {
                for (k, v) in existing_env {
                    if let Some(s) = v.as_str() {
                        env_map.insert(k.clone(), Value::String(s.to_owned()));
                    }
                }
            }
            if let Some(Value::Object(existing_headers)) = root.get("headers") {
                for (k, v) in existing_headers {
                    if let Some(s) = v.as_str() {
                        headers_map.insert(k.clone(), Value::String(s.to_owned()));
                    }
                }
            }
        }
    }
    for (k, v) in env_entries {
        let key = k.trim();
        if !key.is_empty() && !v.is_empty() {
            env_map.insert(key.to_owned(), Value::String(v.clone()));
        }
    }
    for (k, v) in header_entries {
        let key = k.trim();
        if !key.is_empty() && !v.is_empty() {
            headers_map.insert(key.to_owned(), Value::String(v.clone()));
        }
    }
    let env_keys: Vec<String> = env_map.keys().cloned().collect();
    let header_keys: Vec<String> = headers_map.keys().cloned().collect();
    let serialized = serde_json::to_string(&serde_json::json!({
        "env": env_map,
        "headers": headers_map,
    }))
    .map_err(|_| {
        crate::i18n::tr(
            "无法序列化 MCP 凭据数据。",
            "Unable to serialize MCP credential data.",
        )
        .to_owned()
    })?;
    if serialized.len() > MAX_SECRET_VALUE_BYTES {
        return Err(crate::i18n::tr(
            "MCP 凭据内容总大小超出 32 KiB 上限。",
            "Total MCP credential size exceeds the 32 KiB limit.",
        )
        .into());
    }
    Ok((serialized, env_keys, header_keys))
}

fn merge_connector_secrets_json(
    existing_raw: Option<&str>,
    entries: &[(String, String)],
) -> Result<(String, Vec<String>), String> {
    let mut map = Map::new();
    if let Some(raw) = existing_raw {
        if let Ok(Value::Object(root)) = serde_json::from_str::<Value>(raw) {
            for (k, v) in root {
                if let Some(s) = v.as_str() {
                    map.insert(k, Value::String(s.to_owned()));
                }
            }
        }
    }
    let mut updated_keys = Vec::new();
    for (k, v) in entries {
        let key = k.trim();
        let val = v.trim();
        if !key.is_empty() && !val.is_empty() {
            map.insert(key.to_owned(), Value::String(val.to_owned()));
            updated_keys.push(key.to_owned());
        }
    }
    let serialized = serde_json::to_string(&Value::Object(map)).map_err(|_| {
        crate::i18n::tr(
            "无法序列化连接器凭据数据。",
            "Unable to serialize connector credential data.",
        )
        .to_owned()
    })?;
    if serialized.len() > MAX_SECRET_VALUE_BYTES {
        return Err(crate::i18n::tr(
            "连接器凭据内容过长。",
            "Connector credential value is too long.",
        )
        .into());
    }
    Ok((serialized, updated_keys))
}

pub(crate) fn connector_secret_get(app: &AppHandle, key: &str) -> Result<Option<String>, String> {
    let key = validate_connector_key(key)?;
    store::get(&connector_credential_service(app), key)
}

pub(crate) fn connector_secret_set(app: &AppHandle, key: &str, value: &str) -> Result<(), String> {
    let key = validate_connector_key(key)?;
    if value.len() > MAX_SECRET_VALUE_BYTES {
        return Err(crate::i18n::tr(
            "连接器凭据内容过长。",
            "Connector credential value is too long.",
        )
        .into());
    }
    store::set(&connector_credential_service(app), key, Some(value))
}

pub(crate) fn connector_secret_delete(app: &AppHandle, key: &str) -> Result<(), String> {
    let key = validate_connector_key(key)?;
    store::set(&connector_credential_service(app), key, None)
}

pub(crate) fn connector_secret_merge_set(
    app: &AppHandle,
    credential_key: &str,
    entries: &[(String, String)],
) -> Result<Vec<String>, String> {
    if !credential_key.trim().starts_with("connector:") {
        return Err(crate::i18n::tr(
            "连接器凭据标识无效。",
            "Invalid connector credential key.",
        )
        .into());
    }
    let key = validate_connector_key(credential_key)?;
    let service = connector_credential_service(app);
    let existing = store::get(&service, key)?;
    let (merged_json, updated_keys) = merge_connector_secrets_json(existing.as_deref(), entries)?;
    store::set(&service, key, Some(&merged_json))?;
    Ok(updated_keys)
}

pub(crate) fn mcp_secret_merge_set(
    app: &AppHandle,
    server_id: &str,
    env_entries: &[(String, String)],
    header_entries: &[(String, String)],
) -> Result<(Vec<String>, Vec<String>), String> {
    let raw_key = format!("mcp:{}:secrets", server_id.trim());
    let key = validate_connector_key(&raw_key)?;
    let service = connector_credential_service(app);
    let existing = store::get(&service, key)?;
    let (merged_json, env_keys, header_keys) =
        merge_mcp_secrets_json(existing.as_deref(), env_entries, header_entries)?;
    store::set(&service, key, Some(&merged_json))?;
    Ok((env_keys, header_keys))
}

pub(crate) fn tool_secret_get(
    app: &AppHandle,
    slug: &str,
    project_scope: Option<&str>,
    key: &str,
) -> Result<Option<String>, String> {
    let slug = validate_tool_slug(slug)?;
    let scope = validate_project_scope(project_scope)?;
    let key = validate_tool_secret_key(key)?;
    let account = tool_secret_account(slug, scope, key);
    store::get(&tool_secret_service(app), &account)
}

pub(crate) fn tool_secret_has(
    app: &AppHandle,
    slug: &str,
    project_scope: Option<&str>,
    key: &str,
) -> Result<bool, String> {
    Ok(tool_secret_get(app, slug, project_scope, key)?
        .is_some_and(|v| !v.is_empty()))
}

pub(crate) fn tool_secret_keys(
    app: &AppHandle,
    slug: &str,
    project_scope: Option<&str>,
) -> Result<Vec<String>, String> {
    let slug = validate_tool_slug(slug)?;
    let scope = validate_project_scope(project_scope)?;
    let service = tool_secret_service(app);
    let index_account = tool_secret_index_account(slug, scope);
    let keys = parse_key_index(store::get(&service, &index_account)?);
    Ok(keys.into_iter().collect())
}

pub(crate) fn tool_secret_set(
    app: &AppHandle,
    slug: &str,
    project_scope: Option<&str>,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let slug = validate_tool_slug(slug)?;
    let scope = validate_project_scope(project_scope)?;
    let key = validate_tool_secret_key(key)?;
    let value = validate_secret_value(value)?;
    let service = tool_secret_service(app);
    let index_account = tool_secret_index_account(slug, scope);
    let mut keys = parse_key_index(store::get(&service, &index_account)?);
    if !keys.contains(key) && keys.len() >= MAX_TOOL_SECRET_KEYS {
        return Err(if crate::i18n::is_en() {
            format!("A single Micro-Tool can store at most {MAX_TOOL_SECRET_KEYS} secrets.")
        } else {
            format!("单个小工具最多保存 {MAX_TOOL_SECRET_KEYS} 项密钥。")
        });
    }
    let account = tool_secret_account(slug, scope, key);
    store::set(&service, &account, Some(value))?;
    keys.insert(key.to_owned());
    let serialized = serde_json::to_string(&keys.into_iter().collect::<Vec<_>>()).map_err(|_| {
        crate::i18n::tr(
            "无法更新小工具密钥索引。",
            "Unable to update Micro-Tool secret index.",
        )
        .to_owned()
    })?;
    store::set(&service, &index_account, Some(&serialized))
}

pub(crate) fn tool_secret_delete(
    app: &AppHandle,
    slug: &str,
    project_scope: Option<&str>,
    key: &str,
) -> Result<bool, String> {
    let slug = validate_tool_slug(slug)?;
    let scope = validate_project_scope(project_scope)?;
    let key = validate_tool_secret_key(key)?;
    let service = tool_secret_service(app);
    let account = tool_secret_account(slug, scope, key);
    let existed = store::get(&service, &account)?.is_some();
    store::set(&service, &account, None)?;
    let index_account = tool_secret_index_account(slug, scope);
    let mut keys = parse_key_index(store::get(&service, &index_account)?);
    if keys.remove(key) {
        if keys.is_empty() {
            let _ = store::set(&service, &index_account, None);
        } else if let Ok(serialized) = serde_json::to_string(&keys.into_iter().collect::<Vec<_>>()) {
            let _ = store::set(&service, &index_account, Some(&serialized));
        }
    }
    Ok(existed)
}

pub(crate) fn tool_secret_purge(
    app: &AppHandle,
    slug: &str,
    project_scope: Option<&str>,
) -> Result<usize, String> {
    let slug = validate_tool_slug(slug)?;
    let scope = validate_project_scope(project_scope)?;
    let service = tool_secret_service(app);
    let index_account = tool_secret_index_account(slug, scope);
    let keys = parse_key_index(store::get(&service, &index_account)?);
    let mut removed = 0;
    for key in &keys {
        let account = tool_secret_account(slug, scope, key);
        if store::set(&service, &account, None).is_ok() {
            removed += 1;
        }
    }
    let _ = store::set(&service, &index_account, None);
    Ok(removed)
}

/// Write-only helper for user-confirmed generic OS Keychain items (e.g. legacy CLI tools).
/// Intentionally has NO corresponding read function exposed to the agent runtime.
pub(crate) fn keychain_generic_set(
    app: &AppHandle,
    service: &str,
    account: &str,
    value: &str,
) -> Result<(), String> {
    let (service, account) =
        validate_generic_keychain_target(&app.config().identifier, service, account)?;
    let value = validate_secret_value(value)?;
    store::set(service, account, Some(value))
}

#[derive(Debug, Clone, Default)]
pub(crate) struct EphemeralSecretScope {
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub root_task_id: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct EphemeralSecretBundle {
    pub handle_id: String,
    pub ttl_secs: u64,
    pub files: BTreeMap<String, String>,
}

struct EphemeralSecretEntry {
    dir: PathBuf,
    files: Vec<PathBuf>,
    run_id: Option<String>,
    task_id: Option<String>,
    root_task_id: Option<String>,
    expires_at: Instant,
}

struct EphemeralSecretRegistry {
    entries: Mutex<HashMap<String, EphemeralSecretEntry>>,
    notify: Condvar,
    reaper_started: Mutex<bool>,
}

impl EphemeralSecretRegistry {
    fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            notify: Condvar::new(),
            reaper_started: Mutex::new(false),
        }
    }

    fn ensure_reaper_started(&'static self) {
        let mut started = self
            .reaper_started
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *started {
            return;
        }
        *started = true;
        let _ = thread::Builder::new()
            .name("keyline-ephemeral-secret-reaper".into())
            .spawn(move || loop {
                let mut expired_entries = Vec::new();
                {
                    let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
                    loop {
                        let now = Instant::now();
                        let expired_ids: Vec<String> = guard
                            .iter()
                            .filter(|(_, entry)| entry.expires_at <= now)
                            .map(|(id, _)| id.clone())
                            .collect();
                        if !expired_ids.is_empty() {
                            for id in expired_ids {
                                if let Some(entry) = guard.remove(&id) {
                                    expired_entries.push(entry);
                                }
                            }
                            break;
                        }
                        let next_deadline = guard.values().map(|entry| entry.expires_at).min();
                        guard = match next_deadline {
                            Some(deadline) => {
                                let wait = deadline.saturating_duration_since(now);
                                let (g, _) = self
                                    .notify
                                    .wait_timeout(guard, wait)
                                    .unwrap_or_else(|e| e.into_inner());
                                g
                            }
                            None => self.notify.wait(guard).unwrap_or_else(|e| e.into_inner()),
                        };
                    }
                }
                for entry in expired_entries {
                    secure_wipe_entry(&entry);
                }
            });
    }
}

fn ephemeral_registry() -> &'static EphemeralSecretRegistry {
    static REGISTRY: OnceLock<EphemeralSecretRegistry> = OnceLock::new();
    REGISTRY.get_or_init(EphemeralSecretRegistry::new)
}

fn ephemeral_root_dir() -> PathBuf {
    std::env::temp_dir().join(EPHEMERAL_SECRET_DIR_NAME)
}

pub(crate) fn clamp_ephemeral_secret_ttl(ttl_secs: Option<u64>) -> u64 {
    ttl_secs
        .unwrap_or(DEFAULT_EPHEMERAL_SECRET_TTL_SECS)
        .clamp(MIN_EPHEMERAL_SECRET_TTL_SECS, MAX_EPHEMERAL_SECRET_TTL_SECS)
}

pub(crate) fn validate_ephemeral_field_key(key: &str) -> Result<&str, String> {
    validate_tool_secret_key(key)
}

fn ensure_private_dir(path: &Path, create_only: bool) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(crate::i18n::tr(
                "临时安全目录路径无效或存在异常链接。",
                "Temporary secure directory path is invalid or contains an unexpected symlink.",
            )
            .into());
        }
        if create_only {
            return Err(crate::i18n::tr(
                "临时安全目录创建冲突，请重试。",
                "Temporary secure directory creation conflict. Please try again.",
            )
            .into());
        }
    } else {
        let mut builder = DirBuilder::new();
        builder.recursive(!create_only);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(path).map_err(|_| {
            crate::i18n::tr(
                "无法创建本机临时安全目录。",
                "Unable to create local temporary secure directory.",
            )
            .to_owned()
        })?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|_| {
            crate::i18n::tr(
                "无法设置本机临时安全目录权限。",
                "Unable to set permissions on the local temporary secure directory.",
            )
            .to_owned()
        })?;
    }
    Ok(())
}

fn write_private_secret_file(path: &Path, value: &str) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|_| {
        crate::i18n::tr(
            "无法创建本机临时安全文件。",
            "Unable to create local temporary secure file.",
        )
        .to_owned()
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    file.write_all(value.as_bytes())
        .and_then(|()| file.flush())
        .map_err(|_| {
            crate::i18n::tr(
                "写入本机临时安全文件失败。",
                "Failed to write local temporary secure file.",
            )
            .to_owned()
        })
}

fn secure_wipe_file(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        let _ = fs::remove_file(path);
        return;
    }
    if meta.is_file() {
        let len = meta.len().min((MAX_SECRET_VALUE_BYTES as u64) * 2) as usize;
        if len > 0 {
            if let Ok(mut file) = OpenOptions::new().write(true).open(path) {
                let zeros = vec![0u8; len];
                let _ = file.write_all(&zeros);
                let _ = file.flush();
                let _ = file.sync_data();
            }
        }
        let _ = fs::remove_file(path);
    }
}

fn secure_wipe_dir(dir: &Path) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if meta.file_type().is_symlink() {
        let _ = fs::remove_file(dir);
        return;
    }
    if !meta.is_dir() {
        secure_wipe_file(dir);
        return;
    }
    if let Ok(read_dir) = fs::read_dir(dir) {
        for entry in read_dir.flatten() {
            let child = entry.path();
            if let Ok(child_meta) = fs::symlink_metadata(&child) {
                if child_meta.is_dir() && !child_meta.file_type().is_symlink() {
                    secure_wipe_dir(&child);
                } else {
                    secure_wipe_file(&child);
                }
            }
        }
    }
    let _ = fs::remove_dir_all(dir);
}

fn secure_wipe_entry(entry: &EphemeralSecretEntry) {
    for file in &entry.files {
        secure_wipe_file(file);
    }
    secure_wipe_dir(&entry.dir);
}

fn ephemeral_secret_write_in_root(
    root: &Path,
    entries: &[(String, String, String)],
    ttl_secs: Option<u64>,
    scope: EphemeralSecretScope,
) -> Result<EphemeralSecretBundle, String> {
    if entries.is_empty() || entries.len() > MAX_EPHEMERAL_SECRET_FIELDS {
        return Err(crate::i18n::tr(
            "临时机密字段数量无效。",
            "Invalid number of ephemeral secret fields.",
        )
        .into());
    }
    let mut validated: Vec<(String, String, &str)> = Vec::with_capacity(entries.len());
    let mut seen_file_keys = BTreeSet::new();
    for (field_id, file_key, value) in entries {
        let clean_id = field_id.trim();
        if clean_id.is_empty() || clean_id.len() > 64 {
            return Err(crate::i18n::tr(
                "临时机密字段标识无效。",
                "Invalid ephemeral secret field ID.",
            )
            .into());
        }
        let clean_key = validate_ephemeral_field_key(file_key)?;
        if !seen_file_keys.insert(clean_key.to_owned()) {
            return Err(if crate::i18n::is_en() {
                format!("Duplicate ephemeral secret field key: {clean_key}.")
            } else {
                format!("临时机密字段键名重复：{clean_key}。")
            });
        }
        let clean_val = validate_secret_value(value)?;
        validated.push((clean_id.to_owned(), clean_key.to_owned(), clean_val));
    }

    ensure_private_dir(root, false)?;
    let handle_id = format!("eph_{}", Uuid::new_v4().simple());
    let bundle_dir = root.join(format!("p{}-{}", std::process::id(), handle_id));
    ensure_private_dir(&bundle_dir, true)?;

    let mut written_paths: Vec<PathBuf> = Vec::with_capacity(validated.len());
    let mut file_map = BTreeMap::new();
    for (field_id, file_key, value) in validated {
        let path = bundle_dir.join(format!("{file_key}.secret"));
        if let Err(err) = write_private_secret_file(&path, value) {
            for p in &written_paths {
                secure_wipe_file(p);
            }
            secure_wipe_dir(&bundle_dir);
            return Err(err);
        }
        file_map.insert(field_id, path.to_string_lossy().into_owned());
        written_paths.push(path);
    }

    let clamped_ttl = clamp_ephemeral_secret_ttl(ttl_secs);
    let expires_at = Instant::now() + Duration::from_secs(clamped_ttl);
    let registry = ephemeral_registry();
    registry.ensure_reaper_started();
    {
        let mut guard = registry.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            handle_id.clone(),
            EphemeralSecretEntry {
                dir: bundle_dir,
                files: written_paths,
                run_id: scope.run_id.filter(|s| !s.trim().is_empty()),
                task_id: scope.task_id.filter(|s| !s.trim().is_empty()),
                root_task_id: scope.root_task_id.filter(|s| !s.trim().is_empty()),
                expires_at,
            },
        );
        registry.notify.notify_all();
    }

    Ok(EphemeralSecretBundle {
        handle_id,
        ttl_secs: clamped_ttl,
        files: file_map,
    })
}

/// Writes one-time/ephemeral secrets to per-user 0600 temporary files with automatic
/// zero-overwrite destruction on TTL expiry, scope completion, or app exit.
pub(crate) fn ephemeral_secret_write(
    entries: &[(String, String, String)],
    ttl_secs: Option<u64>,
    scope: EphemeralSecretScope,
) -> Result<EphemeralSecretBundle, String> {
    ephemeral_secret_write_in_root(&ephemeral_root_dir(), entries, ttl_secs, scope)
}

pub(crate) fn ephemeral_secret_purge(
    handle_id: Option<&str>,
    run_id: Option<&str>,
    task_id: Option<&str>,
    root_task_id: Option<&str>,
) -> usize {
    let handle_id = handle_id.map(str::trim).filter(|s| !s.is_empty());
    let run_id = run_id.map(str::trim).filter(|s| !s.is_empty());
    let task_id = task_id.map(str::trim).filter(|s| !s.is_empty());
    let root_task_id = root_task_id.map(str::trim).filter(|s| !s.is_empty());
    if handle_id.is_none() && run_id.is_none() && task_id.is_none() && root_task_id.is_none() {
        return 0;
    }
    let registry = ephemeral_registry();
    let removed_entries: Vec<EphemeralSecretEntry> = {
        let mut guard = registry.entries.lock().unwrap_or_else(|e| e.into_inner());
        let matched_ids: Vec<String> = guard
            .iter()
            .filter(|(id, entry)| {
                handle_id.is_some_and(|h| id.as_str() == h)
                    || run_id.is_some_and(|r| entry.run_id.as_deref() == Some(r))
                    || task_id.is_some_and(|t| entry.task_id.as_deref() == Some(t))
                    || root_task_id.is_some_and(|rt| entry.root_task_id.as_deref() == Some(rt))
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut removed = Vec::with_capacity(matched_ids.len());
        for id in matched_ids {
            if let Some(entry) = guard.remove(&id) {
                removed.push(entry);
            }
        }
        if !removed.is_empty() {
            registry.notify.notify_all();
        }
        removed
    };
    let count = removed_entries.len();
    for entry in removed_entries {
        secure_wipe_entry(&entry);
    }
    count
}

pub(crate) fn ephemeral_secret_purge_all() -> usize {
    let registry = ephemeral_registry();
    let removed_entries: Vec<EphemeralSecretEntry> = {
        let mut guard = registry.entries.lock().unwrap_or_else(|e| e.into_inner());
        let removed: Vec<EphemeralSecretEntry> = guard.drain().map(|(_, entry)| entry).collect();
        if !removed.is_empty() {
            registry.notify.notify_all();
        }
        removed
    };
    let count = removed_entries.len();
    for entry in removed_entries {
        secure_wipe_entry(&entry);
    }
    count
}

fn cleanup_stale_ephemeral_dirs_in_root(root: &Path, max_age: Duration) -> usize {
    let Ok(meta) = fs::symlink_metadata(root) else {
        return 0;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return 0;
    }
    let now = SystemTime::now();
    let mut cleaned = 0;
    let Ok(read_dir) = fs::read_dir(root) else {
        return 0;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(entry_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let is_stale = entry_meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age >= max_age);
        if is_stale {
            secure_wipe_dir(&path);
            cleaned += 1;
        }
    }
    cleaned
}

pub(crate) fn ephemeral_secret_cleanup_stale() -> usize {
    cleanup_stale_ephemeral_dirs_in_root(
        &ephemeral_root_dir(),
        Duration::from_secs(MAX_EPHEMERAL_SECRET_TTL_SECS + 60),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connector_key_allows_connector_mcp_and_sync_only() {
        assert!(validate_connector_key("connector:ep:feishu:1234").is_ok());
        assert!(validate_connector_key("mcp:srv_abc-1.2:secrets").is_ok());
        assert!(validate_connector_key("sync:webdav:password").is_ok());
        assert!(validate_connector_key("sync:vault:passphrase").is_ok());
        assert!(validate_connector_key("sync:cloud:session:a1b2c3d4e5f6").is_ok());
        assert!(validate_connector_key("sync:cloud:device_privkey").is_ok());
        assert!(validate_connector_key("tool:foo:bar").is_err());
        assert!(validate_connector_key("connector:../evil").is_err());
        assert!(validate_connector_key("sync:../evil").is_err());
    }

    #[test]
    fn tool_secret_identifiers_are_strictly_validated() {
        assert!(validate_tool_slug("mofli-stats").is_ok());
        assert!(validate_tool_slug("Mofli").is_err());
        assert!(validate_tool_slug("../etc").is_err());
        assert!(validate_tool_secret_key("stats_token").is_ok());
        assert!(validate_tool_secret_key("__index__").is_err());
        assert!(validate_tool_secret_key("bad key").is_err());
        assert_eq!(
            tool_secret_account("mofli-stats", None, "stats_token"),
            "tool:mofli-stats:stats_token"
        );
        assert_eq!(
            tool_secret_account("mofli-stats", Some("proj-1"), "stats_token"),
            "tool:mofli-stats:p:proj-1:stats_token"
        );
    }

    #[test]
    fn generic_keychain_blocks_reserved_and_internal_services() {
        assert!(validate_generic_keychain_target(
            "com.keyline.dev",
            "Mofli Deskpet Stats",
            "deskpet-stats"
        )
        .is_ok());
        assert!(validate_generic_keychain_target(
            "com.keyline.dev",
            "com.apple.security.keychain",
            "user"
        )
        .is_err());
        assert!(validate_generic_keychain_target(
            "com.keyline.dev",
            "com.keyline.dev.connector",
            "connector:1"
        )
        .is_err());
        assert!(validate_generic_keychain_target(
            "com.keyline.dev",
            "Chrome Safe Storage",
            "Chrome"
        )
        .is_err());
        assert!(validate_generic_keychain_target(
            "com.keyline.dev",
            "bad\nservice",
            "acct"
        )
        .is_err());
    }

    #[test]
    fn mcp_and_connector_secret_merges_preserve_existing_and_return_keys_only() {
        let (merged, env_keys, header_keys) = merge_mcp_secrets_json(
            Some(r#"{"env":{"OLD_KEY":"old"},"headers":{"X-A":"1"}}"#),
            &[("NEW_KEY".into(), "secret-123".into())],
            &[("Authorization".into(), "Bearer tok".into())],
        )
        .unwrap();
        assert!(merged.contains("secret-123"));
        assert!(env_keys.contains(&"OLD_KEY".to_owned()));
        assert!(env_keys.contains(&"NEW_KEY".to_owned()));
        assert!(header_keys.contains(&"Authorization".to_owned()));

        let (conn_merged, updated) = merge_connector_secrets_json(
            Some(r#"{"appId":"cli_a"}"#),
            &[("appSecret".into(), "s3cr3t".into())],
        )
        .unwrap();
        assert_eq!(conn_merged, r#"{"appId":"cli_a","appSecret":"s3cr3t"}"#);
        assert_eq!(updated, vec!["appSecret".to_owned()]);
    }

    #[test]
    fn ephemeral_secret_writes_0600_files_and_purges_by_scope() {
        let root = tempfile::tempdir().unwrap();
        let bundle = ephemeral_secret_write_in_root(
            root.path(),
            &[
                (
                    "unlock_pw".into(),
                    "legacy_bowong_keychain_password".into(),
                    "s3cr3t-unlock!".into(),
                ),
                ("second_pin".into(), "second_pin".into(), "987654".into()),
            ],
            Some(9999),
            EphemeralSecretScope {
                run_id: Some("run-ephemeral-1".into()),
                task_id: Some("task-ephemeral-1".into()),
                root_task_id: Some("root-ephemeral-1".into()),
            },
        )
        .unwrap();

        assert_eq!(bundle.ttl_secs, MAX_EPHEMERAL_SECRET_TTL_SECS);
        assert_eq!(bundle.files.len(), 2);
        let pw_path = PathBuf::from(bundle.files.get("unlock_pw").unwrap());
        assert_eq!(fs::read_to_string(&pw_path).unwrap(), "s3cr3t-unlock!");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::metadata(&pw_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
            let dir_mode = fs::metadata(pw_path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        // Purge by root_task_id wipes files and parent bundle directory
        let removed = ephemeral_secret_purge(None, None, None, Some("root-ephemeral-1"));
        assert_eq!(removed, 1);
        assert!(!pw_path.exists());
        assert!(!pw_path.parent().unwrap().exists());
    }

    #[test]
    fn ephemeral_secret_rejects_invalid_or_duplicate_keys_without_leaving_files() {
        let root = tempfile::tempdir().unwrap();
        assert!(ephemeral_secret_write_in_root(
            root.path(),
            &[("bad".into(), "../escape".into(), "secret".into())],
            None,
            EphemeralSecretScope::default(),
        )
        .is_err());
        assert!(ephemeral_secret_write_in_root(
            root.path(),
            &[
                ("a".into(), "dup_key".into(), "v1".into()),
                ("b".into(), "dup_key".into(), "v2".into()),
            ],
            None,
            EphemeralSecretScope::default(),
        )
        .is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn ephemeral_secret_stale_cleanup_removes_old_dirs() {
        let root = tempfile::tempdir().unwrap();
        let orphan = root.path().join("p999999-eph_orphan");
        fs::create_dir_all(&orphan).unwrap();
        let secret_file = orphan.join("pw.secret");
        fs::write(&secret_file, "old-secret").unwrap();
        let cleaned = cleanup_stale_ephemeral_dirs_in_root(root.path(), Duration::from_secs(0));
        assert_eq!(cleaned, 1);
        assert!(!secret_file.exists());
        assert!(!orphan.exists());
    }

    #[test]
    fn chunked_credential_store_handles_windows_2560_byte_limit_cleanly() {
        struct MockWinCredBackend {
            max_blob: usize,
            entries: Mutex<HashMap<String, Vec<u8>>>,
            fail_on_write_count: Mutex<Option<usize>>,
            writes: Mutex<usize>,
        }

        impl MockWinCredBackend {
            fn new(max_blob: usize) -> Self {
                Self {
                    max_blob,
                    entries: Mutex::new(HashMap::new()),
                    fail_on_write_count: Mutex::new(None),
                    writes: Mutex::new(0),
                }
            }

            fn keys(&self) -> Vec<String> {
                let mut k: Vec<String> = self.entries.lock().unwrap().keys().cloned().collect();
                k.sort();
                k
            }
        }

        impl RawCredBackend for MockWinCredBackend {
            fn read_raw(&self, target: &str) -> Result<Option<Vec<u8>>, String> {
                Ok(self.entries.lock().unwrap().get(target).cloned())
            }

            fn write_raw(&self, target: &str, bytes: &[u8]) -> Result<(), String> {
                let mut count = self.writes.lock().unwrap();
                *count += 1;
                if *self.fail_on_write_count.lock().unwrap() == Some(*count) {
                    return Err("simulated write error".into());
                }
                if bytes.len() > self.max_blob {
                    return Err(format!("blob exceeds {} bytes", self.max_blob));
                }
                self.entries
                    .lock()
                    .unwrap()
                    .insert(target.to_owned(), bytes.to_vec());
                Ok(())
            }

            fn delete_raw(&self, target: &str) -> Result<(), String> {
                self.entries.lock().unwrap().remove(target);
                Ok(())
            }
        }

        let backend = MockWinCredBackend::new(2560);
        let base = "dev.keyline.launcher.connector/mcp:big-server:secrets";

        // 1. Small secret stays single-entry without manifest wrapper
        chunked_cred_set(&backend, base, Some("small-token-123")).unwrap();
        assert_eq!(backend.keys(), vec![base.to_owned()]);
        assert_eq!(
            chunked_cred_get(&backend, base).unwrap().as_deref(),
            Some("small-token-123")
        );

        // 2. Full 32 KiB secret (exceeds Windows 2560B cap) roundtrips across chunks
        let large_secret = "A".repeat(MAX_SECRET_VALUE_BYTES - 64) + "END-MARKER-0123456789";
        chunked_cred_set(&backend, base, Some(&large_secret)).unwrap();
        assert!(backend.keys().len() > 1);
        assert_eq!(
            chunked_cred_get(&backend, base).unwrap().as_deref(),
            Some(large_secret.as_str())
        );

        // 3. Atomic rollback on partial write failure preserves previous secret intact
        *backend.writes.lock().unwrap() = 0;
        *backend.fail_on_write_count.lock().unwrap() = Some(2);
        let replacement = "B".repeat(5000);
        assert!(chunked_cred_set(&backend, base, Some(&replacement)).is_err());
        *backend.fail_on_write_count.lock().unwrap() = None;
        assert_eq!(
            chunked_cred_get(&backend, base).unwrap().as_deref(),
            Some(large_secret.as_str())
        );

        // 4. Shrinking overwrite cleans up all old chunks
        chunked_cred_set(&backend, base, Some("tiny-again")).unwrap();
        assert_eq!(backend.keys(), vec![base.to_owned()]);
        assert_eq!(
            chunked_cred_get(&backend, base).unwrap().as_deref(),
            Some("tiny-again")
        );

        // 5. Prefix-collision literal string still roundtrips safely
        let literal_prefix = format!("{CHUNKED_CRED_MANIFEST_PREFIX}user-supplied");
        chunked_cred_set(&backend, base, Some(&literal_prefix)).unwrap();
        assert_eq!(
            chunked_cred_get(&backend, base).unwrap().as_deref(),
            Some(literal_prefix.as_str())
        );

        // 6. Corruption / missing chunk is detected via SHA-256 verification
        let chunk_key = backend
            .keys()
            .into_iter()
            .find(|k| k != base)
            .expect("chunk key must exist");
        backend.delete_raw(&chunk_key).unwrap();
        assert!(chunked_cred_get(&backend, base).is_err());

        // 7. Delete cleans up manifest + all chunks
        chunked_cred_set(&backend, base, Some(&large_secret)).unwrap();
        chunked_cred_set(&backend, base, None).unwrap();
        assert!(backend.keys().is_empty());
        assert_eq!(chunked_cred_get(&backend, base).unwrap(), None);
    }
}
