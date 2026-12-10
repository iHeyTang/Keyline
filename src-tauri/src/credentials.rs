use tauri::AppHandle;

const CREDENTIAL_ERROR: &str = "无法访问系统凭据库，请确认已解锁并允许 Keyline 访问。";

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

fn validate_connector_key(key: &str) -> Result<&str, String> {
    let key = key.trim();
    if !key.starts_with("connector:")
        || key.len() > 128
        || !key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '_' | '-'))
    {
        return Err("连接器凭据标识无效。".into());
    }
    Ok(key)
}

pub(crate) fn connector_secret_get(app: &AppHandle, key: &str) -> Result<Option<String>, String> {
    let key = validate_connector_key(key)?;
    store::get(&connector_credential_service(app), key)
}

pub(crate) fn connector_secret_set(app: &AppHandle, key: &str, value: &str) -> Result<(), String> {
    let key = validate_connector_key(key)?;
    if value.len() > 32 * 1024 {
        return Err("连接器凭据内容过长。".into());
    }
    store::set(&connector_credential_service(app), key, Some(value))
}

pub(crate) fn connector_secret_delete(app: &AppHandle, key: &str) -> Result<(), String> {
    let key = validate_connector_key(key)?;
    store::set(&connector_credential_service(app), key, None)
}
