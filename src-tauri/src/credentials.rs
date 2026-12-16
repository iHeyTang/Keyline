use serde_json::{Map, Value};
use std::collections::BTreeSet;
use tauri::AppHandle;

const CREDENTIAL_ERROR: &str = "无法访问系统凭据库，请确认已解锁并允许 Keyline 访问。";
const MAX_SECRET_VALUE_BYTES: usize = 32 * 1024;
const MAX_TOOL_SECRET_KEYS: usize = 64;

#[cfg(target_os = "macos")]
mod store {
    use super::CREDENTIAL_ERROR;
    use security_framework::passwords;

    const ITEM_NOT_FOUND: i32 = -25300;

    pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
        match passwords::get_generic_password(service, account) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| CREDENTIAL_ERROR.into()),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(_) => Err(CREDENTIAL_ERROR.into()),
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
            Err(_) => Err(CREDENTIAL_ERROR.into()),
        }
    }
}

#[cfg(target_os = "windows")]
mod store {
    use super::CREDENTIAL_ERROR;
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND},
        Security::Credentials::{
            CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
            CRED_TYPE_GENERIC,
        },
    };

    fn target(service: &str, account: &str) -> Vec<u16> {
        format!("{service}/{account}")
            .encode_utf16()
            .chain([0])
            .collect()
    }

    pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
        let target = target(service, account);
        let mut credential = ptr::null_mut();
        unsafe {
            if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) == 0 {
                return if GetLastError() == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err(CREDENTIAL_ERROR.into())
                };
            }
            let entry = &*credential;
            let bytes = if entry.CredentialBlobSize == 0 {
                &[][..]
            } else {
                slice::from_raw_parts(entry.CredentialBlob, entry.CredentialBlobSize as usize)
            };
            let result = std::str::from_utf8(bytes)
                .map(|key| Some(key.to_string()))
                .map_err(|_| CREDENTIAL_ERROR.into());
            CredFree(credential.cast());
            result
        }
    }

    pub fn set(service: &str, account: &str, key: Option<&str>) -> Result<(), String> {
        let mut target = target(service, account);
        let saved = unsafe {
            match key {
                Some(key) => {
                    let mut bytes = key.as_bytes().to_vec();
                    let credential = CREDENTIALW {
                        Type: CRED_TYPE_GENERIC,
                        TargetName: target.as_mut_ptr(),
                        CredentialBlobSize: bytes.len() as u32,
                        CredentialBlob: bytes.as_mut_ptr(),
                        Persist: CRED_PERSIST_LOCAL_MACHINE,
                        ..Default::default()
                    };
                    CredWriteW(&credential, 0) != 0
                }
                None => {
                    CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) != 0
                        || GetLastError() == ERROR_NOT_FOUND
                }
            }
        };
        if saved {
            Ok(())
        } else {
            Err(CREDENTIAL_ERROR.into())
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod store {
    pub fn get(_service: &str, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    pub fn set(_service: &str, _account: &str, _key: Option<&str>) -> Result<(), String> {
        Err("当前系统暂不支持凭据库存储。".into())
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
        return Err("连接器凭据标识无效。".into());
    }
    Ok(key)
}

fn validate_tool_slug(slug: &str) -> Result<&str, String> {
    let slug = slug.trim();
    let Some(first) = slug.chars().next() else {
        return Err("微工具标识不能为空。".into());
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return Err("微工具标识格式无效。".into());
    }
    if slug.len() > 64
        || slug.contains("..")
        || !slug
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '-'))
    {
        return Err("微工具标识格式无效。".into());
    }
    Ok(slug)
}

fn validate_tool_secret_key(key: &str) -> Result<&str, String> {
    let key = key.trim();
    let Some(first) = key.chars().next() else {
        return Err("密钥键名不能为空。".into());
    };
    if !first.is_ascii_alphanumeric()
        || key.len() > 64
        || key == "__index__"
        || key.contains("..")
        || !key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err("密钥键名仅支持字母、数字、点、下划线和连字符（1~64 字符）。".into());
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
        return Err("项目隔离标识无效。".into());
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
        return Err("钥匙串项目名称无效（需为 1~128 个非控制字符）。".into());
    }
    if account.is_empty() || account.len() > 128 || account.chars().any(char::is_control) {
        return Err("钥匙串账户名称无效（需为 1~128 个非控制字符）。".into());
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
        return Err("安全策略禁止通过通用盲填写入系统保留或浏览器敏感钥匙串项。".into());
    }
    Ok((service, account))
}

fn validate_secret_value(value: &str) -> Result<&str, String> {
    if value.is_empty() {
        return Err("机密内容不能为空。".into());
    }
    if value.len() > MAX_SECRET_VALUE_BYTES {
        return Err("机密内容过长（上限 32 KiB）。".into());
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
    .map_err(|_| "无法序列化 MCP 凭据数据。".to_owned())?;
    if serialized.len() > MAX_SECRET_VALUE_BYTES {
        return Err("MCP 凭据内容总大小超出 32 KiB 上限。".into());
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
    let serialized = serde_json::to_string(&Value::Object(map))
        .map_err(|_| "无法序列化连接器凭据数据。".to_owned())?;
    if serialized.len() > MAX_SECRET_VALUE_BYTES {
        return Err("连接器凭据内容过长。".into());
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
        return Err("连接器凭据内容过长。".into());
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
        return Err("连接器凭据标识无效。".into());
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
        return Err(format!("单个微工具最多保存 {MAX_TOOL_SECRET_KEYS} 项密钥。"));
    }
    let account = tool_secret_account(slug, scope, key);
    store::set(&service, &account, Some(value))?;
    keys.insert(key.to_owned());
    let serialized = serde_json::to_string(&keys.into_iter().collect::<Vec<_>>())
        .map_err(|_| "无法更新微工具密钥索引。".to_owned())?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connector_key_allows_connector_mcp_and_sync_only() {
        assert!(validate_connector_key("connector:ep:feishu:1234").is_ok());
        assert!(validate_connector_key("mcp:srv_abc-1.2:secrets").is_ok());
        assert!(validate_connector_key("sync:webdav:password").is_ok());
        assert!(validate_connector_key("sync:vault:passphrase").is_ok());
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
        assert!(conn_merged.contains("cli_a"));
        assert!(conn_merged.contains("s3cr3t"));
        assert_eq!(updated, vec!["appSecret".to_owned()]);
    }
}
